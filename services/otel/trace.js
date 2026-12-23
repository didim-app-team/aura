'use strict';

/**
 * Minimal tracer + NATS Core span exporter (deploy/docs/agent-observability-phoenix.md §2).
 * Ended spans → bounded queue (full → drop) → per-tenant OTLP `ExportTraceServiceRequest`
 * protobuf batches (≤64 spans · ≤512 KiB) → publish(`aura.otel.traces`, bytes, x-project-name).
 * No dependencies: the wire format is standard OTLP; aura-otlp-ingester decodes it.
 * Parity: services/otel/python/aura_otel_trace.py · crates/aura-otel/src/trace.rs.
 */

const crypto = require('crypto');
const { sanitizeAttributes } = require('./attributes');

const SUBJECT = 'aura.otel.traces';
const PROJECT_HEADER = 'x-project-name';
const MAX_BATCH_SPANS = 64;
const MAX_BATCH_BYTES = 512 * 1024;
const SPAN_KIND = Object.freeze({ INTERNAL: 1, SERVER: 2, CLIENT: 3, PRODUCER: 4, CONSUMER: 5 });
const STATUS_ERROR = 2;
const STATUS_OK = 1;

// ---- W3C traceparent -----------------------------------------------------------------------

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/** @returns {{traceId: string, spanId: string, flags: number} | null} */
function parseTraceparent(value) {
  const m = typeof value === 'string' ? TRACEPARENT.exec(value.trim().toLowerCase()) : null;
  if (!m || /^0+$/.test(m[1]) || /^0+$/.test(m[2])) return null;
  return { traceId: m[1], spanId: m[2], flags: parseInt(m[3], 16) };
}

function formatTraceparent(traceId, spanId, flags = 1) {
  return `00-${traceId}-${spanId}-${flags.toString(16).padStart(2, '0')}`;
}

// ---- protobuf (proto3 wire) ----------------------------------------------------------------

function varint(n) {
  let v = BigInt.asUintN(64, BigInt(n));
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}
const tag = (field, wire) => varint((field << 3) | wire);
const lenField = (field, buf) => Buffer.concat([tag(field, 2), varint(buf.length), buf]);
const strField = (field, s) => lenField(field, Buffer.from(String(s), 'utf8'));
function fixed64Field(field, n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt.asUintN(64, BigInt(n)));
  return Buffer.concat([tag(field, 1), b]);
}
function doubleField(field, x) {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(x);
  return Buffer.concat([tag(field, 1), b]);
}
const varintField = (field, n) => Buffer.concat([tag(field, 0), varint(n)]);

function anyValue(v) {
  if (typeof v === 'string') return strField(1, v);
  if (typeof v === 'boolean') return varintField(2, v ? 1 : 0);
  if (typeof v === 'bigint') return varintField(3, v);
  if (typeof v === 'number') return Number.isInteger(v) ? varintField(3, v) : doubleField(4, v);
  return strField(1, JSON.stringify(v));
}
const keyValue = (k, v) => Buffer.concat([strField(1, k), lenField(2, anyValue(v))]);
const attrs = (field, obj) =>
  Buffer.concat(Object.keys(obj).sort().map((k) => lenField(field, keyValue(k, obj[k]))));

/** One OTLP `Span` message. */
function encodeSpan(s) {
  const parts = [
    lenField(1, Buffer.from(s.traceId, 'hex')),
    lenField(2, Buffer.from(s.spanId, 'hex')),
  ];
  if (s.parentSpanId) parts.push(lenField(4, Buffer.from(s.parentSpanId, 'hex')));
  parts.push(strField(5, s.name), varintField(6, s.kind || SPAN_KIND.INTERNAL));
  parts.push(fixed64Field(7, s.startNs), fixed64Field(8, s.endNs), attrs(9, s.attributes));
  for (const e of s.events || []) {
    parts.push(lenField(11, Buffer.concat([fixed64Field(1, e.timeNs), strField(2, e.name), attrs(3, e.attributes || {})])));
  }
  if (s.status && s.status.code) {
    const st = [];
    if (s.status.message) st.push(strField(2, s.status.message));
    st.push(varintField(3, s.status.code));
    parts.push(lenField(15, Buffer.concat(st)));
  }
  return Buffer.concat(parts);
}

/**
 * Split encoded spans into requests of ≤maxSpans spans and ≤maxBytes bytes.
 * A single span larger than the limit is dropped (counted by the caller).
 * @returns {{ payloads: Buffer[], oversized: number }}
 */
function encodeRequests(spans, { service, maxSpans = MAX_BATCH_SPANS, maxBytes = MAX_BATCH_BYTES } = {}) {
  const resource = lenField(1, attrs(1, { 'service.name': service || 'aura' }));
  const scope = lenField(1, strField(1, 'aura'));
  const wrap = (encoded) => {
    const scopeSpans = Buffer.concat([scope, ...encoded.map((b) => lenField(2, b))]);
    return lenField(1, Buffer.concat([resource, lenField(2, scopeSpans)]));
  };
  const overhead = wrap([]).length + 16;
  const payloads = [];
  let oversized = 0;
  let cur = [];
  let curBytes = overhead;
  for (const s of spans) {
    const b = encodeSpan(s);
    const cost = b.length + 6;
    if (overhead + cost > maxBytes) {
      oversized += 1;
      continue;
    }
    if (cur.length >= maxSpans || curBytes + cost > maxBytes) {
      payloads.push(wrap(cur));
      cur = [];
      curBytes = overhead;
    }
    cur.push(b);
    curBytes += cost;
  }
  if (cur.length) payloads.push(wrap(cur));
  return { payloads, oversized };
}

