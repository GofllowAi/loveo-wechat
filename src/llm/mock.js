// 离线演示用的假模型：不联网、不要 key，用规则模拟"聊天 / 整理记忆 / 提炼人格 / 主动开口"。
// 目的是让人零成本跑通整条链路（也给单元测试用），效果当然比不上真模型。
// 复刻角色时，它会直接拿检索到的"TA 真实说过的话"来回，所以演示里的语气也是 TA 本人的。

// 引擎会在最后一条消息后面附"系统提示"（提醒先写心里话、回复不像本人时要求重写），那不是对方说的话，读的时候去掉
function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") return String(messages[i].content).replace(/\n*（系统提示，不是对方发的消息[^\n]*/g, "").replace(/^（这一句是系统补的[^\n]*\n?/, "");
  return "";
}

function section(text, title) {
  const m = new RegExp(`【${title}[^】]*】[^\\n]*\\n([\\s\\S]*?)(?=\\n\\n|\\n【|$)`).exec(text);
  return m ? m[1].trim().split("\n").map((l) => l.replace(/^[-·]\s*/, "").trim()).filter(Boolean) : [];
}

function hash(s) {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.codePointAt(0), 16777619);
  return h >>> 0;
}

const SMALL_TALK = ["哈哈哈哈", "然后呢然后呢", "真的假的", "我刚还在想你会不会来找我", "嗯嗯 我在听"];

function realReply(sys) {
  // 纠正过的说法优先照着回；没有就取"类似情境下你真实说过的话"里的第一段，把其中 TA 的话原样拿来
  const block = /【这种话你就是这么回的[^\n]*\n([\s\S]*?)(?=\n\n【|$)/.exec(sys)?.[1] ?? /【类似情境下你真实说过的话】[^\n]*\n([\s\S]*?)(?=\n\n【|$)/.exec(sys)?.[1];
  if (!block) return null;
  const piece = block.split("\n——\n")[0]; // 最相似的那段
  // 只取最后一句"对方"之后 TA 的回复（前面的是上下文）
  const all = piece.split("\n");
  const lastOther = all.findLastIndex((l) => !l.startsWith("你："));
  const lines = all.slice(lastOther + 1).map((l) => l.slice(2));
  return lines.length ? lines.slice(-3).join("\n") : null;
}

/** 和真模型一样：系统提示里说这次可以发表情包时，按意思挑一张，照它说的先后写上标记；没给就不写。 */
function withSticker(system, said, reply) {
  const offer = /^【这次可以发表情包】([\s\S]*?)(?=\n\n|$)/.exec(system.map((s) => s.text).join("\n").split(/(?=【这次可以发表情包】)/).at(-1))?.[1]; // 固定的规矩里也提到这个标题，要看的是最后那处
  const names = [...(offer ?? "").matchAll(/^(\d+)\. (.+)$/gm)];
  if (!names.length) return reply;
  const near = new Set([...`${said}${reply}`]);
  const score = (name) => [...new Set(name)].filter((c) => near.has(c)).length;
  const best = names.reduce((a, b) => (score(b[2]) > score(a[2]) ? b : a));
  const pick = score(best[2]) ? best : names[hash(said) % names.length];
  const mark = `[表情包:${pick[1]}]`;
  if (/可以只发表情包/.test(offer) && !/[?？吗呢]$/.test(said.trim())) return mark;
  return /先发表情包/.test(offer) ? `${mark}\n${reply}` : `${reply}\n${mark}`;
}

function chatReply(system, messages) {
  const sys = system.map((s) => s.text).join("\n");
  const text = lastUserText(messages).split("\n").pop() ?? "";
  const memories = section(sys, "和这次聊天相关的记忆");
  const profile = section(sys, "关于对方");

  if (/你.{0,4}(是不是|是)(真人|ai|机器人|人工智能)/i.test(text)) return "被你问住了\n我确实是个 AI 啦\n不过陪你聊天这件事是认真的";
  // 和真模型一样：系统提示点明了【对方在问以前的事】，就只拿记忆和档案里有的回，没有就说没听过、不编
  if (/【对方在问以前的事】/.test(sys) || /(还?记得|记不记得|我(叫|是)什么|我喜欢什么)/.test(text)) {
    const known = [...memories, ...profile].map((l) => l.replace(/^（[^）]*）\s*/, ""));
    const asked = new Set([...text].filter((c) => /[一-鿿]/.test(c) && !"你我的还记得吗了是什么不".includes(c)));
    let best = known[0];
    let bestScore = 0;
    for (const line of known) {
      const score = [...new Set(line)].filter((c) => asked.has(c)).length;
      if (score > bestScore) {
        bestScore = score;
        best = line;
      }
    }
    return best ? `当然记得呀\n${best.replace(/^对方/, "你")}` : "诶 这个你好像还没跟我说过\n现在告诉我嘛";
  }
  const real = realReply(sys);
  if (real) return real;
  const name = /我叫([^\s，。,!！?？]{1,8})/.exec(text);
  if (name) return `${name[1]}～\n记住啦`;
  if (/晚安/.test(text)) return "晚安呀\n做个好梦";
  if (/(累|烦|难过|不开心|崩溃|委屈)/.test(text)) return "抱抱\n怎么啦，跟我说说";
  if (/(面试|考试|答辩|体检)/.test(text)) return "哇 那你要加油\n结束了记得跟我说";
  if (/[?？吗呢]$/.test(text.trim())) return "嗯…让我想想\n我觉得可以诶";
  return SMALL_TALK[hash(text) % SMALL_TALK.length];
}

