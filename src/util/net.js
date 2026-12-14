import { tr } from "../i18n/index.js";

const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0)$/i;

/**
 * 连不上模型接口时给一句说人话的提示，代替 Node 自带的「fetch failed」。
 * 本机地址多半是 Ollama 没打开；远程地址给出主机名和原因（连接被拒、找不到域名、超时……）。
 */
export function connectError(url, err) {
  let host = String(url);
  try {
    host = new URL(url).host;
  } catch {}
  const hostname = host.replace(/:\d+$/, "");
  if (LOCAL.test(hostname)) return new Error(tr("连不上 {host}。如果用的是本机 Ollama，先把它打开（或在终端里运行 ollama serve）再试。", { host }));
  const reason = err?.name === "TimeoutError" ? tr("超时") : err?.cause?.code || err?.cause?.message || err?.message || "";
  return new Error(tr("连不上 {host}（{reason}）。检查接口地址和网络。", { host, reason }));
}
