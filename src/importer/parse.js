// 聊天记录解析：自动识别常见的导出格式，统一成
//   { sender, self, text, ts, type }
// self：true = 导出记录的人（你自己），false = 对方，null = 文件里看不出来（让用户选）。
//
// 支持：
//   - CSV：WeClone / PyWxDump 格式（id,MsgSvrID,type_name,is_sender,talker,room_name,msg,src,CreateTime，已按 WeClone 源码核对）、
//          留痕/MemoTrace 等带 IsSender / StrContent 列的格式；列名按别名自动匹配
//   - TXT：「时间 昵称」换行「内容」（留痕、QQ 导出等）、「昵称 时间」换行「内容」、「昵称：内容」逐行
//   - JSON：Telegram 导出（result.json）、通用的消息数组
//   - HTML：先找内嵌的消息数组，找不到就去掉标签按文本解析
import { zonedToTs } from "../util/time.js";
import { tr } from "../i18n/index.js";

export const PLACEHOLDER = {
  image: "[图片]",
  sticker: "[表情]",
  voice: "[语音]",
  video: "[视频]",
  file: "[文件]",
  location: "[位置]",
  link: "[链接]",
  card: "[名片]",
  money: "[转账]",
  call: "[通话]",
  other: "[消息]",
};
const PLACEHOLDER_RE = /^\[(图片|表情|动画表情|语音|视频|文件|位置|链接|名片|转账|红包|通话|消息|音乐|小程序|聊天记录)\]$/;
// 英文导出里的占位符：WhatsApp 的 <Media omitted> / image omitted，其它工具的 [Photo] [Sticker]…
const PLACEHOLDER_EN = /^(?:\[(photo|image|picture|video|sticker|gif|voice message|audio|file|location|contact)\]|<(media) omitted>|(image|photo|video|audio|sticker|gif|document) omitted)$/i;
const EN_TYPE = { photo: "image", image: "image", picture: "image", video: "video", sticker: "sticker", gif: "sticker", "voice message": "voice", audio: "voice", file: "file", document: "file", location: "location", contact: "card", media: "image" };
const bare = (text) => String(text ?? "").replace(/[‎‏]/g, "").trim();

export function isPlaceholder(text) {
  const s = bare(text);
  return PLACEHOLDER_RE.test(s) || PLACEHOLDER_EN.test(s);
}

// ---------------- 编码 ----------------
/** 字节 → 字符串：处理 BOM、UTF-16、GBK（老版 QQ 导出常见）。 */
export function decodeBuffer(input) {
  if (typeof input === "string") return input.replace(/^﻿/, "");
  const b = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder("utf-16le").decode(b.subarray(2));
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder("utf-16be").decode(b.subarray(2));
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return b.subarray(3).toString("utf8");
  // 没有 BOM 的 UTF-16LE：偶数位大量 0
  let zeros = 0;
  const probe = Math.min(b.length, 2000);
  for (let i = 1; i < probe; i += 2) if (b[i] === 0) zeros++;
  if (probe > 20 && zeros > probe / 4) return new TextDecoder("utf-16le").decode(b);
  const utf8 = b.toString("utf8");
  const bad = (utf8.match(/�/g) ?? []).length;
  if (bad > 3 && bad > utf8.length / 2000) {
    try {
      return new TextDecoder("gb18030").decode(b);
    } catch {}
  }
  return utf8;
}

// ---------------- 时间 ----------------
const DATE_RE = /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})(?:\s*日)?(?:\s*[T\s]\s*(?:(上午|下午|凌晨|晚上|中午|早上|AM|PM)\s*)?(\d{1,2})\s*[:：]\s*(\d{2})(?:\s*[:：]\s*(\d{2}))?(?:\s*(AM|PM))?)?/i;

