'use strict';

/**
 * The time a turn starts at, in the user's time zone (agent-inject-contract «현재 시각»).
 * Clock = server; the zone name comes from the client (`forwardedProps.timezone`), so it is checked
 * before it may enter the system prompt. Python parity: turn_time.py.
 */

const DEFAULT_TIMEZONE = 'Asia/Seoul';
const ZONE = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/;

function validZone(zone) {
  if (typeof zone !== 'string' || zone.length > 64 || !ZONE.test(zone)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch (_) {
    return false;
  }
}

/** @returns {{ now: string, timezone: string }} now = ISO 8601 UTC, timezone = IANA name */
function turnTime(task, now, env) {
  const props = task && task.forwardedProps;
  const zones = [props && props.timezone, (env || process.env).AURA_DEFAULT_TIMEZONE, DEFAULT_TIMEZONE];
  return { now: (now || new Date()).toISOString(), timezone: zones.find(validZone) };
}

/** `2026-12-24 (Thursday) 15:42, Asia/Seoul (UTC+09:00)` */
function formatTurnTime(now, timezone) {
  const p = {};
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'longOffset',
  });
  for (const { type, value } of fmt.formatToParts(new Date(now))) p[type] = value;
  const offset = p.timeZoneName.replace('GMT', '') || '+00:00';
  return `${p.year}-${p.month}-${p.day} (${p.weekday}) ${p.hour}:${p.minute}, ${timezone} (UTC${offset})`;
}

const DAYS = [['어제', -1], ['오늘', 0], ['내일', 1], ['모레', 2], ['글피', 3]];
// Farthest first: in calendar order the model gave the week after next for "다음 주" (measured, same doc).
const WEEKS = [['다다음 주', 2], ['다음 주', 1], ['이번 주', 0], ['지난주', -1]];
const WEEKDAYS = '월화수목금토일';

/**
 * One `다음 주 화요일: 2026-12-29` per line, weeks from Monday. Models miscount weekdays, so they look
 * the date up instead; wording, order and one-per-line were measured (agent-inject-contract «현재 시각»).
 */
function dateTable(now, timezone) {
  const today = Date.parse(formatTurnTime(now, timezone).slice(0, 10)); // the local date, as UTC midnight
  const day = (n) => new Date(today + n * 86400000).toISOString().slice(0, 10);
  const monday = -((new Date(today).getUTCDay() + 6) % 7);
  return [
    ...DAYS.map(([name, n]) => `${name}: ${day(n)}`),
    ...WEEKS.flatMap(([name, w]) => [...WEEKDAYS].map((d, i) => `${name} ${d}요일: ${day(monday + 7 * w + i)}`)),
  ].join('\n');
}

module.exports = { turnTime, formatTurnTime, dateTable, DEFAULT_TIMEZONE };
