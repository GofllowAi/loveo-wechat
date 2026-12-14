// 微信 iLink 机器人协议客户端（"微信 ClawBot"背后的接口）。
// 字段、路径、请求头对齐腾讯官方开源插件 @tencent-weixin/openclaw-weixin（MIT）v2.4.10。
// 官方只为 OpenClaw 插件提供支持；这里是按同一协议直连，腾讯改协议时需要跟着更新。
import crypto from "node:crypto";
import { tr } from "../../i18n/index.js";

export const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
export const CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c"; // 图片先加密传到这里，再发消息
export const PROTOCOL_VERSION = "2.4.10"; // 对齐的官方插件版本
const BOT_TYPE = "3";
const APP_ID = "bot";

export const MessageType = { USER: 1, BOT: 2 };
export const ItemType = { TEXT: 1, IMAGE: 2, VOICE: 3, FILE: 4, VIDEO: 5 };
export const MessageState = { NEW: 0, GENERATING: 1, FINISH: 2 };
export const TypingStatus = { TYPING: 1, CANCEL: 2 };
export const SESSION_EXPIRED = -14;
const UPLOAD_IMAGE = 1; // getuploadurl 的 media_type
const UPLOAD_TRIES = 3;
const TRUSTED_HOST = /^[a-z0-9.-]+\.(qq\.com|wechat\.com)$/i;

/** 只认微信自己的 https 地址（登录凭据、图片都只往这里发）。 */
export function isTrustedUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && TRUSTED_HOST.test(u.hostname);
  } catch {
    return false;
  }
}

function clientVersion(version) {
  const [major, minor, patch] = version.split(".").map(Number);
  return (major << 16) | (minor << 8) | patch;
}

/** message_id 等是 uint64，先加引号再解析，避免丢精度。 */
export function parseIlinkJson(text) {
  return JSON.parse(String(text).replace(/"(message_id|msg_id|svr_id)"\s*:\s*(\d{16,})/g, '"$1":"$2"'));
}

function isTimeout(err) {
  return err?.name === "TimeoutError" || err?.name === "AbortError";
}