export function parseTime(value, tz) {
  if (value === null || value === undefined || value === "") return null;
  const s = String(value).trim();
  if (/^\d{9,13}(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return n > 1e12 ? Math.round(n) : Math.round(n * 1000);
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(s)) return Date.parse(s);
  const m = DATE_RE.exec(s);
  if (!m) return null;
  let hh = m[5] === undefined ? 0 : Number(m[5]);
  const ampm = (m[4] || m[8] || "").toUpperCase();
  if ((ampm === "下午" || ampm === "晚上" || ampm === "PM") && hh < 12) hh += 12;
  if ((ampm === "AM" || ampm === "凌晨") && hh === 12) hh = 0;
  const ts = zonedToTs({ y: Number(m[1]), m: Number(m[2]), d: Number(m[3]), hh, mm: m[6] === undefined ? 0 : Number(m[6]) }, tz);
  return Number.isFinite(ts) ? ts + (m[7] ? Number(m[7]) * 1000 : 0) : null;
}

// ---------------- 消息类型 ----------------
export function classifyType(typeVal, subVal) {
  const t = String(typeVal ?? "").trim();
  if (!t) return "text";
  if (/^\d+$/.test(t)) {
    switch (Number(t)) {
      case 1:
        return "text";
      case 3:
        return "image";
      case 34:
        return "voice";
      case 42:
        return "card";
      case 43:
        return "video";
      case 47:
        return "sticker";
      case 48:
        return "location";
      case 49: {
        const sub = Number(subVal);
        if (sub === 57) return "quote";
        if (sub === 6) return "file";
        if (sub === 2000 || sub === 2001) return "money";
        return "link";
      }
      case 50:
        return "call";
      case 10000:
      case 10002:
        return "system";
      default:
        return "other";
    }
  }
  if (/文本|^text$|^txt$/i.test(t)) return "text";
  if (/引用|quote|reply/i.test(t)) return "quote";
  if (/图片|image|photo|picture/i.test(t)) return "image";
  if (/语音|voice|audio/i.test(t)) return "voice";
  if (/视频|video/i.test(t)) return "video";
  if (/表情|emoji|sticker|emoticon/i.test(t)) return "sticker";
  if (/位置|location/i.test(t)) return "location";
  if (/文件|^file$/i.test(t)) return "file";
  if (/转账|红包|money|transfer/i.test(t)) return "money";
  if (/通话|call|voip/i.test(t)) return "call";
  if (/系统|撤回|拍一拍|拍了拍|system|recall|service/i.test(t)) return "system";
  if (/链接|分享|卡片|音乐|小程序|link|share|app/i.test(t)) return "link";
  return "other";
}

function xmlTitle(content) {
  const m = /<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/.exec(content);
  return m ? m[1].trim() : "";
}

/** 把一条原始消息的内容整理成文本；系统消息返回 null。 */
function normalizeContent(type, raw) {
  let text = String(raw ?? "").replace(/\r\n?/g, "\n").trim();
  if (type === "system") return null;
  if (/^<\?xml|^<msg[\s>]/.test(text)) {
    const title = xmlTitle(text);
    if (type === "quote" || type === "text") return title || null;
    return type === "link" && title ? `${PLACEHOLDER.link} ${title}` : PLACEHOLDER[type] ?? PLACEHOLDER.other;
  }
  if (type === "text" || type === "quote") return text || null;
  if (type === "link" && text && !/^(链接|分享|卡片)$/.test(text)) return `${PLACEHOLDER.link} ${text.slice(0, 60)}`;
  return PLACEHOLDER[type] ?? PLACEHOLDER.other;
}

function cleanName(name) {
  return String(name ?? "")
    .trim()
    .replace(/\s*[(（]\d{5,}[)）]\s*$/, "") // QQ 号
    .replace(/\s*<[^>]+@[^>]+>\s*$/, "") // 邮箱
    .replace(/^[\s:：]+|[\s:：]+$/g, "")
    .slice(0, 40);
}

const SELF_NAMES = new Set(["我", "me", "自己", "本人", "myself"]);
export function looksLikeSelf(name) {
  return SELF_NAMES.has(String(name ?? "").trim().toLowerCase());
}

// ---------------- CSV ----------------
function csvRows(text, delim) {
  const rows = [];
  let row = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    let field;
    if (text[i] === '"') {
      let j = i + 1;
      let buf = "";
      for (;;) {
        const k = text.indexOf('"', j);
        if (k < 0) {
          buf += text.slice(j);
          i = n;
          break;
        }
        buf += text.slice(j, k);
        if (text[k + 1] === '"') j = k + 2;
        else {
          i = k + 1;
          break;
        }
        buf += '"';
      }
      field = buf;
      while (i < n && text[i] !== delim && text[i] !== "\n" && text[i] !== "\r") i++;
    } else {
      let k = i;
      while (k < n && text[k] !== delim && text[k] !== "\n" && text[k] !== "\r") k++;
      field = text.slice(i, k);
      i = k;
    }
    row.push(field);
    if (i >= n) break;
    if (text[i] === delim) {
      i++;
      if (i >= n) row.push("");
      continue;
    }
    if (text[i] === "\r" && text[i + 1] === "\n") i++;
    i++;
    rows.push(row);
    row = [];
  }
  if (row.length) rows.push(row);
  return rows.filter((r) => !(r.length === 1 && r[0].trim() === ""));
}