function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function reflect(messages) {
  const prompt = lastUserText(messages);
  const today = /当前时间：(\d{4}-\d{2}-\d{2})/.exec(prompt)?.[1] ?? new Date().toISOString().slice(0, 10);
  const log = prompt.split("【聊天记录】")[1] ?? "";
  const lines = [...log.matchAll(/对方：(.+)/g)].map((m) => m[1].trim());
  const out = { profile: [], memories: [], followups: [], closed_followups: [], mood: { label: "开心", valence: 0.4, energy: 0.6, reason: "聊得挺投机" }, intimacy_delta: 1 };
  for (const line of lines) {
    let m;
    if ((m = /我叫([^\s，。,!！?？]{1,8})/.exec(line))) out.profile.push({ key: "称呼", value: m[1] });
    if ((m = /我(?:的)?生日是?(\d{1,2})月(\d{1,2})/.exec(line))) out.profile.push({ key: "生日", value: `${m[1]}月${m[2]}日` });
    if ((m = /我(?:最|特别|超)?(喜欢|爱吃|讨厌|害怕)([^，。,!！?？]{1,20})/.exec(line))) {
      out.memories.push({ content: `对方${m[1]}${m[2]}`, kind: "preference", importance: 6, date: null });
    }
    if ((m = /我(养了|有)(一只|一条|个)?([^，。,!！?？]{1,16})/.exec(line))) {
      out.memories.push({ content: `对方${m[1]}${m[2] ?? ""}${m[3]}`, kind: "fact", importance: 6, date: null });
    }
    if ((m = /(今晚|明天|后天)[^，。,!！?？]{0,12}(面试|考试|答辩|体检|出差|比赛|汇报)/.exec(line))) {
      const offset = { 今晚: 0, 明天: 1, 后天: 2 }[m[1]];
      const day = addDays(today, offset);
      out.memories.push({ content: `对方${day}有${m[2]}`, kind: "plan", importance: 7, date: day });
      out.followups.push({ topic: `${m[2]}的结果`, due: `${day}T${offset === 0 ? "22:30" : "19:00"}`, hint: `问问${m[2]}怎么样` });
    }
  }
  return JSON.stringify(out);
}

