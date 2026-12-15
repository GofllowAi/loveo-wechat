# loveo advanced guide

**English** · [简体中文](advanced.md)

The 5 steps in the [README](../README.en.md) are all you need to get going, so feel free to skip this page. It's for people who want to dig deeper: how their memory and way of talking are built, which chat formats are supported, the command line, the config file, and building it yourself.

- [Desktop app and building it yourself](#desktop-app-and-building-it-yourself) (including [run from source](#run-from-source))
- [Their "mind"](#their-mind) · [How it sounds like them](#how-it-sounds-like-them) · [Gets better the more you use it](#gets-better-the-more-you-use-it)
- [Chat formats](#chat-formats) · [About the WeChat connection](#about-the-wechat-connection) · [Stickers](#stickers) · [Commands](#commands)
- [Settings](#settings-same-as-them-by-default) · [Keep for good](#keep-for-good) · [Data & privacy](#data--privacy) · [Config file](#config) · [Display language](#display-language) · [Architecture](#architecture) · [Development](#development)

## Desktop app and building it yourself

| System | Download | Notes |
|---|---|---|
| macOS 12+ | `loveo-<version>-mac-arm64.dmg` (Apple silicon) / `mac-x86_64.dmg` (Intel) | Drag into Applications. A native window that lets the desktop show through (clear or frosted, your choice in Settings); closing the window keeps it in the menu bar |
| Windows 10 / 11 | `loveo-<version>-windows-x64.zip` | Extract, then double-click `loveo.exe`. On Windows 11 the desktop shows through the window (clear or frosted, your choice in Settings); closing the window keeps it in the tray |

Both are on the [Releases](https://github.com/GofllowAi/loveo-wechat/releases) page. Installers are built automatically by GitHub Actions when a `v*` tag is pushed (see `.github/workflows/desktop.yml`). To build them yourself:

```bash
desktop/macos/build.sh          # makes dist/loveo.app; add DMG=1 to also make a .dmg
pwsh desktop/windows/build.ps1  # needs the .NET 8 SDK; makes dist/loveo-…-windows-x64.zip
```

The desktop app ships with its own Node runtime and shares `~/.niannian/` with the command-line version. ⌘1–⌘5 (Ctrl+1–5 on Windows) switch between the five pages on the left, and ⌘, opens Settings. The menus, notifications and tray follow the display language you pick on the settings page.

**Keeping them online.** They can only reply in WeChat while your computer is on and loveo is running. The desktop app helps with that (switches under **Settings → Running on this computer**, all on by default):

- **Open at login**: once you've connected WeChat, loveo starts in the background when the computer starts, without opening a window (a Login Item on macOS 13+, a startup entry for the current user on Windows);
- **Keep the computer awake while connected to WeChat**: the screen still turns off as usual, the computer just doesn't fall asleep on its own; it also isn't throttled into a background power-saving mode;
- **Status in the menu bar / tray**: "Xiaoyu is online and replying in WeChat", "WeChat login expired, please scan again"…;
- **Disconnect alerts**: when the WeChat login expires you get a system notification; click it to go straight to the QR code page. After a network drop or waking from sleep it reconnects automatically;
- **Restarts itself if the background service crashes.**

With the laptop lid closed, the computer off or no network, they're definitely offline; nothing on the computer can change that. If you want them online 24/7, run loveo on a computer that's always on.

### Run from source

Requires Node.js ≥ 22.13. No dependencies to install.

```bash
git clone https://github.com/GofllowAi/loveo-wechat.git && cd loveo-wechat
node bin/niannian.js
```

Your browser opens the settings page (http://127.0.0.1:8787). Follow the 5 steps in the [README](../README.en.md#get-started-5-steps).

You can try it without an API key, too:

```bash
node bin/niannian.js --demo
```

Demo mode uses a built-in offline fake model. On the **Chat History** page, click **Try it with a sample chat first** and the whole flow works end to end.

> Claude is called directly over its HTTP API, like every other provider, so there is nothing to install. Fill in the API key in the dashboard, or set `ANTHROPIC_API_KEY`.

## Their "mind"

A person is more than the way they talk. While building, the AI model reads the chat history part by part and puts together their whole "mind", shown in several sections on the **Them** page of the settings page. Every section can be edited directly:

| Section | Contents |
|---|---|
| **Now** | What they're doing right now (from the daily rhythm in the chats), their mood and why, **what they're thinking**, what's on their mind, what happened today, how long you've known each other |
| **Personality** | The basics, personality traits (each with evidence from the chats), what they care about, likes and dislikes, habits, what they're like when happy / angry / sad / caring / sulking, things they'd never do |
| **Life & Relationships** | The people and pets around them, their own story, what's been worrying them lately; how they see you and what they call you, how you two get along, important things, in-jokes, sore spots |
| **How they talk** | Habits measured from the chat history (see the next section), plus a written description |
| **Memory** | Several kinds of memory modeled on the human brain, linked into a **memory network** (see below) |

**Think first, then talk.** Before every reply they think something to themselves ("overtime again, I feel for him, but I'm also a bit mad he doesn't look after himself"). You don't see it, but it sets the mood and tone of the reply and carries into the next turn. Turn on **Inner thoughts** while trying out a chat to see it. Thoughts are written in the language you two chat in.

**Remembering like a person.** Their memory is designed after how the human brain divides the work, not as a database that "remembers everything perfectly forever":

| In the brain | In loveo |
|---|---|
| **Working memory** (prefrontal cortex, holds only a few things at once) | At most 9 memories in mind right now; if one isn't thought of again within half an hour, it drops out. Visible on the **Now** page |
| **Episodic memory** (hippocampus: what happened when and where) | Things you went through together and their own experiences, with dates |
| **Semantic memory** (cortex: facts and understanding) | Facts and preferences about you, plus insights distilled from several experiences during sleep ("he's very busy at work and often does overtime") |
| **Emotional memory** (amygdala: the stronger the emotion, the stronger the memory) | Every memory carries happy / sad and how intense it is. Intense things are remembered better from the start; when they're down, sad memories come up more easily, and happy ones when they're happy |
| **Forgetting curve and spacing effect** | Every memory has a "stability". The longer it goes unrecalled, the hazier it gets; recalling it just before it's forgotten strengthens it more than repeating it right after learning |
| **Hazy recall** | Things not thought of in a long time come out with some uncertainty ("I think it was… maybe?"); hazy things aren't stated with false certainty |
| **Priming** | Something just recalled is easier to recall again in the next half hour; directly recalled memories are "warmer" than ones that came up by association |
| **Sleep consolidation** | Every night after they fall asleep, they tidy up: replay important and emotional things (strengthening them), merge several similar experiences into one insight, and weaken and prune long-unused weak associations. Memories themselves are never deleted |
| **Spontaneous recall** | On an anniversary, or in a quiet moment, they suddenly remember something unforgettable and bring it up with you |
| **Prospective memory** | Things you said you'd do (an interview, a checkup) come back to them at the right time, and they ask how it went |
| **Procedural memory** | How to talk: real conversation snippets and speaking habits, not "recalled" but built straight into the replies |

**Memory network.** These memories aren't a list but a web:
- Memories that mention the same person, the same thing or the same day are linked;
- When they recall a memory, they **associate** along the links to related ones (spreading activation). Ask "how's Cola doing lately?" and they don't just recall "Cola got sick and went to the vet", but also "Dr. Wang said to get a checkup every six months";
- Memories that are often recalled together get stronger links (use makes them stick);
- Their own experiences and things they've said are remembered too, so they won't contradict themselves later.

Under **Them → Memory** you can see in plain language what they remember: grouped into **About you** / **Things between you** / **Their own life**, each marked **Remembers clearly** or **A bit hazy**. You can search whether they remember something, make them forget something, or have them remember something new. Tidying memories during sleep is something they do on their own in the background. To watch their mind at work, switch to **Neural activity**: this is the cyber-them's brain, with three regions slowly turning in 3D. The **prefrontal cortex** handles thinking and talking, the **hippocampus** is memory (each memory is a neuron there, and the lines are associations between memories), and the **amygdala** handles emotion (how much it fires follows their current mood). The whole brain constantly runs a simplified integrate-and-fire model: membrane potentials build up slowly, neurons occasionally fire on their own, signals travel along synapses, and pink diamond-shaped inhibitory neurons keep the excitement in check. The clearer a memory and the more recently it came up in a chat, the more often it fires. Every time they talk (trying out a chat, replying to you in WeChat, reaching out first), the brain replays exactly what happened that time: the **memories actually recalled** in the hippocampus are stimulated again and again and get a gold ring, excitement spreads along the associations → the amygdala responds with emotion according to the current mood → the prefrontal cortex fires in a dense burst to put the reply together. Newly remembered things get a purple "encoding" in the hippocampus. Below are the live firing rate, average membrane potential, how many memories were recalled this time (association completion rate), current mood, an activity trace and a log of recent bursts. Drag to rotate, scroll to zoom, click a memory for details.

Don't want them to forget? Choose **Remember forever** under **Settings → Memory**.

## How it sounds like them

"Write a character description and have the model play the part" isn't enough: the model talks in its own voice and sounds more like customer service the longer you chat. loveo rebuilds them from four layers:

| Layer | Where it comes from | How it's used |
|---|---|---|
| **Speaking-habit statistics** | Measured from every one of their messages: words per message, how many messages in a row, whether they use periods, whether they break sentences with spaces or commas, how they laugh (how many "ha"s), catchphrases, filler words, favorite emoji, reply speed, daily rhythm | Written into the prompt, and **directly enforced on the output**: if they never use periods, periods are removed; if they send 2–3 messages at a time, the reply is split into 2–3; reply speed is covered below |
| **Real conversation snippets** | The chat history cut into "what you said → how they replied" pairs | Before each reply, loveo retrieves **what they actually said in similar situations** for the model to refer to; a set of "signature" snippets covering all kinds of situations also goes into the fixed prompt |
| **Their mind** | The AI model "understands" the whole chat history in four steps (see below) | Put into the prompt; you can edit each part on the settings page |
| **Memory network** | Things about you, things you went through together and their own experiences from the chat history, organized by the model; it keeps organizing after every chat and distills again during sleep | Recalled by relevance, clarity, emotion and current mood, then expanded along the links; hazy things are said less confidently; things due on a certain day come back on their own |

**How the model "understands" them (the four steps of building):**

1. **Read every part closely**: the chat history is cut into parts (up to about 8,000 characters each; several messages one person sent within a few minutes are merged into one line, with the name and time written once). **Every part is read, none skipped**, 8 at a time. From each part it extracts: their basics, personality (with evidence), what they care about, their views, likes and dislikes, habits, the people around them, their own experiences, what they're like when emotions run high, the way they talk, **catchphrases (copied word for word)**, **how they reply to all kinds of things (with their original words)**, what's been worrying them, their mood at that time; plus things about you, what happened between you, topics you often talked about, your in-jokes and sore spots.
2. **Summarize along the timeline**: parts from the same period (roughly by month, at most 18 periods) are combined into a picture of their life, mood and your relationship at that time. That way they know how they got to where they are and what "now" looks like, and won't treat something from three years ago as yesterday.
3. **Put together the profile and check the quotes**: all the material becomes one profile (where things changed, the most recent wins), including the stages of "how you two got here". Then every quote and catchphrase in the profile is **checked line by line**, and anything not found in the chat history is removed, so the model can't invent lines.
4. **Organize long-term memories**: different versions of the same thing are merged into one; things that changed over time (a new job, a move, breaking up and getting back together) become one memory with dates, so there are no contradicting memories; the model rates each memory's importance and emotional tone, and important or often-mentioned things are remembered better. Anything the model missed is added back as-is, so nothing is lost.

The building page shows the progress of each step, for example "AI reading the chat history part by part (38/120)", along with time spent and **how long is left** (calculated live from this model's actual speed). It also gives a range before you start: for example, a 2 MB+ history with 50,000+ messages is about 80 parts and takes about 7–18 minutes, depending on the provider's speed.

All replies requested from the model during building are **streamed**: as long as the model is still writing, it doesn't count as a timeout, so a long part won't be treated as timed out and redone. When the provider says there are too many requests (429), loveo automatically reads fewer parts at a time and waits as long as the provider asks before retrying.

**Reply speed follows the real timing in the chat history.** While building, loveo measures every gap between your message and their reply, in several situations:

- How fast they usually replied mid-conversation (less than 10 minutes since the last message), and how fast when you came back after a while;
- Whether they replied faster or slower late at night, in the morning, afternoon or evening;
- How fast they typed when sending several messages in a row.

Each reply waits for a time drawn from these real distributions, so if they usually replied in 20 seconds, it's about 20 seconds here too; if they only checked their phone after a while, the reply comes later here as well. If you send more messages before they've "picked up the phone", the timer doesn't restart; they read and reply to everything together when the time comes. The Settings page spells out the numbers (for example "replies every 3 minutes on average, usually within 21 seconds mid-conversation"). If that's too slow, choose **Faster** or **Almost instant**.

**Compare with their original words.** On **Them → How they talk**, click **Try 6**: it picks a few real conversations from the chat history at random, has the current them reply in the same situation, puts the reply next to what they actually said back then, and scores how well the speaking habits match (length, number of messages, punctuation, laughing, emoji). While replying again, the model doesn't see that original reply or the snippets around it, so it can't copy the answer. If something doesn't sound like them, click **Doesn't**, and similar messages will follow their original words more closely.

A few more details:

- **Waits for you to finish**: if you send several messages in a row, they wait until you stop and reply to all of them.
- **Can be interrupted**: if you say something while they're still sending a series of messages, the unsent ones are dropped and they reply again with your new message in mind.
- **"Typing…"**: WeChat shows a typing indicator, and how long it lasts depends on the length of the message.
- **Picks up where you left off**: the last part of the imported chat goes into the conversation history, so the first time you chat in WeChat, they remember where you left off.
- **Reaches out first**: good morning and good night, asking about things you mentioned when the time comes ("how did the interview go?"), modeled on how they used to start conversations. If they rarely reached out in real life, they'll do it less here too.

### Gets better the more you use it

If a reply doesn't sound like them, just say what they'd actually say. Click **Not like them?** while trying out a chat on the settings page, or send it straight from WeChat:

```
#wrong overtime AGAIN!! / is your boss the devil or what
```

The corrected reply replaces the original in the conversation, and the chat continues from the corrected version. From then on, when the same or a similar message comes up (even worded differently), they'll reply that way, not just use it as a hint for tone. Other commands in WeChat: `#remember …` (add a memory), `#pause` / `#resume`, `#status`, `#help`. The Chinese forms work too (`#不像`, `#记住`, `#暂停`, `#继续`, `#状态`, `#帮助`, plus Traditional Chinese). Replies come in the display language.

## Chat formats

Detected automatically. You can upload several files at once:

| Source | Format |
|---|---|
| WeChat | CSV: the export format recommended by the WeClone docs (`id,MsgSvrID,type_name,is_sender,talker,room_name,msg,src,CreateTime`, checked against the WeClone source); other export tools with columns like `IsSender` / `StrContent` (such as 留痕) are recognized too |
| WeChat / QQ | TXT: "time nickname" with the message on the next line, or "nickname time" with the message on the next line (QQ numbers are stripped automatically) |
| Anywhere | Pasted text: one `Nickname: message` per line |
| Telegram | `result.json` exported from the desktop app |
| Other | A JSON array of messages, or HTML (embedded message data is used if found, otherwise it's parsed as text) |

UTF-8, UTF-16 and GBK encodings are detected automatically. Images, voice messages and stickers become placeholders and don't affect how their writing style is learned.

**How much history is enough**: at least a few hundred of their messages; a few thousand or more is noticeably better. By default the **whole** chat history is read; for a very large history where you want a quick look first, you can choose **Sample**. The settings page shows roughly how many parts will be read, how many model calls it takes (reading every part, the timeline, the profile and organizing memories combined) and how long it should take.

You can also import from the command line:

```bash
node bin/niannian.js import chat.csv --target Yu --me Alan --relation girlfriend
```

## About the WeChat connection

For the QR code steps, see [step 5](../README.en.md#step-5-connect-wechat) in the README.

- **24-hour window**: WeChat ClawBot only accepts replies within 24 hours of your last message. They can only reach out first during that window too.
- **Only chats with you**: only the WeChat account that scanned the code can chat with them. Group chats are ignored, and they won't talk to anyone else on your behalf.
- **Keep it running**: loveo runs on your computer. Once the computer is off or the app has quit, they stop replying.

If you'd rather not open the web page, you can scan in the terminal: `node bin/niannian.js wechat`.

If you already use OpenClaw, you can also plug loveo into it as a "model"; see [integrations/openclaw/README.md](../integrations/openclaw/README.md).

## Stickers

loveo doesn't come with any stickers; you add your own on the **Stickers** page on the left. Drag images in or click **Add**; you can pick several at once.

- **Formats and size**: PNG, JPG, GIF, WebP (recognised by the file's contents, not its extension), still images only for now (WeChat gets them as images and shows just the first frame of an animation, so animated files aren't accepted), up to 5 MB each and 60 MB per persona in total (every daily backup holds a copy too, so there has to be a limit). Adding the same image twice keeps only one.
- **Meaning**: guessed from the file name, so `hug.gif` becomes "hug"; names that say nothing, like `IMG_0231`, are left blank and you can click the image to write one. **Images without a meaning are never sent**, because the AI model can't see the images, only the meanings you wrote.
- **How often**: counted from the chat history: on average, how many times they spoke for each sticker they sent (separately for right after you sent a sticker, and otherwise). If the history can't tell stickers from ordinary pictures, or kept no placeholders at all, it starts at about once every 10 replies; with little history it's blended with that default; if they spoke more than 200 times without one, they don't send stickers. You can switch to **Less**, **More** or **Never** on the same page.
- **How one is picked**: each turn, the program decides from that rate whether a sticker is allowed this time (a missed one is remembered, and right after one they take a break, so in the long run it matches their rate). Only then does the AI model get the meanings of a few stickers and decide whether one fits; if none does, it sends none. No stickers when you're upset, ill or arguing, or when they're angry themselves.
- **Where**: both in **Try chatting** and in WeChat, where it's sent as an image. OpenClaw (`/v1`) and the terminal only send text.

## Commands

| Command | What it does |
|---|---|
| `loveo` | Opens the settings page and connects WeChat (if logged in) |
| `loveo import <files…>` | Imports and builds from chat history in the terminal |
| `loveo chat` | Chats with the current persona in the terminal (for debugging) |
| `loveo wechat` | Only scans to connect WeChat in the terminal |
| `loveo serve` | Only runs the settings page and the OpenAI-compatible API, without WeChat (for OpenClaw) |
| `loveo memory list\|search\|add\|forget\|export` | Manages memories |
| `loveo doctor` | Runs a self-check |

Common options: `--demo` offline demo, `--home <folder>` use a different data folder, `--port <port>`, `--no-open` don't open the browser.

To use the `loveo` command directly, run `npm link` once in the project folder (the old `niannian` command still works). The command-line output is in Chinese for now; the settings page, WeChat command replies and desktop menus follow the display language.

## Settings: "same as them" by default

The first option of every setting on the Settings page is **Same as them**, and the small print below spells out what that means with numbers from the chat history. It works without changing anything; if something feels off, fine-tune it. Changes save and take effect immediately (no "Save" button needed):

| Setting | Options |
|---|---|
| Region | Follow this computer / Mainland China (Beijing time) / Hong Kong / Taiwan / Japan / US Eastern… They wake up, sleep and eat by this region's clock, and times on the page use it too; chat history that only has "hour:minute" is read in this region as well. Changing the region keeps the clock times of imported history (21:43 stays 21:43), and messages actually exchanged in WeChat aren't touched. If your computer's time zone differs from where you really are (say you're in China but the computer is set to New York), just pick it here |
| Reply speed | Same as them / Faster (waits at most 3 minutes) / Almost instant |
| Message length | Same as them / Shorter / Say more |
| Wait until you're done | Right away / A moment / Until you're done |
| Think before replying | On / Off (off is a bit faster and cheaper) |
| Sleep schedule | Same as them (when they slept and woke, from the chats) / Custom / Never sleeps |
| Reaching out first | Same as them (as often as they used to start conversations) / More / Less / Never, plus a daily limit and quiet hours |
| How often to send stickers (on the **Stickers** page) | Same as them / Less / More / Never; see [Stickers](#stickers) |
| Memory | Like a real person (fades if not mentioned for a long time) / Remember forever |
| Display language | English / 简体中文 / 繁體中文 / 日本語 / 한국어 / … (see [Display language](#display-language)) |

## Keep for good

- **Automatic daily backups**: a full backup of each persona every day (chat history, real conversation snippets, memories, personality, the stickers you added), keeping the last 14 days, in `~/.niannian/backups/<date>/`.
- **Export / import them**: under **Settings → Keep for good**, click **Export them** to save everything about them as one `.loveo` file (in your Downloads folder). After moving to a new computer or reinstalling, click **Import a persona** and pick that file to carry on chatting. Files from automatic backups and `.niannian` files exported before the rename can be imported directly too. Exported files don't include your API key.

## Data & privacy

All data lives in `~/.niannian/` on your own computer:

```
~/.niannian/
  config.json              model settings (including the API key, permissions 600)
  wechat/                  WeChat login credentials
  clones/<persona>/
    clone.json             personality profile, speaking-habit statistics, signature conversations
    data.db                imported chat history, real conversation snippets, later chats, memories, stickers
  backups/<date>/          daily automatic backups (one .loveo file per persona)
```

- The only things that leave your computer: requests to the model provider you chose (including the chat excerpts read while building), and messages to and from WeChat's servers.
- The settings page only listens on `127.0.0.1` and checks Host/Origin, so other web pages can't call it behind your back. Opening it to the network requires setting `server.apiKey`.
- Memories can be deleted one by one on the settings page, and `niannian memory export` exports all of them.

## Config

Most settings can be changed on the settings page. The full config is in `~/.niannian/config.json`:

```jsonc
{
  "llm": { "provider": "openai", "preset": "deepseek", "baseUrl": "https://api.deepseek.com/v1", "apiKey": "sk-…", "model": "deepseek-chat" },
  "utility": {},                  // model for building and organizing memories; empty = same as above. Set a cheaper one to save money
  "embedding": { "baseUrl": "", "apiKey": "", "model": "" },   // optional: semantic memory search
  "activeClone": "c-…",           // the persona currently online
  "humanize": { "realism": "data", "length": "data", "debounceMs": 2500 },  // realism: data (same as the chats) / faster / fast
  "schedule": { "mode": "data", "wake": "", "sleep": "" },               // data / custom / always (never sleeps)
  "mind": { "innerThought": true },
  "memory": { "forgetting": "human" },                                   // human / never
  "proactive": { "enabled": true, "level": "data", "maxPerDay": 3, "quietHours": "23:30-08:00" },
  "stickers": { "level": "data" },                                   // stickers: data (same as them) / less / more / off
  "backup": { "enabled": true, "keep": 14 },
  "desktop": { "autoStart": true, "keepAwake": true },               // desktop app: open at login, keep the computer awake while connected
  "ui": { "lang": "zh-CN" },                                         // display language, see below
  "server": { "host": "127.0.0.1", "port": 8787, "apiKey": "" }
}
```

With Claude, a server-side fallback for refusals (`llm.fallbacks`) is on by default: if the model refuses, it retries with another model automatically.

## Display language

The settings page defaults to Simplified Chinese. Available: English, 简体中文, 繁體中文, 日本語, 한국어, Español, Français, Deutsch, Português, Русский, Italiano, Tiếng Việt, ไทย, Bahasa Indonesia. Change it from the language menu at the bottom left or under **Settings → Display language**. It's stored as `ui.lang` in `config.json`, and the `NIANNIAN_LANG=ja` environment variable overrides it. After switching, the settings page, replies to commands in WeChat (both English and Chinese commands like `#help` / `#帮助` work) and the desktop menus and notifications all follow.

How they talk, and the personality and memories built from the chats, use the language of the chat history itself, regardless of the display language: an English chat history gives you an English-speaking them.

**Fixing or adding translations**: the source text of the interface is Simplified Chinese, and each language's translations are in `src/i18n/locales/<lang>.json` (keys are the Chinese source strings; placeholders like `{name}` must be kept as-is).

```bash
node scripts/i18n-keys.mjs --missing   # shows which strings each language is missing
```

`test/i18n.test.js` checks that every language is complete and no placeholder is missing. To add a language, register it in `LANGS` in `src/i18n/index.js`.

## Architecture

```
  Desktop shell (macOS: Swift + WKWebView / Windows: WinForms + WebView2)
                  │ starts and hosts
 Settings page  Terminal  WeChat ClawBot (iLink)  OpenClaw (/v1)
      └───────────┴──────────┬─────────────────┘
                          app.js
          ┌──────────────────┼────────────────────────┐
     importer/            engine.js                 store.js
  parse  → style      prompt · real-snippet search    one SQLite per persona
  corpus → distill    habit-based fixes · pacing      (history/corpus/memories)
                      memory · reaching out · fixes
```

- `src/importer/parse.js`: recognizes the various export formats
- `src/importer/style.js`: measures speaking habits and reply speed; match score for original-words comparison
- `src/importer/corpus.js`: real conversation snippets and retrieval
- `src/importer/distill.js`: the model reads the chat history part by part and builds their mind
- `src/brain.js`: the structure of the mind, rendering it into the prompt, the editing format for the page
- `src/memory.js`: memory (forgetting curve, emotion, mood congruence, priming, association network, sleep consolidation, spontaneous recall)
- `src/backup.js`: daily automatic backups, exporting / importing a whole persona
- `src/i18n/`: display languages and translations
- `desktop/`: macOS / Windows desktop shells and build scripts
- `src/humanize.js`: fixes the output to match their habits and paces the sending
- `src/stickers.js`: stickers: recognising images, how often they send them, whether to send one each turn, letting the model pick by meaning
- `src/channels/wechat/`: WeChat iLink protocol client (QR login, sending and receiving, typing indicator)

## Development

```bash
npm test          # same as node --test "test/*.test.js"
```

Tests run with the Simplified Chinese interface by default (assertions are written in Chinese); the multi-language tests are in `test/i18n.test.js`.