const COLS = {
  self: ["issender", "issend", "isself", "fromme", "isfromme", "isme", "self", "是否发送", "是否自己发送", "是否为自己"],
  content: ["msg", "strcontent", "content", "message", "text", "msgcontent", "displaycontent", "内容", "消息内容", "消息", "聊天内容"],
  time: ["createtime", "strtime", "time", "timestamp", "datetime", "date", "msgtime", "createdat", "sendtime", "时间", "发送时间", "日期"],
  sender: ["sender", "sendername", "senderdisplayname", "from", "speaker", "author", "发送者", "发送人", "说话人", "发言人", "name", "displayname"],
  nick: ["remark", "nickname", "昵称", "备注", "talker", "talkername", "roomname"],
  type: ["typename", "type", "msgtype", "localtype", "类型", "消息类型"],
  subtype: ["subtype"],
};

const normHeader = (h) => String(h).toLowerCase().replace(/[\s_\-.]/g, "");

function findCol(header, aliases) {
  for (const a of aliases) {
    const idx = header.indexOf(a);
    if (idx >= 0) return idx;
  }
  return -1;
}

function parseSelfFlag(v) {
  const s = String(v ?? "").trim().toLowerCase();
  if (["1", "true", "yes", "y", "是", "我", "self", "me"].includes(s)) return true;
  if (["0", "false", "no", "n", "否", "对方", "other"].includes(s)) return false;
  return null;
}

