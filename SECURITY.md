# 安全和隐私 / Security

## 报告安全问题

发现安全漏洞（比如别的网页能调用设置台的接口、数据或 API Key 可能被读到），请**不要**公开发 Issue。请在仓库的 **Security → Report a vulnerability** 里私下报告，写清楚怎么复现。收到后会尽快回复并修复。

报告里不要附带真实的聊天记录、名字或 API Key。

## loveo 怎么保护你的数据

- 所有数据都在你自己电脑的 `~/.niannian/` 里，loveo 没有服务器，不收集任何东西；
- 离开电脑的只有：发给你自己选的模型服务商的请求，和微信服务器之间的消息收发；
- 设置台只监听 `127.0.0.1`，并校验 Host / Origin；要对外开放必须设置 `server.apiKey`；
- `config.json`（含 API Key）的权限是 600；导出的 `.loveo` 文件不包含 API Key。

---

## Reporting a vulnerability

Please **don't** open a public issue for security problems. Report them privately via **Security → Report a vulnerability** on this repository, with steps to reproduce. Don't include real chat history, names or API keys in the report.

All data stays in `~/.niannian/` on your own computer; the settings page only listens on `127.0.0.1` and checks Host/Origin; `config.json` is mode 600 and exports never include the API key.
