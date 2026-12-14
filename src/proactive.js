// 主动消息的"要不要现在开口"决策。纯函数，方便测试。
// 设计取舍：
//   - 微信 ClawBot 只在你最后一条消息后的 24 小时内接收回复，所以窗口外一律不发；
//   - 宁可少发：每天有上限、两次之间有间隔、连续两次没人理就停，绝不刷屏；
//   - 触发时间带随机性，不会每天同一分钟准点出现。
import { HOUR, MINUTE, inRange, localParts, minutesBetween, parseHM } from "./util/time.js";

/** 跨天时重置"今天发过什么"的标记。 */
export function syncProactiveDay(state, day) {
  if (state.proactive.day !== day) {
    state.proactive = { ...state.proactive, day, count: 0, morning: false, night: false };
  }
}

export function decideProactive({ state, now, tz, persona, cfg, rhythm, followups = [], lifeUnshared = [], reminisce = null, rng = Math.random, tickMinutes = 1 }) {
  if (!cfg.enabled || !state.lastUserAt) return null;
  const sinceUser = now - state.lastUserAt;
  const windowMs = cfg.windowHours * HOUR;
  if (sinceUser >= windowMs - 5 * MINUTE) return null; // 窗口已过（留 5 分钟余量）
  if (rhythm.state === "asleep") return null; // 她在睡觉
  const lp = localParts(now, tz);
  if (cfg.quietHours && inRange(lp.minutes, cfg.quietHours)) return null; // 你的免打扰时段
  const lastAny = Math.max(state.lastUserAt, state.lastBotAt ?? 0);
  if (now - lastAny < cfg.minGapMinutes * MINUTE) return null; // 刚聊过
  const p = state.proactive;
  const countToday = p.day === lp.date ? p.count : 0;
  if (countToday >= cfg.maxPerDay) return null;
  if (p.unanswered >= 2) return null; // 连发两次没回应，就安静等对方
  if (state.lastProactiveAt && now - state.lastProactiveAt < 2 * HOUR) return null;

  const chance = (remainingMinutes) => rng() < Math.min(1, tickMinutes / Math.max(1, remainingMinutes));

  // 1. 惦记的事到点了
  const due = followups.filter((f) => f.due_at <= now).sort((a, b) => a.due_at - b.due_at)[0];
  if (due) return { trigger: "followup", followup: due, reason: `惦记的事：${due.topic}${due.hint ? `（${due.hint}）` : ""}` };

  const morningDone = p.day === lp.date && p.morning;
  const nightDone = p.day === lp.date && p.night;
  const wake = parseHM(persona.wake, 480);
  const sleepAt = parseHM(persona.sleep, 1410);

  // 2. 早安：起床后 10~100 分钟内随机一个时刻
  const sinceWake = minutesBetween(wake, lp.minutes);
  if (!morningDone && sinceWake >= 10 && sinceWake < 100 && sinceUser < 20 * HOUR && chance(100 - sinceWake)) {
    return { trigger: "morning", reason: "刚睡醒不久，想跟对方说声早安，或者问问今天的安排" };
  }

  // 3. 晚安：睡前 70~15 分钟内随机一个时刻
  const untilSleep = minutesBetween(lp.minutes, sleepAt);
  if (!nightDone && untilSleep <= 70 && untilSleep > 15 && sinceUser < 14 * HOUR && chance(untilSleep - 15)) {
    return { trigger: "night", reason: "准备睡了，想跟对方说晚安" };
  }

  // 4. 窗口快关了：最后 3 小时里轻轻问一句（每个窗口只一次）
  const remaining = windowMs - sinceUser;
  if (p.windowNudgedFor !== state.lastUserAt && remaining <= 3 * HOUR && remaining > 15 * MINUTE && chance((remaining - 15 * MINUTE) / MINUTE)) {
    return { trigger: "window", reason: "有一阵没聊了，忽然想起对方，随口问问近况" };
  }

  // 5. 突然想起一件事：纪念日当天，或者一件难忘的往事（像人走神时冒出来的回忆）
  if (reminisce && rhythm.state === "free" && now - lastAny >= 3 * HOUR && chance(reminisce.why === "anniversary" ? 60 : 600)) {
    const when = reminisce.why === "anniversary" ? "今天正好是这件事的纪念日" : "不知道怎么就想起来了";
    return { trigger: "reminisce", memory: reminisce, reason: `突然想起一件事（${when}）：${reminisce.content}` };
  }

  // 6. 分享今天的小事：闲着、且已经安静了 3 小时以上
  if (lifeUnshared.length && rhythm.state === "free" && now - lastAny >= 3 * HOUR && chance(90)) {
    const life = lifeUnshared[0];
    return { trigger: "share", life, reason: `想分享的事：${life.content}` };
  }
  return null;
}

/** 发出主动消息后更新标记。 */
export function markProactive(state, decision, now, day) {
  syncProactiveDay(state, day);
  state.proactive.count += 1;
  state.proactive.unanswered += 1;
  if (decision.trigger === "morning") state.proactive.morning = true;
  if (decision.trigger === "night") state.proactive.night = true;
  if (decision.trigger === "window") state.proactive.windowNudgedFor = state.lastUserAt;
  state.lastProactiveAt = now;
}

/**
 * 主动开口时拿什么去想相关的记忆：起因里有具体内容的（惦记的事、突然想起的事、想分享的事、手动指定的）用它；
 * 早安、晚安、「有一阵没聊了」这种通用起因不用（「联系」「想起对方」这些词会把不相干的记忆勾出来），只按最近的聊天去想。
 */
export function recallTopic(decision) {
  if (!decision) return "";
  if (decision.followup) return [decision.followup.topic, decision.followup.hint].filter(Boolean).join(" ");
  if (decision.memory) return decision.memory.content ?? "";
  if (decision.life) return decision.life.content ?? "";
  return decision.trigger === "manual" ? decision.reason ?? "" : "";
}
