'use strict';

/**
 * LLM tool arguments arrive in many shapes ({ value }, { date, time }, unix seconds,
 * "… KST", alias field names). Fold them into the plain strings Calendar v3 expects.
 *
 * Offsets come from Intl for the configured time zone (DST-correct) instead of a
 * fixed +09:00, so the bundle works outside Asia/Seoul too.
 */

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const HAS_OFFSET = /(Z|[+-]\d{2}:?\d{2})$/;

const ABBREVIATIONS = [
  ['KST', '+09:00'],
  ['JST', '+09:00'],
  ['UTC', 'Z'],
  ['GMT', 'Z'],
];

/**
 * @param {string} timeZone IANA zone
 * @param {Date} at
 * @returns {string} "+09:00" | "-04:00" | "Z"
 */
function offsetFor(timeZone, at) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  const minutes = Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60000);
  if (minutes === 0) return 'Z';
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

function isValidZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Trim and translate zone abbreviations; leave everything else to Google's parser. */
function normalizeString(s) {
  let out = String(s).trim();
  for (const [abbr, off] of ABBREVIATIONS) {
    const re = new RegExp(`\\s*${abbr}$`);
    if (re.test(out)) {
      out = out.replace(re, off);
      break;
    }
  }
  return out;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * @param {unknown} v
 * @returns {string|undefined} "YYYY-MM-DD" | "YYYY-MM-DDTHH:MM:SS[offset]" | ISO
 */
function toDateTimeString(v) {
  if (v == null || v === '') return undefined;
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v * 1000).toISOString();
  if (typeof v === 'string') return normalizeString(v);
  if (typeof v !== 'object') return undefined;
  if ('value' in v) return toDateTimeString(v.value);
  if (v.dateTime) return toDateTimeString(v.dateTime);
  if (v.timestamp != null) return toDateTimeString(Number(v.timestamp));
  if (v.date && v.time) {
    const t = String(v.time).length === 5 ? `${v.time}:00` : String(v.time);
    return `${normalizeString(v.date)}T${t}`;
  }
  if (v.date && (v.hour != null || v.minute != null)) {
    return `${normalizeString(v.date)}T${pad2(v.hour || 0)}:${pad2(v.minute || 0)}:${pad2(v.second || 0)}`;
  }
  if (v.date) return normalizeString(v.date);
  if (v.year && v.month && v.day) {
    const d = `${v.year}-${pad2(v.month)}-${pad2(v.day)}`;
    if (v.hour == null && v.minute == null) return d;
    return `${d}T${pad2(v.hour || 0)}:${pad2(v.minute || 0)}:${pad2(v.second || 0)}`;
  }
  return undefined;
}

/**
 * List-query bound (RFC3339 with offset required by events.list).
 * @param {string|undefined} s
 * @param {'start'|'end'} edge
 * @param {string} timeZone
 */
function toQueryBound(s, edge, timeZone) {
  if (!s) return undefined;
  let local = s;
  if (DATE_ONLY.test(local)) local = `${local}T${edge === 'start' ? '00:00:00' : '23:59:59'}`;
  if (HAS_OFFSET.test(local)) return local;
  // Offset of the wall-clock instant in that zone (approximate by reading it as UTC first).
  const probe = new Date(`${local}Z`);
  if (Number.isNaN(probe.getTime())) return local;
  return `${local}${offsetFor(timeZone, probe)}`;
}

/**
 * Event start/end body. Date-only → all-day; otherwise dateTime + timeZone, which lets
 * Google apply the zone (no offset arithmetic here).
 */
function toEventTime(s, timeZone) {
  if (DATE_ONLY.test(s)) return { date: s };
  return { dateTime: s, timeZone };
}

function unwrapText(v) {
  if (v && typeof v === 'object' && 'value' in v) return v.value;
  return v;
}

function unwrapZone(v) {
  if (v && typeof v === 'object') return v.zone || v.timezone || v.timeZone || v.value;
  return v;
}

const ALIASES = [
  ['startDateTime', 'startTime'],
  ['endDateTime', 'endTime'],
  ['start', 'startTime'],
  ['end', 'endTime'],
  ['startDate', 'timeMin'],
  ['fromDate', 'timeMin'],
  ['endDate', 'timeMax'],
  ['toDate', 'timeMax'],
];

/**
 * @param {object} args raw tool arguments
 * @param {string} defaultZone cfg.time_zone
 */
function normalizeCalendarArgs(args, defaultZone) {
  const n = { ...(args && typeof args === 'object' ? args : {}) };

  if (n.summary != null && n.title == null) n.title = n.summary;
  delete n.summary;
  for (const [from, to] of ALIASES) {
    if (n[from] != null && n[to] == null) n[to] = n[from];
    delete n[from];
  }

  if (n.title != null) n.title = String(unwrapText(n.title));
  if (n.description != null) n.description = String(unwrapText(n.description));
  if (n.location != null) n.location = String(unwrapText(n.location));

  const zone = unwrapZone(n.timeZone);
  n.timeZone = zone && isValidZone(String(zone)) ? String(zone) : defaultZone;

  for (const k of ['startTime', 'endTime', 'timeMin', 'timeMax']) {
    const v = toDateTimeString(n[k]);
    if (v === undefined) delete n[k];
    else n[k] = v;
  }
  if (n.timeMin) n.timeMin = toQueryBound(n.timeMin, 'start', n.timeZone);
  if (n.timeMax) n.timeMax = toQueryBound(n.timeMax, 'end', n.timeZone);

  // Calendar needs start/end both all-day or both timed.
  if (n.startTime && n.endTime) {
    const sDate = DATE_ONLY.test(n.startTime);
    const eDate = DATE_ONLY.test(n.endTime);
    if (sDate && !eDate) n.startTime = `${n.startTime}T00:00:00`;
    else if (!sDate && eDate) n.endTime = `${n.endTime}T23:59:59`;
  }
  return n;
}

module.exports = {
  isValidZone,
  normalizeCalendarArgs,
  offsetFor,
  toEventTime,
};
