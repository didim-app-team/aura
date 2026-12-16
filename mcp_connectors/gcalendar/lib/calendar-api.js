'use strict';

const { readJson } = require('./google-auth');

const API = 'https://www.googleapis.com/calendar/v3';

/**
 * Thin Calendar v3 client: one authorized JSON request per call.
 * @param {() => Promise<{ ok: boolean, token?: string }>} accessToken
 * @param {typeof fetch} fetchImpl
 * @param {string} calendarId
 */
function createCalendarClient(accessToken, fetchImpl, calendarId) {
  const calPath = `/calendars/${encodeURIComponent(calendarId)}`;

  async function request(method, path, { query, body } = {}) {
    const tok = await accessToken();
    if (!tok.ok) return tok;
    const url = new URL(`${API}${path}`);
    for (const [k, v] of Object.entries(query || {})) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    const headers = { authorization: `Bearer ${tok.token}`, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      return { ok: false, error: 'upstream_error', status: 0, reason: 'network_error' };
    }
    const json = await readJson(res);
    if (!res.ok) {
      const msg = json && json.error && typeof json.error.message === 'string' ? json.error.message : undefined;
      return { ok: false, error: 'upstream_error', status: res.status, message: msg };
    }
    return { ok: true, data: json || {} };
  }

  return {
    listEvents(query) {
      return request('GET', `${calPath}/events`, { query });
    },
    insertEvent(event, query) {
      return request('POST', `${calPath}/events`, { body: event, query });
    },
    patchEvent(eventId, patch, query) {
      return request('PATCH', `${calPath}/events/${encodeURIComponent(eventId)}`, { body: patch, query });
    },
    getCalendar() {
      return request('GET', calPath);
    },
  };
}

/** Compact event view for the model (drops etags, creator blobs, …). */
function eventView(ev) {
  const e = ev || {};
  const start = e.start || {};
  const end = e.end || {};
  return {
    id: e.id,
    summary: e.summary,
    description: e.description,
    start: start.dateTime || start.date,
    end: end.dateTime || end.date,
    all_day: Boolean(start.date && !start.dateTime),
    location: e.location,
    status: e.status,
    attendees: Array.isArray(e.attendees)
      ? e.attendees.map((a) => ({ email: a.email, name: a.displayName, response: a.responseStatus }))
      : [],
    link: e.htmlLink,
  };
}

module.exports = { createCalendarClient, eventView };
