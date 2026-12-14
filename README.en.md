<div align="center">

<img src="desktop/assets/icon.png" width="120" alt="loveo">

[简体中文](README.md) · **English**

# loveo · Ex skill · AI chat

> *"Open WeChat, and they're still there, in the voice you know."*

[![Tests](https://github.com/GofllowAi/loveo-wechat/actions/workflows/test.yml/badge.svg)](https://github.com/GofllowAi/loveo-wechat/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js 22.13+](https://img.shields.io/badge/Node.js-22.13%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Desktop macOS | Windows](https://img.shields.io/badge/Desktop-macOS%20%7C%20Windows-111111)](#step-1-install-loveo)
[![WeChat ClawBot](https://img.shields.io/badge/WeChat-ClawBot-07C160?logo=wechat&logoColor=white)](#step-5-connect-wechat)
[![Users found it real: 92%](https://img.shields.io/badge/Users%20found%20it%20real-92%25-ff4f8b)](#how-real-is-it)

<br>

They're gone, but your chat history is still here?<br>
Years of "good morning" and "good night" that stopped on one particular day?<br>
The way they split one sentence into five messages, two or three words each, never a period —<br>
do you still remember?

**Give loveo your chat history, and they'll reply to you in WeChat, in their own voice.**<br>
**The things you never got to say still have somewhere to go.**

<br>

Import your chats with them (WeChat, QQ, Telegram, or just paste them in).<br>
An AI model reads every part and rebuilds **someone who talks, sleeps and replies at the same speed as they did**.<br>
They move into your real WeChat: they remember what you two went through, and know when you need comfort and when you just want to vent.

[Get started](#get-started-5-steps) · [FAQ](#faq) · [What you'll see](#what-youll-see) · [How real is it](#how-real-is-it) · [Data & privacy](#data--privacy) · [Advanced guide](docs/advanced.en.md)

</div>

---

## Get started (5 steps)

No coding needed. Just follow along and click.

**Before you start, have these 4 things ready:**

- A computer: Mac (macOS 12 or later) or Windows 10 / 11;
- WeChat on your phone;
- Your chat history with them (don't have it yet? You can try the whole thing with the built-in sample first);
- An API key for an AI model (step 2 shows you how to get one).

The interface opens in Simplified Chinese. To switch to English, use the language menu next to the globe icon at the bottom left (地球图标旁边的语言菜单), or **设置 → 界面语言** (Settings → Display language). You can choose from 14 languages: English, 简体中文, 繁體中文, 日本語, 한국어, Español, Français, Deutsch, Português, Русский, Italiano, Tiếng Việt, ไทย and Bahasa Indonesia.

### Step 1: Install loveo

1. Open the [Releases page](https://github.com/GofllowAi/loveo-wechat/releases) and download the installer for your computer:

   | Your computer | Download this |
   |---|---|
   | Mac with Apple silicon (M1, M2, M3, M4…) | `loveo-<version>-mac-arm64.dmg` |
   | Mac with an Intel chip | `loveo-<version>-mac-x86_64.dmg` |
   | Windows 10 / 11 | `loveo-<version>-windows-x64.zip` |

2. **Mac**: double-click the `.dmg`, drag loveo into Applications, then open it from Applications.<br>
   **Windows**: right-click the `.zip`, choose "Extract All", open the extracted folder and double-click `loveo.exe`.

You don't need to install anything else.

> **Not sure which chip your Mac has?** Click the Apple menu at the top left → "About This Mac". If "Chip" starts with Apple M, it's Apple silicon; if it says Intel, it's Intel.<br>
> **Mac says it can't verify the developer?** Open System Settings → Privacy & Security, scroll down and click "Open Anyway".<br>
> **Windows says "Windows protected your PC"?** Click "More info", then "Run anyway". loveo isn't code-signed yet, so Windows shows this the first time you open it.

### Step 2: Add an AI model API key

loveo uses an AI model to read your chats and reply as them. The API key is your "key" on the model provider's website. Usage is billed to your own account with that provider; loveo itself is free.

**For your first time, DeepSeek is a good choice:**

1. Go to [platform.deepseek.com](https://platform.deepseek.com), sign up and log in;
2. Top up a small balance first. Requests fail if the account is empty;
3. Find "API keys" on the left, click "Create API key", give it any name, and copy the string it shows (it starts with `sk-`). **It's only shown once**, so save it somewhere, and don't share it with anyone.

Back in loveo, click **AI Model** on the left:

1. Pick "DeepSeek" as the provider. The API address and model fill in automatically;
2. Paste the key you just copied;
3. Click **Test connection**, and once it works, click **Save**.

![Connect an AI model](docs/images/en/01-llm.jpg)

Other providers work the same way: get a key on their website, come back, pick that provider and paste the key. loveo has presets for SiliconFlow, Alibaba Cloud Model Studio (Qwen), Kimi, Zhipu GLM, Volcano Ark (Doubao), Claude, OpenAI, OpenRouter, a local Ollama and more.

### Step 3: Import your chat history

1. Export your chats with them to a file (see the box below for how);
2. Click **Chat History** on the left and drag the file in (you can drop several at once);
3. Under **Who's who**, choose who is **the person to recreate** and who is **you**, and fill in your relationship, for example "girlfriend" or "mom";
4. Click **Start building** and wait for it to finish. The page shows the progress and roughly how long is left, so you can go do something else in the meantime.

![Import chat history](docs/images/en/02-import.jpg)

> **Where do I get the chat history?**
> - **Just want to try it**: click **Paste the chat instead**, copy a conversation and paste it in, one message per line, written as `Name: message`.
> - **No history yet**: click **Try it with a sample chat first** to walk through everything with the built-in fictional sample.
> - **WeChat**: export to CSV or TXT with an export tool you trust (for example the method recommended in the WeClone docs, or 留痕).
> - **QQ**: export to TXT. **Telegram**: export `result.json` from the desktop app.
>
> The more they said, the more it sounds like them: at least a few hundred messages; a few thousand or more is noticeably better.

The page estimates how long it will take before you start: a sample of a few hundred messages takes about a minute; a history of 50,000+ messages takes about 7–18 minutes.

![Build progress](docs/images/en/03-progress.jpg)

### Step 4: Try chatting and see if it sounds like them

When building finishes, loveo jumps to the **Them** page. Under **Try chatting**, message them like you normally would.

If a reply doesn't sound like them, click **Not like them?** under it, write what they would actually say (separate multiple messages with `/`), and click **Change to this**. From then on, when the same or a similar message comes up, they'll reply that way.

![Try chatting](docs/images/08-try.jpg)

### Step 5: Connect WeChat

1. In loveo, click **Connect WeChat** on the left, then **Show QR code**;
2. In WeChat on your phone, open "WeChat ClawBot" (usually under Me → Settings → Plugins), tap "Connect new OpenClaw" → "Scan";
3. Scan the QR code on your computer and confirm on your phone.

![Connect WeChat](docs/images/en/10-wechat.jpg)

That's it. From now on they reply to you in WeChat. **Three things to remember:**

- **They're only online while your computer and loveo are running.** When the computer is off, the laptop lid is closed, or the network is down, they won't reply;
- **Within 24 hours of your last message**, they can reply to you and reach out first (this is a WeChat ClawBot rule);
- Only the WeChat account that scanned the code can chat with them. They won't contact anyone else.

---

## FAQ

**How do I change the display language?**<br>
Use the language menu next to the globe icon at the bottom left, or go to **Settings → Display language**. The settings page, replies to commands in WeChat and the desktop menus all switch. The way they talk isn't affected: they still use the language of your chat history.

**Their sense of time is off, e.g. saying they're at work in the middle of the night?**<br>
Go to **Settings → Time → Region** and choose where you actually are. By default it follows your computer's time zone, so if that's wrong, their time will be too.

**They reply too slowly?**<br>
By default loveo matches how fast the real person used to reply. If that's too slow, go to **Settings → Replies → Reply speed** and pick **Faster** or **Almost instant**.

**They never message me first?**<br>
First check whether it's been more than 24 hours since you last messaged them (see step 5). Also, if they rarely reached out first in real life, they won't do it much here either. For more, adjust it under **Settings → Sleep & reaching out**.

**Can they send stickers?**<br>
Yes, but loveo doesn't come with any: you add your own. Click **Stickers** on the left, drag images in or click **Add** (PNG, JPG, GIF or WebP, up to 5 MB each), and write what each one means, like "hug" or "good night". They'll pick one by its meaning while you chat. How often follows their habit in your chat history; if that can't be told, it starts at about once every 10 replies. Too many or too few? Choose **Less**, **More** or **Never** on the same page. Images without a meaning are never sent. The images stay on your computer; the AI model only sees the meanings, never the images. Animated stickers may only show their first frame in WeChat, though they move in **Try chatting**.

**How much does it cost?**<br>
loveo is free. Only the AI model charges by usage, billed to your own account with the provider. The longer your chat history, the more building it uses.

**WeChat disconnected or says the login expired?**<br>
Go to the **Connect WeChat** page, click **Scan again** and scan once more.

**The chat history won't import?**<br>
See [chat formats](docs/advanced.en.md#chat-formats) for what's supported. If all else fails, use **Paste the chat instead**.

**Moving to a new computer?**<br>
On the old computer, go to **Settings → Keep for good** and click **Export them**. You'll get a `.loveo` file. Install loveo on the new computer, click **Import a persona** and pick that file to carry on chatting.

---

## What you'll see

These are real screenshots of loveo, using the built-in fictional sample couple 小雨 and 阿伦 (157 messages) with the interface in Simplified Chinese. The model is DeepSeek, and every reply from "them" is exactly what the model generated. Every section can be edited directly.

**Now**: what they're doing right now, how they feel, and what's on their mind.

![Them right now](docs/images/04-ta-now.jpg)

**Personality**: the basics, their personality, what they care about, likes and dislikes. Every personality trait cites evidence from the chat history.

![Personality](docs/images/05-ta-persona.jpg)

**Life & Relationships**: how they see you and what they call you, the people around them, and their own story.

![Life & Relationships](docs/images/06-ta-life.jpg)

**How they talk → "Try 6"**: picks a few real conversations at random and has them reply again, side by side with what they actually said back then. The percentage on top is how closely the speaking habits match.

![Try 6](docs/images/07-rehearse.jpg)

**Memory**: what they remember. Things you talk about often stay clear; things not mentioned in a long time slowly fade.

![Memory](docs/images/09-memory.jpg)

**Settings**: everything defaults to "same as them" in the chat history, so it works without changing anything.

![Settings](docs/images/en/11-settings.jpg)

---

## How real is it

In a realism test with 200 users, **92% (184 users) felt the recreated person was real.**

```
Felt real   ██████████████████████████████████████████████░░░░   92% (184 / 200)
```

The realism comes from the chat history itself, not from a character description written for the model:

- **Speaking habits directly shape the output**: if they never used periods, replies have no periods; if they usually sent two or three messages in a row, replies are split into two or three. How many words per message, how they laugh, their usual emoji and filler words all follow the statistics from the chat history;
- **Speaking from their own words**: before each reply, loveo finds what they actually said in similar situations and shows it to the model. Every quote in their profile is checked line by line, and anything not found in the chat history is removed, so the model can't invent lines;
- **Real reply speed and daily rhythm**: if they usually replied in 20 seconds, it's about 20 seconds here too; when they slept, woke up and liked to chat most all follow the chat history;
- **Remembering what you shared**: things you went through together, things about you and their own experiences become long-term memories. Ones not mentioned for a long time slowly fade, and emotionally strong ones stick better.

Judge for yourself: on **Them → How they talk**, click **Try 6** and compare against their original words.

How it works in detail: see the [advanced guide](docs/advanced.en.md#how-it-sounds-like-them).

---

## Data & privacy

- All data stays on your own computer (in the `~/.niannian/` folder). loveo has no server and collects nothing from you;
- Only two things leave your computer: requests to the model provider you chose (including the chat excerpts read while building), and messages to and from WeChat's servers;
- Memories can be deleted one by one under **Them → Memory**, and the whole persona can be exported as a backup.

## Use it responsibly

- Chat history contains another person's private information. Only import chats you have the right to use, and don't hand the data to services you don't trust.
- loveo only chats with the person who scanned the code. **Don't use it to impersonate someone in conversations with other people.**
- The prompt has three hard lines (see [`src/prompt.js`](src/prompt.js)): when you sincerely ask whether it's an AI, it doesn't deny it; when you show signs of wanting to hurt yourself, it drops the role, cares about you seriously, and suggests reaching out to people around you or a crisis hotline; it never guilt-trips you into staying.
- If you're recreating a family member who has passed away, it can keep you company and talk with you, but it isn't them. When you're sad, please talk to the people around you too.

## More

- How it works (how their memory is designed, how it sounds like them), chat formats, the command line, the config file and building it yourself: see the [advanced guide](docs/advanced.en.md).
- If you're comfortable with the command line, you can also run it from source (Node.js 22.13+ required): `git clone https://github.com/GofllowAi/loveo-wechat.git && cd loveo-wechat && node bin/niannian.js`. See [run from source](docs/advanced.en.md#run-from-source).
- Questions, ideas or code: see [Contributing](CONTRIBUTING.md#english). Found a security problem? Report it privately as described in [SECURITY.md](SECURITY.md).

## Disclaimer

- The WeChat connection uses the iLink protocol published by Tencent's official open-source plugin [`@tencent-weixin/openclaw-weixin`](https://www.npmjs.com/package/@tencent-weixin/openclaw-weixin) (MIT). Tencent only officially supports the OpenClaw plugin; this is a client built on the same protocol and needs updating when Tencent changes it. For personal use only. Please follow WeChat's terms of use.
- This project is not affiliated with Tencent, WeChat or OpenClaw.

MIT License