export class IlinkClient {
  constructor({ baseUrl = DEFAULT_BASE_URL, token = "", botAgent = "NianNian", fetchImpl = fetch } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
    this.botAgent = String(botAgent).replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32) || "NianNian";
    this.fetch = fetchImpl;
  }

  _commonHeaders() {
    return { "iLink-App-Id": APP_ID, "iLink-App-ClientVersion": String(clientVersion(PROTOCOL_VERSION)) };
  }

  _baseInfo() {
    return { channel_version: PROTOCOL_VERSION, bot_agent: this.botAgent };
  }

  async _post(endpoint, body, { timeoutMs = 15_000, auth = true, signal, base = this.baseUrl } = {}) {
    const headers = {
      "Content-Type": "application/json",
      AuthorizationType: "ilink_bot_token",
      // 每次请求一个随机 uint32，十进制字符串再 base64
      "X-WECHAT-UIN": Buffer.from(String(crypto.randomBytes(4).readUInt32BE(0))).toString("base64"),
      ...this._commonHeaders(),
    };
    if (auth && this.token) headers.Authorization = `Bearer ${this.token}`;
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await this.fetch(`${base}/${endpoint}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`iLink ${endpoint} 返回 HTTP ${res.status}：${text.slice(0, 200)}`);
    return text ? parseIlinkJson(text) : {};
  }

  // ---- 扫码登录 ----
  /** 返回 { qrcode, qrcode_img_content }；后者是要画成二维码的内容（一个链接），不是图片。 */
  getBotQrcode() {
    return this._post(`ilink/bot/get_bot_qrcode?bot_type=${BOT_TYPE}`, { local_token_list: [] }, { auth: false, base: DEFAULT_BASE_URL });
  }

  /** 长轮询扫码状态。超时或网络抖动一律当作 wait。 */
  async getQrcodeStatus(qrcode, { base = DEFAULT_BASE_URL, verifyCode, timeoutMs = 35_000 } = {}) {
    const query = new URLSearchParams({ qrcode });
    if (verifyCode) query.set("verify_code", verifyCode);
    try {
      const res = await this.fetch(`${base}/ilink/bot/get_qrcode_status?${query}`, {
        method: "GET",
        headers: this._commonHeaders(),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return { status: "wait" };
      return parseIlinkJson(await res.text());
    } catch {
      return { status: "wait" };
    }
  }

  // ---- 收发 ----
  /** 长轮询新消息。客户端超时视为"这段时间没有消息"。 */
  async getUpdates(buf = "", { timeoutMs = 35_000, signal } = {}) {
    try {
      return await this._post("ilink/bot/getupdates", { get_updates_buf: buf, base_info: this._baseInfo() }, { timeoutMs, signal });
    } catch (err) {
      if (isTimeout(err) && !signal?.aborted) return { ret: 0, msgs: [], get_updates_buf: buf };
      throw err;
    }
  }

  sendText(to, text, contextToken) {
    return this._sendItem(to, { type: ItemType.TEXT, text_item: { text } }, contextToken);
  }

  /**
   * 发一张图片（表情包也是这样发：协议里没有单独的"表情"类型）。
   * 官方流程：登记这张图拿上传地址 → 用一次性的钥匙加密后传到微信的 CDN → 把取图参数和钥匙放进图片消息。
   */
  async sendImage(to, data, contextToken) {
    const image = await this._uploadImage(to, data);
    return this._sendItem(to, { type: ItemType.IMAGE, image_item: image }, contextToken);
  }

  async _sendItem(to, item, contextToken) {
    const msg = {
      from_user_id: "",
      to_user_id: to,
      client_id: `niannian:${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
      message_type: MessageType.BOT,
      message_state: MessageState.FINISH,
      item_list: [item],
    };
    if (contextToken) msg.context_token = contextToken;
    const res = await this._post("ilink/bot/sendmessage", { msg, base_info: this._baseInfo() });
    this._check(res);
    return res;
  }

  _check(res) {
    if (res.ret === undefined || res.ret === 0) return;
    const err = new Error(tr("微信发送失败（ret={ret}{detail}）", { ret: res.ret, detail: res.errmsg ? ` ${res.errmsg}` : "" }));
    err.ret = res.ret;
    throw err;
  }

  async _uploadImage(to, data) {
    const raw = Buffer.from(data);
    const key = crypto.randomBytes(16);
    const filekey = crypto.randomBytes(16).toString("hex");
    const cipher = crypto.createCipheriv("aes-128-ecb", key, null); // 默认就是 PKCS7 补位
    const sealed = Buffer.concat([cipher.update(raw), cipher.final()]);
    const res = await this._post("ilink/bot/getuploadurl", {
      filekey,
      media_type: UPLOAD_IMAGE,
      to_user_id: to,
      rawsize: raw.length,
      rawfilemd5: crypto.createHash("md5").update(raw).digest("hex"),
      filesize: sealed.length,
      no_need_thumb: true,
      aeskey: key.toString("hex"),
      base_info: this._baseInfo(),
    });
    this._check(res);
    const full = String(res.upload_full_url ?? "").trim();
    const url = full || (res.upload_param ? `${CDN_BASE_URL}/upload?encrypted_query_param=${encodeURIComponent(res.upload_param)}&filekey=${encodeURIComponent(filekey)}` : "");
    if (!isTrustedUrl(url)) throw new Error(tr("没有拿到图片的上传地址"));
    return {
      // 钥匙先写成十六进制，再整串 base64（官方插件就是这么传的）
      media: { encrypt_query_param: await this._putCdn(url, sealed), aes_key: Buffer.from(key.toString("hex")).toString("base64"), encrypt_type: 1 },
      mid_size: sealed.length,
    };
  }

  /** 上传加密后的图，返回取图用的参数。4xx 说明请求本身不对，不重试；其它最多试 3 次。 */
  async _putCdn(url, body) {
    let last;
    for (let i = 0; i < UPLOAD_TRIES; i++) {
      let res;
      try {
        res = await this.fetch(url, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: new Uint8Array(body), signal: AbortSignal.timeout(60_000) });
      } catch (err) {
        last = err;
        continue;
      }
      const param = res.status === 200 ? res.headers.get("x-encrypted-param") : null;
      if (param) return param;
      last = new Error(tr("图片上传失败（HTTP {status}）", { status: res.status }));
      if (res.status >= 400 && res.status < 500) break;
    }
    throw last;
  }

  /** 取"正在输入"用的 typing_ticket。 */
  getConfig(userId, contextToken) {
    const body = { ilink_user_id: userId, base_info: this._baseInfo() };
    if (contextToken) body.context_token = contextToken;
    return this._post("ilink/bot/getconfig", body);
  }

  sendTyping(userId, ticket, status) {
    return this._post("ilink/bot/sendtyping", { ilink_user_id: userId, typing_ticket: ticket, status, base_info: this._baseInfo() });
  }

  notifyStart() {
    return this._post("ilink/bot/msg/notifystart", { base_info: this._baseInfo() }).catch(() => {});
  }

  notifyStop() {
    return this._post("ilink/bot/msg/notifystop", { base_info: this._baseInfo() }, { timeoutMs: 5000 }).catch(() => {});
  }
}

/** 把一条微信消息的 item_list 拼成文本（语音用微信自带的转写，图片/文件先用占位）。 */
export function bodyFromItems(items = []) {
  const parts = [];
  for (const item of items) {
    const quoted = item?.ref_msg?.title || item?.ref_msg?.message_item?.text_item?.text;
    if (quoted) parts.push(`（引用：${String(quoted).slice(0, 60)}）`);
    switch (item?.type) {
      case ItemType.TEXT:
        if (item.text_item?.text) parts.push(item.text_item.text);
        break;
      case ItemType.VOICE:
        parts.push(item.voice_item?.text ? item.voice_item.text : "[语音]");
        break;
      case ItemType.IMAGE:
        parts.push("[图片]");
        break;
      case ItemType.FILE:
        parts.push(`[文件${item.file_item?.file_name ? `：${item.file_item.file_name}` : ""}]`);
        break;
      case ItemType.VIDEO:
        parts.push("[视频]");
        break;
      default:
        // 表情包、位置、链接卡片等协议里没写明的类型：认不出内容，但别让 TA 装没看见
        if (item?.type != null) parts.push("[表情包或其它消息]");
        break;
    }
  }
  return parts.join("\n").trim();
}
