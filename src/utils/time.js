const env = require('../config/env');
const { WEEK_DAYS, SHIFT_TYPE } = require('../config/constants');

/**
 * All attendance maths happens in company-local wall-clock time
 * (Asia/Riyadh = UTC+3 by default, no DST), while everything is stored in UTC.
 *
 * The trick used everywhere below: shifting a UTC instant by the offset gives a
 * Date whose *UTC* fields read as the local wall clock, which is easy to slice.
 */
const OFFSET = env.tzOffsetMinutes; // minutes east of UTC
const MIN = 60 * 1000;
const DAY_MIN = 24 * 60;

/* ---------------- basic conversions ---------------- */

/** '7:00' | '07:00' -> 420 */
function hhmmToMinutes(hhmm) {
  if (!hhmm || typeof hhmm !== 'string') return null;
  const [h, m] = hhmm.split(':').map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  return h * 60 + m;
}

/** 420 -> '07:00' (wraps past midnight) */
function minutesToHHmm(min) {
  if (min === null || min === undefined) return null;
  const v = ((min % DAY_MIN) + DAY_MIN) % DAY_MIN;
  return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
}

/** A UTC instant -> a Date whose UTC fields read as local wall clock. */
const toLocal = (date) => new Date(new Date(date).getTime() + OFFSET * MIN);

/** Local calendar day of an instant, as 'YYYY-MM-DD'. */
function dayKey(date = new Date()) {
  return toLocal(date).toISOString().slice(0, 10);
}

/** Minutes since local midnight for an instant. */
function minutesOfDay(date) {
  const l = toLocal(date);
  return l.getUTCHours() * 60 + l.getUTCMinutes();
}

/** 'YYYY-MM-DD' + minutes-since-midnight -> the real UTC instant. */
function instantFrom(key, minutes = 0) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 0, 0, 0) + minutes * MIN - OFFSET * MIN);
}

/** 'YYYY-MM-DD' -> UTC midnight Date used as the stored `date` of a day record. */
function dayDate(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 0, 0, 0));
}

