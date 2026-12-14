// "内心状态"：心情、亲密度、作息节奏。它们让同一句话在不同时间、不同关系阶段得到不同的回应。
import { valenceOf } from "./brain.js";
import { clamp } from "./util/text.js";
import { HOUR, inRange, inSpan, localParts, minutesBetween, parseHM } from "./util/time.js";

const MOOD_BASELINE = 0.1;
const MOOD_HALF_LIFE = 6 * HOUR;

export function defaultState(now, persona) {
  return {
    mood: { label: "平静", valence: MOOD_BASELINE, energy: 0.5, reason: "", updatedAt: now },
    intimacy: clamp(Number(persona?.intimacy) || 15, 0, 100),
    intimacyDay: { day: "", gained: 0 },
    firstMetAt: null,
    lastUserAt: null,
    lastBotAt: null,
    lastProactiveAt: null,
    channel: null,
    reflectedUpTo: 0,
    proactive: { day: "", count: 0, morning: false, night: false, unanswered: 0, windowNudgedFor: null },
  };
}

/** 状态读写：每个聊天对象一份，存在 SQLite 里。 */
export class StateManager {
  constructor({ store, persona, now = Date.now }) {
    this.store = store;
    this.persona = persona;
    this.now = now;
  }

  get(peer) {
    const saved = this.store.getState(peer);
    const base = defaultState(this.now(), this.persona);
    if (!saved) return base;
    return { ...base, ...saved, mood: { ...base.mood, ...saved.mood }, proactive: { ...base.proactive, ...saved.proactive }, intimacyDay: { ...base.intimacyDay, ...saved.intimacyDay } };
  }

  update(peer, fn) {
    const state = this.get(peer);
    fn(state);
    this.store.setState(peer, state);
    return state;
  }

  peers() {
    return this.store.peers();
  }
}

/** 心情会随时间慢慢回到基线：昨天的不开心不会原封不动带到今天。 */
export function moodNow(state, now) {
  const mood = state.mood;
  const decay = 0.5 ** (Math.max(0, now - (mood.updatedAt ?? now)) / MOOD_HALF_LIFE);
  const valence = MOOD_BASELINE + (mood.valence - MOOD_BASELINE) * decay;
  const faded = Math.abs(valence - MOOD_BASELINE) < 0.12;
  return {
    label: faded ? "平静" : mood.label,
    valence,
    energy: 0.5 + (mood.energy - 0.5) * decay,
    reason: faded ? "" : mood.reason,
  };
}

/** 回复时模型自己报告的心情（只有一个词）。 */
export function setMoodLabel(state, label, now, reason = "") {
  if (!label) return;
  setMood(state, { label, valence: valenceOf(label), energy: state.mood?.energy ?? 0.5, reason }, now);
}

export function setMood(state, mood, now) {
  if (!mood || typeof mood !== "object") return;
  state.mood = {
    label: String(mood.label || "平静").slice(0, 8),
    valence: clamp(Number(mood.valence) || 0, -1, 1),
    energy: clamp(Number.isFinite(Number(mood.energy)) ? Number(mood.energy) : 0.5, 0, 1),
    reason: String(mood.reason || "").slice(0, 60),
    updatedAt: now,
  };
}

const STAGES = [
  { max: 20, name: "初识", tone: "礼貌里带着好奇，不会太黏人，在慢慢了解对方" },
  { max: 45, name: "熟悉", tone: "聊天很放松，会开玩笑、互相吐槽" },
  { max: 70, name: "亲近", tone: "很信任对方，会主动分享心事和日常，偶尔撒娇或闹小脾气" },
  { max: 101, name: "亲密", tone: "对方是你最重要的人之一，说话随意又亲昵，会惦记对方的一切" },
];

export function relationshipStage(intimacy) {
  return STAGES.find((s) => intimacy < s.max) ?? STAGES.at(-1);
}

/** 每聊一句亲密度涨一点，但每天有上限——关系是慢慢处出来的，刷不出来。 */
export function bumpIntimacy(state, day, amount = 0.3, dailyCap = 3) {
  if (state.intimacyDay.day !== day) state.intimacyDay = { day, gained: 0 };
  const gain = Math.min(amount, dailyCap - state.intimacyDay.gained);
  if (gain <= 0) return;
  state.intimacyDay.gained += gain;
  state.intimacy = clamp(state.intimacy + gain, 0, 100);
}

/** 她此刻在干嘛。factor 是回复延迟的倍率。 */
export function rhythmAt(persona, ts, tz) {
  const lp = localParts(ts, tz);
  const wake = parseHM(persona.wake, 8 * 60);
  const sleepAt = parseHM(persona.sleep, 23 * 60 + 30);
  const min = lp.minutes;
  if (persona.noSleep) return { state: "free", label: "闲着，手机就在手边", factor: 1 };
  if (inSpan(min, sleepAt, wake)) return { state: "asleep", label: "本来在睡觉（被消息吵醒了，或者还没睡着）", factor: 2.2 };
  if (minutesBetween(wake, min) < 40) return { state: "waking", label: "刚睡醒，还有点迷糊", factor: 1.4 };
  if (minutesBetween(min, sleepAt) < 50) return { state: "winding_down", label: "准备睡了，躺在床上玩手机", factor: 1 };
  const weekend = lp.weekday === 0 || lp.weekday === 6;
  if (!weekend || persona.busyOnWeekend) {
    for (const span of persona.busy ?? []) {
      if (inRange(min, span)) return { state: "busy", label: persona.busyLabel || "在忙（抽空回消息）", factor: 1.8 };
    }
  }
  return { state: "free", label: "闲着，手机就在手边", factor: 1 };
}
