# 参与 loveo / Contributing

[English summary below](#english)

欢迎提问题、提建议、改代码。动手前请先看完这一页，尤其是**隐私**那一节。

## 隐私（最重要）

loveo 处理的是真人之间的私人聊天记录。在这个仓库里：

- **不要**提交、粘贴、截图任何真实的聊天记录、名字、记忆、人设，Issue 和 PR 里也一样；
- 测试、示例、截图只用自带的虚构样例「小雨和阿伦」（`examples/sample-chat.txt`，英文版 `examples/sample-chat.en.txt`），并且用临时的数据目录（`--home` 一个新文件夹），不要在自己的 `~/.niannian` 里做；
- API Key 只通过环境变量 `NIANNIAN_LLM_API_KEY` 传给临时进程，不要写进文件、日志或截图。

## 开发

需要 Node.js ≥ 22.13，不用装任何依赖。

```bash
git clone https://github.com/GofllowAi/loveo-wechat.git && cd loveo-wechat
node bin/niannian.js --demo --home .niannian-preview --no-open --port 8788   # 离线演示，不碰真实数据
node --test "test/*.test.js"                                                  # 全部测试
```

改了说话习惯、提示词、生成后的修正这类影响「像不像真人」的地方，可以再跑一遍真实度测评，和改之前比（要本机登录 Claude 命令行；数据和用法见 [eval/README.md](eval/README.md)）：

```bash
node eval/run.mjs --label 改之前   # 改动前跑一次
node eval/run.mjs --label 改之后   # 改动后再跑一次
node eval/report.mjs 改之前 改之后  # 逐题对比，标出超出随机波动的变化
```

代码结构和原理见[进阶说明](docs/advanced.md#架构)。

## 约定

- **不加运行时依赖。** 存储用内置的 `node:sqlite`，HTTP、WebSocket、测试都用 Node 自带的。
- **改行为要配测试；修 bug 先写一个能复现的测试。** 测试在 `test/`，`test/helpers.js` 里有内存数据库、假时钟、假渠道。
- **改提示词时顺带改 `src/llm/mock.js`**，让离线假模型的行为和真模型应有的一致。
- **界面文字**：原文写简体中文，用 `tr()`（服务端）或 `T()`（页面）包起来，再把译文补进 `src/i18n/locales/` 的各语言文件。`node scripts/i18n-keys.mjs --missing` 能看到缺哪些。
- 注释和提交信息用中文；界面和文档用大白话，说清楚是什么、点哪里。
- 所在地区由用户自己选，不要在代码里写死时区。

## 提交 PR

1. 从 `main` 开一个分支；
2. 跑一遍 `node --test "test/*.test.js"`，全部通过；
3. 按 PR 模板里的清单检查一遍再提交。

---

## English

Issues, ideas and pull requests are welcome. The short version:

- **Privacy first.** Never commit, paste or screenshot real chat history, names, memories or personas, including in issues and PRs. Use only the fictional sample (`examples/sample-chat.txt` / `examples/sample-chat.en.txt`) in a temporary `--home` folder. Pass API keys only through the `NIANNIAN_LLM_API_KEY` environment variable.
- **Setup**: Node.js ≥ 22.13, no dependencies. Run the offline demo with `node bin/niannian.js --demo --home .niannian-preview --no-open --port 8788` and the tests with `node --test "test/*.test.js"`. For changes that affect how human the replies feel, the realism benchmark in `eval/` (see `eval/README.md`, Chinese) compares before and after.
- **Rules**: no runtime dependencies; behavior changes come with tests (bug fixes start with a failing test); prompt changes also update `src/llm/mock.js`; UI strings are written in Simplified Chinese, wrapped in `tr()` / `T()`, and translated in `src/i18n/locales/` (`node scripts/i18n-keys.mjs --missing` lists gaps).
- See the [advanced guide](docs/advanced.en.md#architecture) for how the code is organized.
