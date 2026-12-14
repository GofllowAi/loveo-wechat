// 库入口：也可以不走命令行，直接在自己的程序里用。
export { App } from "./app.js";
export { Companion } from "./engine.js";
export { Store } from "./store.js";
export { Memory } from "./memory.js";
export { loadConfig } from "./config.js";
export { loadPersona, parsePersona } from "./persona.js";
export { createLlm } from "./llm/index.js";
export { createServer } from "./server.js";
export { WechatChannel } from "./channels/wechat/index.js";
export { IlinkClient } from "./channels/wechat/ilink.js";
export { parseChat, assignRoles } from "./importer/parse.js";
export { analyzeStyle, styleGuide } from "./importer/style.js";
export { buildExchanges, CorpusIndex } from "./importer/corpus.js";
export { runImport } from "./importer/index.js";
export { qrMatrix, qrSvg, qrTerminal } from "./util/qr.js";
