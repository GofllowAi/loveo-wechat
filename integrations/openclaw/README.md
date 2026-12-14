# 通过 OpenClaw 接入微信 ClawBot

如果你已经在用 [OpenClaw](https://docs.openclaw.ai)，可以让它继续负责"渠道"（微信 ClawBot、Telegram、飞书……），把"人"交给 loveo：人设、永久记忆、情绪、主动关心。

> 不用 OpenClaw 也可以：直接运行 `niannian`，在设置台第 ④ 步扫码，loveo 会按同一套 iLink 协议直连微信，节奏最像真人（逐条发送、正在输入、被打断会改口、按 TA 真实的回复速度）。下面两条路线适合想保留 OpenClaw 的人。注意同一个微信 ClawBot 不要同时被 loveo 直连和 OpenClaw 插件连接。

## 第 0 步：装好官方微信插件

在运行 OpenClaw 的电脑上（就是微信「微信 ClawBot」页面里显示的那条命令）：

```bash
npx -y @tencent-weixin/openclaw-weixin-cli@latest install
```

然后启用插件、扫码登录、重启网关：

```bash
openclaw config set plugins.entries.openclaw-weixin.enabled true
openclaw channels login --channel openclaw-weixin
openclaw gateway restart
```

再把 loveo 的本地服务跑起来（保持运行）：

```bash
niannian serve
```

## 路线 A：把 loveo 当成一个"模型"（推荐，只改配置）

loveo 提供 OpenAI 兼容接口 `http://127.0.0.1:8787/v1`。在 `~/.openclaw/openclaw.json` 里加一个自定义模型提供方，并设为默认模型：

```json5
{
  models: {
    providers: {
      niannian: {
        baseUrl: "http://127.0.0.1:8787/v1",
        api: "openai-completions",
        apiKey: "niannian",            // 引擎没设 server.apiKey 时随便填；设了就填同一个
        models: [
          {
            id: "niannian",
            name: "loveo",
            input: ["text"],
            contextWindow: 32000,
            maxTokens: 2048,
            compat: { supportsTools: false },   // loveo 自己管对话，不需要 OpenClaw 的工具
          },
        ],
      },
    },
  },
  agents: {
    defaults: {
      model: { primary: "niannian/niannian" },
    },
  },
}
```

重启网关后，在微信 ClawBot 里发消息，回复就来自 loveo 了。

这条路线下：

- OpenClaw 发来的系统提示词和历史会被忽略，loveo 只取**最后一条用户消息**，用自己的人设、记忆和历史来回复。
- OpenClaw 会在用户消息外包一层元数据"信封"，loveo 会尽力剥掉。信封格式随 OpenClaw 版本变化，如果发现她在回应一堆 JSON，用 `NIANNIAN_DEBUG=1 niannian serve` 看原文，然后调整 `src/server.js` 里的 `stripEnvelope`。
- 回复是一次性返回的（多条气泡之间用空行分隔）。想让微信里也一条条地发，可以试试 OpenClaw 的分段发送配置（**未在微信插件上验证**，以你安装的版本文档为准）：

  ```json5
  {
    agents: { defaults: {
      blockStreamingDefault: "on",
      blockStreamingBreak: "text_end",
      blockStreamingChunk: { minChars: 1, maxChars: 200, breakPreference: "paragraph" },
      humanDelay: { mode: "natural" },
    } },
    channels: { "openclaw-weixin": { streaming: { block: { enabled: true } } } },
  }
  ```

### 主动消息

OpenClaw 模式下由 OpenClaw 的定时任务（automations）来"敲门"，loveo 决定这次要不要开口：把定时任务的消息内容设为暗号 `[[niannian:proactive]]`。loveo 收到暗号后，按自己的规则（24 小时窗口、免打扰、每日上限、惦记的事是否到点……）判断；想说就返回消息，不想说就返回 OpenClaw 约定的 `NO_REPLY`（不会发出去）。

```bash
openclaw automations edit <定时任务 id> --message "[[niannian:proactive]]"
```

（定时任务的命令随 OpenClaw 版本变化较大，以你安装的版本文档为准；关键只有一点：让它定时给 loveo 发这句暗号。）

## 路线 B：插件桥接（实验性）

`plugin/` 目录是一个 OpenClaw 插件：用 `before_agent_reply` 钩子在模型调用前把这一轮交给 loveo，其它渠道可以照常走 OpenClaw 自己的智能体。

```bash
openclaw plugins install --link /path/to/niannian/integrations/openclaw/plugin
openclaw plugins enable niannian
```

并在 `~/.openclaw/openclaw.json` 里放开对话访问、限定只接管微信：

```json5
{
  plugins: { entries: { niannian: {
    enabled: true,
    hooks: { allowConversationAccess: true },
    config: { endpoint: "http://127.0.0.1:8787", channels: ["openclaw-weixin"] },
  } } },
}
```

> ⚠️ OpenClaw 的插件 API 标注为 experimental。这个桥接是照文档写的，**还没有在真实网关上跑通过**；路线 A 只依赖稳定的 OpenAI 兼容协议，更稳。欢迎实测后提 PR。

## 该选哪条路

| | 直连（`niannian wechat`） | 路线 A：模型提供方 | 路线 B：插件桥接 |
|---|---|---|---|
| 需要安装 OpenClaw | 否 | 是 | 是 |
| 逐条发送 + 正在输入 + 被打断改口 | ✅ 引擎原生 | 取决于 OpenClaw 分段发送 | 取决于 OpenClaw 分段发送 |
| 主动消息 | ✅ 引擎自己发 | OpenClaw 定时任务 + 暗号 | OpenClaw 定时任务 |
| 同时用 OpenClaw 的其它渠道/智能体 | — | 全部渠道都变成 loveo | ✅ 可只接管微信 |
| 验证状态 | 协议已对真实接口验证到出码 | 接口有自动化测试，未连真实网关 | 未实测 |

三条路用的都是设置台里当前上线的角色（数据在 `~/.niannian/clones/<角色>/`），聊天对象默认都是 `owner`，所以记忆是通的。先用 `niannian` 打开设置台，接好模型、导入聊天记录，再按上面的方式接 OpenClaw。