function parseCsv(text, tz) {
  const firstLine = text.slice(0, text.search(/\r?\n/) >>> 0 || text.length);
  const delim = (firstLine.match(/\t/g) ?? []).length > (firstLine.match(/,/g) ?? []).length ? "\t" : ",";
  const rows = csvRows(text, delim);
  if (rows.length < 2) return null;
  const header = rows[0].map(normHeader);
  const col = Object.fromEntries(Object.entries(COLS).map(([k, aliases]) => [k, findCol(header, aliases)]));
  if (col.content < 0) return null;

  const body = rows.slice(1);
  const distinct = (idx) => (idx < 0 ? 0 : new Set(body.slice(0, 2000).map((r) => (r[idx] ?? "").trim()).filter(Boolean)).size);
  // 有逐行变化的发送者列就用它；否则靠"是否自己发送"区分，再用备注/昵称给对方起名
  const perRowSender = col.sender >= 0 && distinct(col.sender) >= 2;
  let otherName = "";
  if (!perRowSender && col.nick >= 0) {
    const counts = new Map();
    for (const r of body) {
      if (col.self >= 0 && parseSelfFlag(r[col.self]) !== false) continue;
      const v = cleanName(r[col.nick]);
      if (v && !/^wxid_|@chatroom$/.test(v)) counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    otherName = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
  }

  const messages = [];
  for (const r of body) {
    const type = classifyType(col.type >= 0 ? r[col.type] : "", col.subtype >= 0 ? r[col.subtype] : "");
    let raw = r[col.content] ?? "";
    let groupSender = "";
    const g = /^([\w-]{4,40}):\n([\s\S]*)$/.exec(raw); // 群聊原始内容的 "wxid:\n内容" 前缀
    if (g) {
      groupSender = g[1];
      raw = g[2];
    }
    const text = normalizeContent(type, raw);
    if (text === null) continue;
    const self = col.self >= 0 ? parseSelfFlag(r[col.self]) : null;
    let sender = perRowSender ? cleanName(r[col.sender]) : "";
    if (!sender) sender = self === true ? "我" : groupSender || otherName || (self === false ? "对方" : "");
    if (!sender) continue;
    messages.push({ sender, self, text, ts: col.time >= 0 ? parseTime(r[col.time], tz) : null, type: type === "quote" ? "text" : type });
  }
  return messages.length ? { format: "csv", messages } : null;
}

// ---------------- TXT ----------------
const TIME_PART = String.raw`\d{4}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}\s*日?\s+(?:(?:上午|下午|凌晨|晚上|中午|早上)\s*)?\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?`;
const HEADER_TIME_FIRST = new RegExp(String.raw`^\[?(${TIME_PART})\]?\s+(.{1,40}?)\s*$`, "i");
const HEADER_NAME_FIRST = new RegExp(String.raw`^(.{1,40}?)\s+\[?(${TIME_PART})\]?\s*$`, "i");
const INLINE = new RegExp(String.raw`^(?:\[?(${TIME_PART}|\d{1,2}:\d{2}(?::\d{2})?)\]?\s*)?([^\s:：\[\]【】][^:：\n]{0,23}?)\s*[:：]\s?(.*)$`, "i");
const PREAMBLE = /^(消息记录（此消息记录为文本格式|={6,}|-{6,}|消息分组[:：]|消息对象[:：]|聊天对象[:：]|导出时间[:：]|共\s*\d+\s*条)/;

function placeholderType(text) {
  const en = PLACEHOLDER_EN.exec(bare(text));
  if (en) return EN_TYPE[(en[1] ?? en[2] ?? en[3]).toLowerCase()] ?? "other";
  const m = PLACEHOLDER_RE.exec(String(text).trim());
  if (!m) return "text";
  return { 图片: "image", 表情: "sticker", 动画表情: "sticker", 语音: "voice", 视频: "video", 文件: "file", 位置: "location", 名片: "card", 转账: "money", 红包: "money", 通话: "call" }[m[1]] ?? "other";
}

function finishTxt(list) {
  const out = [];
  for (const m of list) {
    let text = m.lines.join("\n").trim();
    if (!text) continue;
    if (/^(.{1,20}撤回了一条消息|.{1,20}拍了拍.{0,30}|以下是新消息|以上是打招呼的内容)$/.test(text)) continue;
    const type = placeholderType(text);
    if (text === "[动画表情]") text = PLACEHOLDER.sticker;
    else if (PLACEHOLDER_EN.test(bare(text))) text = PLACEHOLDER[type] ?? PLACEHOLDER.other; // 和 Telegram 导出一样，统一成内部的占位符
    out.push({ sender: m.sender, self: looksLikeSelf(m.sender) ? true : null, text, ts: m.ts, type });
  }
  return out;
}

function parseHeaderMode(lines, tz, re, nameIdx, timeIdx) {
  const list = [];
  let cur = null;
  let headers = 0;
  for (const line of lines) {
    const m = re.exec(line.trim());
    if (m) {
      const sender = cleanName(m[nameIdx]);
      if (sender && !/^[\d\s:：-]+$/.test(sender)) {
        headers++;
        cur = { sender, ts: parseTime(m[timeIdx], tz), lines: [] };
        list.push(cur);
        continue;
      }
    }
    if (cur && !PREAMBLE.test(line.trim())) cur.lines.push(line);
  }
  return { headers, messages: finishTxt(list) };
}

function parseInlineMode(lines, tz) {
  const list = [];
  let cur = null;
  let matched = 0;
  let nonEmpty = 0;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    nonEmpty++;
    const m = INLINE.exec(t);
    if (m && !/^https?$/i.test(m[2]) && !/^\d+$/.test(m[2])) {
      matched++;
      cur = { sender: cleanName(m[2]), ts: m[1] && /\d{4}/.test(m[1]) ? parseTime(m[1], tz) : null, lines: [m[3]] };
      list.push(cur);
    } else if (cur) cur.lines.push(t);
  }
  return { headers: matched, nonEmpty, messages: finishTxt(list) };
}