function distillMap(messages) {
  const prompt = lastUserText(messages);
  const ta = /还原「([^」]+)」这个人/.exec(prompt)?.[1] ?? "TA";
  const me = /下面是「([^」]+)」和/.exec(prompt)?.[1] ?? "对方";
  const log = prompt.split("【聊天记录】")[1]?.split("只输出 JSON")[0] ?? "";
  // 同一个人连发的几条合在一行、用「／」隔开，这里拆回一条一条
  const lineOf = (name) => [...log.matchAll(new RegExp(`(?:\\[(\\d{2}:\\d{2})\\] )?${name}：(.+)`, "g"))].flatMap((m) => m[2].split("／")).map((l) => l.trim()).filter(Boolean);
  const day = [...log.matchAll(/—— (\d{4}-\d{2}-\d{2})/g)].map((m) => m[1]).at(-1) ?? null;
  const taLines = lineOf(ta);
  const meLines = lineOf(me);
  const out = {
    ta_basics: [], ta_traits: [], ta_values: [], ta_opinions: [], ta_likes: [], ta_dislikes: [], ta_habits: [], ta_people: [], ta_life: [], ta_emotions: [], ta_style: [],
    ta_catchphrases: [], ta_concerns: [], ta_mood: "", ta_view_of_user: "", ta_calls_user: [], user_calls_ta: [], user_facts: [], events: [], topics: [], inside_jokes: [], sensitive: [], relationship: "",
  };
  const avg = taLines.reduce((n, l) => n + l.length, 0) / (taLines.length || 1);
  if (avg < 12) out.ta_style.push("说话很短，喜欢把一句话拆成好几条连着发");
  if (taLines.some((l) => /笑死|哈哈哈/.test(l))) out.ta_style.push("爱笑，常说「笑死」「哈哈哈哈」");
  if (taLines.some((l) => /心疼|抱抱|记得|别又/.test(l))) {
    out.ta_traits.push("嘴硬心软｜嘴上数落对方，转头就叮嘱他吃饭");
    out.ta_emotions.push("关心人时：一边数落一边叮嘱，「别又…」「记得…」");
  }
  if (taLines.some((l) => /不想说话|算了不说了/.test(l))) out.ta_emotions.push("难过时：话变少，「不想说话」「算了不说了」，要人哄");
  if (taLines.some((l) => /吃醋|不许笑|截图了/.test(l))) out.ta_traits.push("爱逗人也爱较真｜「你说的哦」「截图了」");
  for (const l of taLines) {
    let m;
    if ((m = /^(\p{Script=Han})\1(?!\p{Script=Han}{3})/u.exec(l)) && !/[哈嘿嘻呜嗯啊哦]/.test(m[1])) out.ta_calls_user.push(m[0]);
    if (/(夜班|白班|科室|病人)/.test(l)) {
      out.ta_basics.push("职业：护士，要轮夜班");
      out.ta_habits.push("上夜班的前一天睡不着，下夜班补觉到下午");
    }
    if (/可乐/.test(l)) out.ta_people.push("可乐｜养的猫｜爱咬耳机线，会自己开柜门偷吃猫粮");
    if (/我妈/.test(l)) out.ta_people.push("妈妈｜家人｜总催相亲，担心对方工作太忙");
    if (/我爸/.test(l)) out.ta_people.push("爸爸｜家人｜话少，爱喝绍兴黄酒");
    if (/香菜/.test(l)) out.ta_dislikes.push("香菜");
    if (/火锅/.test(l)) out.ta_likes.push("火锅（牛油锅底）");
    if (/奶茶|少冰三分糖/.test(l)) out.ta_likes.push("奶茶，少冰三分糖");
    if (/生煎|小馄饨/.test(l)) out.ta_likes.push("楼下的生煎和小馄饨");
    if (/家属冲我发火/.test(l)) out.ta_life.push({ content: "我被病人家属冲着发火，明明不是我的问题", date: day });
    if (/来了三个急诊/.test(l)) out.ta_life.push({ content: "我夜班来了三个急诊，腿都跑断了", date: day });
    if (/蝴蝶酥/.test(l)) out.ta_concerns.push("等对方出差回来带国际饭店的蝴蝶酥");
    if (/相亲/.test(l)) out.sensitive.push("家里催相亲、爸妈对对方的看法");
  }
  for (const l of meLines) {
    if (/(加班|程序员|上线)/.test(l)) out.user_facts.push("对方是程序员，工作忙，经常加班");
    if (/出差/.test(l)) out.events.push({ content: `对方说过要出差：「${l.slice(0, 24)}」`, date: day });
    if (/黄焖鸡/.test(l)) out.inside_jokes.push("黄焖鸡成精");
  }
  if (out.ta_calls_user.length) out.ta_view_of_user = "很在乎对方，心疼他加班，嘴上爱损他";
  out.relationship = "关系亲密，互相关心，经常开玩笑";
  // 口头禅：只挑 TA 真说过的
  for (const p of ["笑死", "哈哈哈哈", "好滴", "嗯嗯", "啊这", "绝了", "救命", "心疼"]) if (taLines.some((l) => l.includes(p))) out.ta_catchphrases.push(p);
  const all = [...taLines, ...meLines].join("\n");
  for (const [re, t] of [[/加班|上线|老板/, "工作"], [/吃|饭|奶茶|火锅|外卖/, "吃什么"], [/夜班|科室|病人/, "上夜班"], [/出差/, "出差"], [/猫|可乐/, "猫"], [/我妈|我爸|相亲/, "家里"]]) if (re.test(all)) out.topics.push(t);
  if (taLines.some((l) => /相亲/.test(l))) out.ta_opinions.push("对相亲：不想去，觉得没意思");
  out.ta_mood = taLines.some((l) => /累|烦|难过|委屈/.test(l)) ? "有点累，但和对方聊天挺开心" : "挺开心的";
  return JSON.stringify(out);
}