/** Shifts a day key by n days. */
function addDays(key, n) {
  const d = dayDate(key);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Inclusive list of day keys between two keys. */
function dayRange(fromKey, toKey) {
  const out = [];
  let cur = fromKey;
  let guard = 0;
  while (cur <= toKey && guard < 1000) {
    out.push(cur);
    cur = addDays(cur, 1);
    guard += 1;
  }
  return out;
}

/** Whole days between two keys, inclusive of both ends. */
function daysBetween(fromKey, toKey) {
  return Math.round((dayDate(toKey) - dayDate(fromKey)) / (DAY_MIN * MIN)) + 1;
}

/**
 * Resolves "when did this happen" out of whatever the client sent, into the
 * pair the models store: a day key, and the instant inside it.
 *
 *   { at: '2026-12-09T07:30:00+03:00' }   -> key from the instant, in local time
 *   { day: '2026-12-09', hhmm: '07:30' }  -> that morning
 *   { day: '2026-12-09' }                 -> the day, with NO instant
 *   { }                                   -> now
 *
 * A day with no time comes back with `at: null` rather than midnight. The
 * engineer who says "it arrived on the fifth" has not said 00:00, and a
 * timestamp that precise would be invented — a null says plainly that only
 * the day is known, and the day is what the billing uses anyway.
 */
function stampFrom({ at, day, hhmm } = {}) {
  if (at) {
    const parsed = at instanceof Date ? at : new Date(at);
    if (!Number.isNaN(parsed.getTime())) return { key: dayKey(parsed), at: parsed };
  }
  const minutes = hhmmToMinutes(hhmm);
  if (day) {
    return { key: day, at: minutes === null ? null : instantFrom(day, minutes) };
  }
  if (minutes !== null) {
    const today = dayKey();
    return { key: today, at: instantFrom(today, minutes) };
  }
  const now = new Date();
  return { key: dayKey(now), at: now };
}

/** Days from today until a key (negative = already passed). */
function daysUntil(key, fromKey = dayKey()) {
  return Math.round((dayDate(key) - dayDate(fromKey)) / (DAY_MIN * MIN));
}

/**
 * Index into WEEK_DAYS / shift.days for a day key.
 * JS getUTCDay(): 0=Sunday .. 6=Saturday. Our week starts on Saturday.
 */
function weekDayIndex(key) {
  const js = dayDate(key).getUTCDay(); // 0=Sun .. 6=Sat
  return (js + 1) % 7;                 // 0=Sat, 1=Sun, ... 6=Fri
}

const weekDayName = (key) => WEEK_DAYS[weekDayIndex(key)];

/* ---------------- shift resolution ---------------- */

/**
 * The shift definition for one calendar day.
 *
 * @returns null on a rest day, otherwise
 *   { start:'07:00', end:'15:00', startMin, endMin, crossesMidnight,
 *     startAt:Date, endAt:Date, windowOpensAt:Date, windowClosesAt:Date, durationMinutes }
 */
function shiftForDay(shift, key) {
  if (!shift || !Array.isArray(shift.days)) return null;
  const def = shift.days[weekDayIndex(key)];
  if (!def || !def.start || !def.end) return null;

  const startMin = hhmmToMinutes(def.start);
  let endMin = hhmmToMinutes(def.end);
  if (startMin === null || endMin === null) return null;

  const crossesMidnight = endMin <= startMin;
  if (crossesMidnight) endMin += DAY_MIN;

  const windowHours = Number(shift.punchWindowHours ?? 3);
  const startAt = instantFrom(key, startMin);
  const endAt = instantFrom(key, endMin);

  return {
    start: def.start,
    end: def.end,
    startMin,
    endMin,
    crossesMidnight,
    durationMinutes: endMin - startMin,
    startAt,
    endAt,
    // a punch is accepted from `windowHours` before the shift starts
    // until `windowHours` after it ends
    windowOpensAt: new Date(startAt.getTime() - windowHours * 60 * MIN),
    windowClosesAt: new Date(endAt.getTime() + windowHours * 60 * MIN),
    graceMinutes: Number(shift.graceMinutes ?? 0),
    isNight: shift.type === SHIFT_TYPE.NIGHT,
  };
}

/**
 * Which calendar day a punch belongs to.
 * A night shift that starts at 20:00 and ends at 08:00 keeps both punches on the
 * day it started, so the early-morning checkout is not filed as a new day.
 */
function resolveWorkDay(shift, at = new Date()) {
  const todayKey = dayKey(at);
  const today = shiftForDay(shift, todayKey);
  if (today && at >= today.windowOpensAt && at <= today.windowClosesAt) return todayKey;

  const yesterdayKey = addDays(todayKey, -1);
  const yesterday = shiftForDay(shift, yesterdayKey);
  if (yesterday && yesterday.crossesMidnight && at <= yesterday.windowClosesAt) return yesterdayKey;

  return todayKey;
}

/* ---------------- attendance maths ---------------- */

/** Minutes late, after the grace window is applied. */
function lateMinutes(day, checkInAt) {
  if (!day || !checkInAt) return 0;
  const diff = Math.round((new Date(checkInAt) - day.startAt) / MIN);
  return Math.max(0, diff - day.graceMinutes);
}

/** Minutes the employee left early. */
function earlyMinutes(day, checkOutAt) {
  if (!day || !checkOutAt) return 0;
  return Math.max(0, Math.round((day.endAt - new Date(checkOutAt)) / MIN));
}

/** Minutes actually worked between the two punches. */
function workedMinutes(checkInAt, checkOutAt) {
  if (!checkInAt || !checkOutAt) return 0;
  return Math.max(0, Math.round((new Date(checkOutAt) - new Date(checkInAt)) / MIN));
}

/** '7h 35m' for display. */
function formatDuration(minutes) {
  if (!minutes) return '0h 0m';
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

module.exports = {
  hhmmToMinutes,
  minutesToHHmm,
  dayKey,
  minutesOfDay,
  instantFrom,
  dayDate,
  addDays,
  dayRange,
  stampFrom,
  daysBetween,
  daysUntil,
  weekDayIndex,
  weekDayName,
  shiftForDay,
  resolveWorkDay,
  lateMinutes,
  earlyMinutes,
  workedMinutes,
  formatDuration,
};