function validNames(messages, max) {
  const names = new Set(messages.map((m) => m.sender));
  return names.size >= 1 && names.size <= max && messages.length >= 2;
}

function parseTxt(text, tz) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const candidates = [];
  const a = parseHeaderMode(lines, tz, HEADER_TIME_FIRST, 2, 1);
  if (a.headers >= 2 && validNames(a.messages, Math.max(12, a.messages.length / 8))) candidates.push({ format: "txt-时间在前", ...a });
  const b = parseHeaderMode(lines, tz, HEADER_NAME_FIRST, 1, 2);
  if (b.headers >= 2 && validNames(b.messages, Math.max(12, b.messages.length / 8))) candidates.push({ format: "txt-昵称在前", ...b });
  const c = parseInlineMode(lines, tz);
  if (c.headers >= 2 && c.headers >= c.nonEmpty * 0.5 && validNames(c.messages, 12)) candidates.push({ format: "txt-昵称冒号", ...c });
  candidates.sort((x, y) => y.messages.length - x.messages.length);
  return candidates[0] ? { format: candidates[0].format, messages: candidates[0].messages } : null;
}

// ---------------- JSON ----------------
function pick(obj, keys) {
  const lower = new Map(Object.keys(obj).map((k) => [normHeader(k), k]));
  for (const k of keys) {
    const real = lower.get(k);
    if (real !== undefined && obj[real] !== undefined && obj[real] !== null) return obj[real];
  }
  return undefined;
}

function flattenTelegramText(t) {
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return t.map((p) => (typeof p === "string" ? p : (p?.text ?? ""))).join("");
  return "";
}

function parseJsonData(data, tz) {
  // Telegram 导出
  if (data && !Array.isArray(data) && Array.isArray(data.messages) && data.messages.some((m) => m?.date && "from" in m)) {
    const messages = [];
    for (const m of data.messages) {
      if (m.type && m.type !== "message") continue;
      let text = flattenTelegramText(m.text).trim();
      let type = "text";
      if (!text) {
        if (m.photo) type = "image";
        else if (m.sticker_emoji || m.media_type === "sticker") type = "sticker";
        else if (m.media_type === "voice_message") type = "voice";
        else if (m.media_type === "video_file" || m.media_type === "video_message") type = "video";
        else if (m.file) type = "file";
        else continue;
        text = PLACEHOLDER[type];
      }
      const sender = cleanName(m.from ?? "");
      if (!sender) continue;
      messages.push({ sender, self: null, text, ts: m.date_unixtime ? Number(m.date_unixtime) * 1000 : parseTime(m.date, tz), type });
    }
    return messages.length ? { format: "telegram", messages } : null;
  }
  const arr = Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : Array.isArray(data?.data) ? data.data : null;
  if (!arr) return null;
  const messages = [];
  for (const m of arr) {
    if (!m || typeof m !== "object") continue;
    const typeVal = pick(m, COLS.type);
    const type = classifyType(typeof typeVal === "string" || typeof typeVal === "number" ? typeVal : "", pick(m, COLS.subtype));
    const content = pick(m, COLS.content);
    const text = normalizeContent(type, typeof content === "string" ? content : flattenTelegramText(content));
    if (text === null) continue;
    const selfVal = pick(m, [...COLS.self, "issend"]);
    const self = selfVal === undefined ? null : parseSelfFlag(selfVal);
    let sender = cleanName(pick(m, [...COLS.sender, ...COLS.nick]) ?? "");
    if (!sender) sender = self === true ? "我" : self === false ? "对方" : "";
    if (!sender) continue;
    messages.push({ sender, self: self ?? (looksLikeSelf(sender) ? true : null), text, ts: parseTime(pick(m, COLS.time), tz), type: type === "quote" ? "text" : type });
  }
  return messages.length ? { format: "json", messages } : null;
}

// ---------------- HTML ----------------
function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&");
}