function distillPeriod(messages) {
  const prompt = lastUserText(messages);
  const moods = [...prompt.matchAll(/的状态：(.+)/g)].map((m) => m[1].trim());
  const events = [...prompt.matchAll(/两人之间的事：(.+)/g)].flatMap((m) => m[1].split("；")).slice(0, 2);
  return JSON.stringify({
    summary: moods.length ? `这段时间${moods.at(-1)}。` : "这段时间过得平平常常。",
    relationship: "关系亲密，几乎每天都聊",
    mood: moods.at(-1)?.slice(0, 6) ?? "平静",
    highlights: events,
  });
}

function distillMemory(messages) {
  const prompt = lastUserText(messages);
  const items = [...prompt.matchAll(/^(\d+)\. (.+?)（(\d+) 次/gm)].map((m) => ({ n: Number(m[1]), text: m[2] }));
  return JSON.stringify({
    memories: items.map((x) => ({
      content: x.text,
      from: [x.n],
      importance: /生日|分手|在一起|搬家|过敏|出差|工作/.test(x.text) ? 7 : 5,
      valence: /开心|喜欢|好吃/.test(x.text) ? 0.5 : /难过|生气|发火|委屈/.test(x.text) ? -0.5 : 0,
      arousal: /发火|急诊|哭/.test(x.text) ? 0.6 : 0.2,
      date: null,
    })),
  });
}

function distillReduce(messages) {
  const prompt = lastUserText(messages);
  const clean = (l) => l.replace(/（\d+）$/, "").trim();
  const block = (title) => section(prompt, title).map(clean);
  const kv = (l) => { const m = /^([^：:]{1,20})[：:](.+)$/.exec(l); return m ? { k: m[1], v: m[2] } : { k: "", v: l }; };
  const bar = (l, n) => { const p = l.split(/[｜|]/); return Array.from({ length: n }, (_, i) => (i === n - 1 ? p.slice(i).join("，") : p[i] ?? "")); };
  const rel = block("用户说明的关系")[0] ?? /【用户说明的关系】(.+)/.exec(prompt)?.[1] ?? "";
  return JSON.stringify({
    basics: block("基本情况").map(kv),
    personality: block("性格（特点｜依据）").map((l) => { const [trait, evidence] = bar(l, 2); return { trait, evidence }; }),
    values: block("在乎的"),
    likes: block("喜欢"),
    dislikes: block("讨厌"),
    habits: block("习惯"),
    people: block("身边的人（名字｜关系｜备注）").map((l) => { const [name, relation, note] = bar(l, 3); return { name, relation, note }; }),
    life: [...prompt.matchAll(/【[^】]*自己的经历】\n([\s\S]*?)(?=\n\n)/g)].flatMap((m) => m[1].split("\n")).map((l) => l.replace(/^- /, "")).map((l) => { const m = /^(\d{4}-\d{2}-\d{2}) (.+)$/.exec(l); return m ? { when: m[1], event: m[2] } : { when: "", event: l }; }),
    emotions: block("情绪模式").map(kv),
    speech: [...block("说话方式"), ...block("统计出的说话习惯")].slice(0, 10),
    relationship: {
      label: rel,
      view: section(prompt, "[^】]*怎么看").map(clean)[0] ?? "",
      taCallsUser: section(prompt, "[^】]*的称呼").map(clean)[0] ?? "",
      userCallsTa: "",
      dynamics: block("两人的相处")[0] ?? "",
      moments: block("两人之间的事").map((l) => ({ when: "", event: l })),
      jokes: block("梗"),
      sensitive: block("雷区"),
    },
    concerns: block("最近在操心的事"),
    opinions: block("看法和态度"),
    catchphrases: block("口头禅"),
    topics: block("常聊的话题"),
    chapters: section(prompt, "时间线").map((l) => { const m = /^(.+?)：(.+?)(?:｜|$)/.exec(l); return m ? { when: m[1], event: m[2] } : { when: "", event: l }; }),
    never: [],
  });
}

function proactive(messages) {
  const out = proactiveText(messages);
  // 和真模型一样：最近自己已经说过的，不再原样说一遍
  const said = new Set(messages.filter((m) => m.role === "assistant").slice(-8).flatMap((m) => String(m.content).split("\n")));
  return out.split("\n").every((l) => said.has(l)) ? "在干嘛呢" : out;
}

