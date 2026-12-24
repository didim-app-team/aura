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

module.exports = { turnTime, formatTurnTime, DEFAULT_TIMEZONE };
