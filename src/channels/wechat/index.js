// 微信渠道：扫码登录 → 长轮询收消息 → 按引擎给的节奏一条条发出去，并显示"对方正在输入…"。
import fs from "node:fs";
import path from "node:path";
import { silentLogger, sleep } from "../../util/misc.js";
import { DEFAULT_BASE_URL, IlinkClient, MessageType, SESSION_EXPIRED, TypingStatus, bodyFromItems, isTrustedUrl } from "./ilink.js";
import { tr } from "../../i18n/index.js";

export const OWNER_PEER = "owner";
const MAX_QR_REFRESH = 3;

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
}

function trustedBase(url) {
  return isTrustedUrl(url) ? new URL(url).origin : null;
}

export class WechatChannel {
  constructor({ home, cfg = {}, log = silentLogger, fetchImpl = fetch, clientFactory } = {}) {
    this.id = "wechat";
    this.canPush = true;
    this.dir = path.join(home, "wechat");
    this.cfg = cfg;
    this.log = log;
    this.fetchImpl = fetchImpl;
    this.clientFactory = clientFactory ?? ((opts) => new IlinkClient({ botAgent: cfg.botAgent, fetchImpl, ...opts }));
    this.account = readJson(path.join(this.dir, "account.json"), null);
    this.tokens = readJson(path.join(this.dir, "context-tokens.json"), {});
    this.client = this.account ? this.clientFactory({ baseUrl: this.account.baseUrl, token: this.account.token }) : null;
    this.tickets = new Map(); // 微信用户 id → { ticket, at }
    this.typingTimers = new Map();
    this.seen = new Set();
    this.expired = false;
    this.onExpired = null;
    this._abort = null;
    this._loopDone = null;
  }

  get loggedIn() {
    return !!this.account?.token;
  }

  /** 登录了，但服务器没告诉我们扫码的是哪个微信：分不清主人和别人，先不自动回复任何人（重新扫码绑定后恢复）。 */
  get ownerUnknown() {
    return this.loggedIn && !this.account?.userId;
  }

  logout() {
    for (const f of ["account.json", "context-tokens.json", "sync.json"]) fs.rmSync(path.join(this.dir, f), { force: true });
    this.account = null;
    this.client = null;
    this.tokens = {};
  }

  /**
   * 扫码登录。onQr(content) 拿到要画成二维码的内容；askVerifyCode() 在微信要求输入验证码时被调用。
   * 流程：取二维码 → 长轮询状态（wait / scaned / confirmed / expired / 需要验证码 / 跳转）。
   */
  async login({ onQr, onStatus = () => {}, askVerifyCode, timeoutMs = 480_000, signal } = {}) {
    const checkAbort = () => {
      if (signal?.aborted) throw Object.assign(new Error(tr("已取消扫码")), { code: "aborted" });
    };
    const client = this.clientFactory({});
    let qr = await client.getBotQrcode();
    if (!qr?.qrcode || !qr?.qrcode_img_content) throw new Error(tr("没有拿到登录二维码，稍后再试。"));
    await onQr(qr.qrcode_img_content);
    let base = DEFAULT_BASE_URL;
    let verifyCode;
    let refreshes = 0;
    let lastStatus = "";
    const deadline = Date.now() + timeoutMs;

    const refresh = async () => {
      if (++refreshes > MAX_QR_REFRESH) throw new Error(tr("二维码多次失效，请重新运行登录。"));
      verifyCode = undefined;
      base = DEFAULT_BASE_URL;
      qr = await client.getBotQrcode();
      await onQr(qr.qrcode_img_content);
    };

    while (Date.now() < deadline) {
      checkAbort();
      const st = await client.getQrcodeStatus(qr.qrcode, { base, verifyCode });
      checkAbort();
      if (st.status !== lastStatus) {
        lastStatus = st.status;
        onStatus(st.status);
      }
      switch (st.status) {
        case "confirmed": {
          if (!st.bot_token || !st.ilink_bot_id) throw new Error(tr("登录确认了，但服务器没有返回凭据。"));
          this.account = {
            token: st.bot_token,
            botId: st.ilink_bot_id,
            baseUrl: trustedBase(st.baseurl) ?? DEFAULT_BASE_URL,
            userId: st.ilink_user_id ?? "",
            savedAt: new Date().toISOString(),
          };
          writeJson(path.join(this.dir, "account.json"), this.account);
          fs.rmSync(path.join(this.dir, "sync.json"), { force: true });
          this.client = this.clientFactory({ baseUrl: this.account.baseUrl, token: this.account.token });
          this.expired = false;
          return this.account;
        }
        case "binded_redirect":
          if (this.loggedIn) return this.account;
          throw new Error(tr("这个微信已经连接着另一个客户端。请在微信「我的 ClawBot」里断开后重试。"));
        case "scaned_but_redirect": {
          const next = st.redirect_host && trustedBase(`https://${st.redirect_host}`);
          if (next) base = next;
          break;
        }
        case "need_verifycode":
          if (!askVerifyCode) throw new Error(tr("微信要求输入验证码，请在终端里运行登录。"));
          verifyCode = String(await askVerifyCode()).trim();
          break;
        case "expired":
        case "verify_code_blocked":
          await refresh();
          break;
        default:
          break; // wait / scaned
      }
      await sleep(1000, signal);
    }
    throw new Error(tr("登录超时，请重新运行。"));
  }