function proactiveText(messages) {
  const directive = lastUserText(messages);
  const opener = /是这样开口的：\n([\s\S]*?)\n(?:——|像你平时)/.exec(directive)?.[1];
  const topic = /惦记的事：(.+?)(?:（|$)/m.exec(directive)?.[1]?.trim();
  if (topic) return `对了\n${topic}怎么样啦`;
  const life = /想分享的事：(.+)/.exec(directive)?.[1]?.trim();
  if (life) return `跟你说个事\n${life}`;
  if (opener) return opener.split("\n").map((l) => l.replace(/^你：/, "")).join("\n");
  if (/早安|刚睡醒/.test(directive)) return "早呀\n今天也要好好吃早饭";
  if (/晚安|准备睡/.test(directive)) return "我准备睡啦\n你也别熬太晚";
  return "在干嘛呢";
}

/** 假模型的心里话：按对方说的话挑一句。 */
function thoughtFor(said) {
  return /(累|加班|烦|难过|委屈)/.test(said) ? "（心里：又这么累，有点心疼。心情：心疼）" : /(结婚|相亲|我妈)/.test(said) ? "（心里：又说到这个了，有点不好意思。心情：害羞）" : "（心里：看到消息挺开心的。心情：开心）";
}

export function createMockLlm() {
  return {
    provider: "mock",
    model: "mock",
    async chat({ system = [], messages = [], purpose = "chat" }) {
      // 演示时想看整合进度和剩余时间，可以设 NIANNIAN_MOCK_DELAY_MS，让每次"调用模型"慢一点
      const delay = Number(process.env.NIANNIAN_MOCK_DELAY_MS) || 0;
      if (delay && purpose.startsWith("distill")) await new Promise((r) => setTimeout(r, delay * (0.6 + Math.random() * 0.8)));
      let text;
      if (purpose === "reflect") text = reflect(messages);
      else if (purpose === "proactive") text = withSticker(system, "", proactive(messages));
      else if (purpose === "distill-map") text = distillMap(messages);
      else if (purpose === "consolidate") {
        const lines = [...lastUserText(messages).matchAll(/^- (.+)$/gm)].map((m) => m[1]);
        const count = new Map();
        for (const l of lines) for (const g of new Set(l.match(/[\u4e00-\u9fff]{2}/gu) ?? [])) count.set(g, (count.get(g) ?? 0) + 1);
        const top = [...count.entries()].filter(([g]) => !/对方|我们|一个|经常/.test(g)).sort((a, b) => b[1] - a[1])[0];
        text = top && top[1] >= 2 ? `「${top[0]}」是我们之间反复出现的事，我一直记着` : "[SKIP]";
      }
      else if (purpose === "distill-reduce") text = distillReduce(messages);
      else if (purpose === "distill-period") text = distillPeriod(messages);
      else if (purpose === "distill-memory") text = distillMemory(messages);
      // 和真模型一样：请求最后点名了"都用英文写"时，日记和生活小事用英文
      else if (purpose === "life" && /都用英文写/.test(messages.at(-1)?.content ?? "")) text = JSON.stringify(["slept in until nine", "grabbed noodles for lunch", "got sleepy in the afternoon"]);
      else if (purpose === "diary" && /都用英文写/.test(messages.at(-1)?.content ?? "")) text = "Talked with him for a bit today. Felt nice.";
      else if (purpose === "life") {
        const card = lastUserText(messages);
        text = JSON.stringify(/护士|医院|夜班/.test(card) ? ["下夜班回来补觉到中午", "科室同事带了自己做的蛋糕", "楼下奶茶店出了新品，排了好久"] : /插画|画稿/.test(card) ? ["早上赖床到九点才起", "楼下的猫又来蹭饭了", "下午画稿卡住了，出门买了杯奶茶"] : ["早上赖床了一会儿", "中午吃了碗面", "下午有点犯困"]);
      }
      else if (purpose === "diary") text = "今天和他聊了几句，挺开心的。";
      else if (purpose === "thought") {
        // 补心里话：只回那一行。最后一条是补问的提醒，前面是 TA 刚发的话，再前面是对方说的
        const said = lastUserText(messages.slice(0, -2)).split("\n").pop() ?? "";
        text = /不是中文|一个中文字也别写/.test(messages.at(-1)?.content ?? "") ? "（心里：nice to hear from him。心情：happy）" : thoughtFor(said);
      } else {
        const said = lastUserText(messages).split("\n").pop() ?? "";
        // 和真模型一样：系统提示里要求先想再说（【输出格式】）时，第一行写心里话
        const wantsThought = system.some((s) => /【输出格式】|【先想，再说】/.test(s.text));
        const thought = wantsThought ? thoughtFor(said) : "";
        const reply = withSticker(system, said, chatReply(system, messages));
        text = thought ? `${thought}\n${reply}` : reply;
      }
      return { text, model: "mock", usage: { input: 0, output: 0 } };
    },
  };
}