// ---- tracer --------------------------------------------------------------------------------

const randomHex = (bytes) => crypto.randomBytes(bytes).toString('hex');
const EPOCH_OFFSET_NS = BigInt(Date.now()) * 1000000n - process.hrtime.bigint();
const nowNs = () => EPOCH_OFFSET_NS + process.hrtime.bigint();

/**
 * @param {{ publish?: (subject: string, payload: Uint8Array, headers: Record<string,string>) => void,
 *           service?: string, maxQueue?: number, flushMs?: number, captureContent?: boolean,
 *           now?: () => bigint, ids?: { trace: () => string, span: () => string } }} opts
 */
function createTracer(opts = {}) {
  const maxQueue = opts.maxQueue ?? 2048;
  const now = opts.now || nowNs;
  const ids = opts.ids || { trace: () => randomHex(16), span: () => randomHex(8) };
  const stats = { ended: 0, published: 0, dropped_full: 0, dropped_no_tenant: 0, dropped_oversized: 0, dropped_publish: 0 };
  let queue = [];
  let publish = opts.publish || null;
  let timer = null;

  function schedule() {
    if (timer || !opts.flushMs) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, opts.flushMs);
    if (timer.unref) timer.unref();
  }

  function enqueue(rec) {
    stats.ended += 1;
    if (queue.length >= maxQueue) {
      stats.dropped_full += 1;
      return;
    }
    queue.push(rec);
    if (queue.length >= MAX_BATCH_SPANS) flush();
    else schedule();
  }

  /** Publish everything queued, one request set per tenant. Never throws. */
  function flush() {
    if (!queue.length) return;
    const pending = queue;
    queue = [];
    if (!publish) {
      stats.dropped_publish += pending.length;
      return;
    }
    const byTenant = new Map();
    for (const s of pending) {
      const t = s.attributes['aura.tenant_id'];
      if (typeof t !== 'string' || !t) {
        stats.dropped_no_tenant += 1;
        continue;
      }
      if (!byTenant.has(t)) byTenant.set(t, []);
      byTenant.get(t).push(s);
    }
    for (const [tenant, spans] of byTenant) {
      const { payloads, oversized } = encodeRequests(spans, { service: opts.service });
      stats.dropped_oversized += oversized;
      for (const p of payloads) {
        try {
          publish(SUBJECT, p, { [PROJECT_HEADER]: tenant });
          stats.published += 1;
        } catch {
          stats.dropped_publish += 1;
        }
      }
    }
  }

  /**
   * @param {string} name
   * @param {{ parent?: string|{traceId:string,spanId:string}|null, kind?: number,
   *           attributes?: Record<string, unknown>, captureContent?: boolean }} [o]
   */
  function startSpan(name, o = {}) {
    const parent = typeof o.parent === 'string' ? parseTraceparent(o.parent) : o.parent || null;
    const rec = {
      traceId: parent ? parent.traceId : ids.trace(),
      spanId: ids.span(),
      parentSpanId: parent ? parent.spanId : null,
      name,
      kind: o.kind || SPAN_KIND.INTERNAL,
      startNs: now(),
      endNs: 0n,
      attributes: {},
      events: [],
      status: null,
    };
    const capture = o.captureContent ?? opts.captureContent ?? false;
    let raw = { ...(o.attributes || {}) };
    let ended = false;
    const span = {
      traceId: rec.traceId,
      spanId: rec.spanId,
      traceparent: () => formatTraceparent(rec.traceId, rec.spanId),
      setAttributes(a) {
        if (!ended) raw = { ...raw, ...a };
        return span;
      },
      setError(err) {
        const msg = err && err.message ? err.message : String(err || 'error');
        rec.status = { code: STATUS_ERROR, message: msg.slice(0, 512) };
        rec.events.push({
          timeNs: now(),
          name: 'exception',
          attributes: { 'exception.type': (err && err.name) || 'Error', 'exception.message': msg.slice(0, 512) },
        });
        return span;
      },
      setOk() {
        if (!rec.status) rec.status = { code: STATUS_OK };
        return span;
      },
      end() {
        if (ended) return;
        ended = true;
        rec.endNs = now();
        rec.attributes = sanitizeAttributes(raw, { captureContent: capture });
        enqueue(rec);
      },
    };
    return span;
  }

  return {
    startSpan,
    flush,
    stats,
    setPublisher(fn) {
      publish = fn;
    },
    pending: () => queue.length,
  };
}

module.exports = {
  SUBJECT,
  PROJECT_HEADER,
  MAX_BATCH_SPANS,
  MAX_BATCH_BYTES,
  SPAN_KIND,
  parseTraceparent,
  formatTraceparent,
  encodeSpan,
  encodeRequests,
  createTracer,
};