  _peerOf(userId) {
    return this.account?.userId && userId === this.account.userId ? OWNER_PEER : `wx:${userId}`;
  }

  _userOf(peer) {
    if (peer === OWNER_PEER) return this.account?.userId || null;
    return peer.startsWith("wx:") ? peer.slice(3) : null;
  }

  _allowed(userId) {
    const extra = this.cfg.allowFrom ?? [];
    if (extra.includes("*")) return true;
    if (!this.account?.userId) return extra.includes(userId); // 不知道主人是谁：只回 allowFrom 里点名的人
    return userId === this.account.userId || extra.includes(userId);
  }

  /** 开始收消息。onMessage({ peer, text, ts, meta }) 由引擎处理。 */
  start(onMessage) {
    if (!this.loggedIn) throw new Error(tr("还没登录微信，先运行 loveo wechat 扫码。"));
    if (this._abort) return;
    this._abort = new AbortController();
    this.client.notifyStart();
    this._loopDone = this._loop(onMessage, this._abort.signal).catch((err) => this.log.error(`微信收消息循环异常退出：${err.message}`));
  }

  async _loop(onMessage, signal) {
    const syncFile = path.join(this.dir, "sync.json");
    let buf = readJson(syncFile, {}).get_updates_buf ?? "";
    let timeoutMs = 35_000;
    let failures = 0;
    const backoff = async () => {
      failures++;
      await sleep(failures >= 3 ? 30_000 : 2000, signal);
      if (failures >= 3) failures = 0;
    };
    while (!signal.aborted) {
      let resp;
      try {
        resp = await this.client.getUpdates(buf, { timeoutMs, signal });
      } catch (err) {
        if (signal.aborted) break;
        this.log.warn(`拉取微信消息失败：${err.message}`);
        await backoff();
        continue;
      }
      const code = resp.errcode || resp.ret || 0;
      if (code !== 0) {
        if (code === SESSION_EXPIRED) {
          this.expired = true;
          this.log.error("微信登录已失效，请运行 `loveo wechat --relogin` 重新扫码。");
          this.onExpired?.();
          break;
        }
        this.log.warn(`微信接口返回错误 ${code}${resp.errmsg ? ` ${resp.errmsg}` : ""}`);
        await backoff();
        continue;
      }
      failures = 0;
      if (resp.longpolling_timeout_ms > 0) timeoutMs = resp.longpolling_timeout_ms;
      if (resp.get_updates_buf) buf = resp.get_updates_buf;
      for (const msg of resp.msgs ?? []) {
        try {
          await this._handle(msg, onMessage);
        } catch (err) {
          // 处理失败的不算「处理过」：服务器再发来时还能再处理一次
          if (msg.message_id) this.seen.delete(msg.message_id);
          this.log.warn(`处理微信消息出错：${err.message}`);
        }
      }
      // 这一批都交给引擎（引擎先把消息存进数据库）之后再记进度：中途崩溃时重启会从上一批重新拉，
      // 引擎按消息 id 去重，不会重复记
      if (resp.get_updates_buf) writeJson(syncFile, { get_updates_buf: buf });
    }
  }