function parseHtml(text, tz) {
  // 先找 <script> 里内嵌的消息数组
  for (const m of text.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)) {
    const code = m[1];
    for (const arr of code.matchAll(/=\s*(\[\s*\{[\s\S]*?\}\s*\])\s*;?\s*(?:\n|$)/g)) {
      try {
        const data = JSON.parse(arr[1]);
        const r = parseJsonData(data, tz);
        if (r && r.messages.length >= 2) return { ...r, format: "html-内嵌数据" };
      } catch {}
    }
  }
  const plain = decodeEntities(
    text
      .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(div|p|li|tr|h\d)>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  );
  const r = parseTxt(plain, tz);
  return r ? { ...r, format: `html-${r.format}` } : null;
}

// ---------------- 入口 ----------------
/**
 * 解析一份聊天记录。input 可以是 Buffer 或字符串。
 * 返回 { format, messages, participants }；认不出来时抛出带说明的错误。
 */
export function parseChat(input, { filename = "", tz = "Asia/Shanghai" } = {}) {
  const text = decodeBuffer(input);
  if (!text.trim()) throw new Error(tr("文件是空的"));
  const ext = (/\.([a-z0-9]+)$/i.exec(filename)?.[1] ?? "").toLowerCase();
  const trimmed = text.trimStart();
  let result = null;
  const tryers = [];
  if (ext === "json" || /^[[{]/.test(trimmed)) {
    tryers.push(() => {
      try {
        return parseJsonData(JSON.parse(trimmed), tz);
      } catch {
        return null;
      }
    });
  }
  if (ext === "html" || ext === "htm" || /^<(!doctype|html)/i.test(trimmed)) tryers.push(() => parseHtml(text, tz));
  if (ext === "csv" || ext === "tsv" || /^[^\n]*(issender|is_sender|strcontent|createtime|type_name|msgsvrid)[^\n]*\n/i.test(trimmed)) tryers.push(() => parseCsv(text, tz));
  tryers.push(() => parseTxt(text, tz));
  if (ext !== "csv") tryers.push(() => parseCsv(text, tz));
  for (const t of tryers) {
    result = t();
    if (result?.messages.length) break;
  }
  if (!result?.messages.length) {
    throw new Error(
      tr("没认出这份聊天记录的格式。支持：微信导出的 CSV（WeClone/PyWxDump/留痕）、TXT（「时间 昵称」换行「内容」，或每行「昵称：内容」）、Telegram 的 result.json。也可以直接把聊天内容按「昵称：内容」一行一条粘贴进来。"),
    );
  }
  const hasTs = result.messages.some((m) => m.ts);
  if (hasTs) result.messages.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
  return { format: result.format, messages: result.messages, participants: participants(result.messages) };
}

/** 统计每个发言人的消息数，按多到少排。 */
export function participants(messages) {
  const map = new Map();
  for (const m of messages) {
    const p = map.get(m.sender) ?? { name: m.sender, count: 0, self: null, from: null, to: null };
    p.count++;
    if (m.self !== null && m.self !== undefined) p.self = m.self;
    if (m.ts) {
      p.from = p.from === null ? m.ts : Math.min(p.from, m.ts);
      p.to = p.to === null ? m.ts : Math.max(p.to, m.ts);
    }
    map.set(m.sender, p);
  }
  return [...map.values()].sort((a, b) => b.count - a.count);
}

/**
 * 给每条消息标上 who：'ta'（要复刻的人）/ 'me'（用户自己）/ 'other'（群聊里的其他人）。
 * target / me 不传时尽量自动推断。
 */
export function assignRoles(messages, { target = "", me = "" } = {}) {
  const parts = participants(messages);
  const selfKnown = parts.some((p) => p.self === true);
  let meName = me || (selfKnown ? parts.find((p) => p.self === true)?.name : parts.find((p) => looksLikeSelf(p.name))?.name) || "";
  let taName = target || parts.find((p) => p.name !== meName && p.self !== true)?.name || "";
  if (!meName && parts.length === 2) meName = parts.find((p) => p.name !== taName)?.name ?? "";
  if (!taName) throw new Error(tr("没法判断要复刻的是谁，请选择 TA 是哪一位。"));
  if (taName === meName) throw new Error(tr("TA 和你不能是同一个人。"));
  const out = messages.map((m) => ({
    ...m,
    who: m.sender === taName ? "ta" : m.sender === meName || (selfKnown && m.self === true && m.sender !== taName) ? "me" : "other",
  }));
  return { messages: out, target: taName, me: meName };
}