  async _handle(msg, onMessage) {
    if (msg.message_type !== MessageType.USER || msg.group_id) return; // 只处理单聊里用户发来的消息
    const from = msg.from_user_id;
    if (!from) return;
    if (msg.message_id) {
      if (this.seen.has(msg.message_id)) return;
      this.seen.add(msg.message_id);
      if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value);
    }
    if (!this._allowed(from)) {
      if (this.ownerUnknown) this.log.warn("没拿到扫码的是哪个微信，为了安全不自动回复，请重新扫码绑定");
      else this.log.debug(`忽略来自非主人的消息：${from}`);
      return;
    }
    if (msg.context_token && this.tokens[from] !== msg.context_token) {
      this.tokens[from] = msg.context_token;
      writeJson(path.join(this.dir, "context-tokens.json"), this.tokens);
    }
    const text = bodyFromItems(msg.item_list);
    if (!text) return;
    await onMessage({ peer: this._peerOf(from), text, ts: msg.create_time_ms || Date.now(), meta: { messageId: msg.message_id ?? null } });
  }

  send(peer, text) {
    return this._send(peer, (to, token) => this.client.sendText(to, text, token));
  }

  /** 发一张表情包（原图字节）。协议里没有"表情"这种消息，按图片发；动图能不能动由微信决定。 */
  sendSticker(peer, { data }) {
    return this._send(peer, (to, token) => this.client.sendImage(to, data, token));
  }

  async _send(peer, deliver) {
    const to = this._userOf(peer);
    if (!to) throw new Error(tr("不知道该发给谁（peer={peer}）", { peer }));
    if (this.expired) throw new Error(tr("微信登录已失效"));
    const token = this.tokens[to];
    if (!token) this.log.warn("没有这个会话的 context_token（对方超过 24 小时没发消息？），这条可能送不到。");
    try {
      await deliver(to, token);
    } catch (err) {
      if (err.ret === SESSION_EXPIRED) this.expired = true;
      throw err;
    }
  }

  async _ticket(userId) {
    const hit = this.tickets.get(userId);
    if (hit && Date.now() - hit.at < (hit.ticket ? 12 * 3600_000 : 5 * 60_000)) return hit.ticket;
    let ticket = "";
    try {
      const res = await this.client.getConfig(userId, this.tokens[userId]);
      if (!res.ret) ticket = res.typing_ticket ?? "";
    } catch {}
    this.tickets.set(userId, { ticket, at: Date.now() });
    return ticket;
  }

  /** "对方正在输入…"。微信端的提示会自己消失，所以打字期间每 5 秒续一次。 */
  async typing(peer, on) {
    const to = this._userOf(peer);
    if (!to || !this.client || this.expired) return;
    clearInterval(this.typingTimers.get(to));
    this.typingTimers.delete(to);
    const ticket = await this._ticket(to);
    if (!ticket) return;
    if (!on) {
      await this.client.sendTyping(to, ticket, TypingStatus.CANCEL).catch(() => {});
      return;
    }
    await this.client.sendTyping(to, ticket, TypingStatus.TYPING).catch(() => {});
    const timer = setInterval(() => this.client.sendTyping(to, ticket, TypingStatus.TYPING).catch(() => {}), 5000);
    timer.unref?.();
    this.typingTimers.set(to, timer);
  }

  async stop() {
    for (const t of this.typingTimers.values()) clearInterval(t);
    this.typingTimers.clear();
    if (!this._abort) return;
    this._abort.abort();
    this._abort = null;
    await this._loopDone;
    await this.client?.notifyStop();
  }
}
