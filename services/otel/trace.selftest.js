'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const t = require('./trace');

const FIX = path.join(__dirname, 'testdata');

function fixtureSpans() {
  const fx = JSON.parse(fs.readFileSync(path.join(FIX, 'otlp-spans.json'), 'utf8'));
  return {
    service: fx.service,
    spans: fx.spans.map((s) => ({
      ...s,
      startNs: BigInt(s.startNs),
      endNs: BigInt(s.endNs),
      events: s.events.map((e) => ({ ...e, timeNs: BigInt(e.timeNs) })),
    })),
  };
}

// Shared fixture: same bytes as Python; the Rust ingester decodes this file.
{
  const { service, spans } = fixtureSpans();
  const { payloads, oversized } = t.encodeRequests(spans, { service });
  assert.strictEqual(oversized, 0);
  assert.strictEqual(payloads.length, 1);
  const bin = path.join(FIX, 'otlp-spans.bin');
  if (process.env.UPDATE_FIXTURES === '1') fs.writeFileSync(bin, payloads[0]);
  assert.ok(Buffer.from(fs.readFileSync(bin)).equals(payloads[0]), 'encoder output must equal testdata/otlp-spans.bin');
}

// traceparent
{
  const tp = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  assert.deepStrictEqual(t.parseTraceparent(tp), {
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    spanId: '00f067aa0ba902b7',
    flags: 1,
  });
  assert.strictEqual(t.parseTraceparent(` ${tp.toUpperCase()} `).spanId, '00f067aa0ba902b7');
  for (const bad of [null, '', 'garbage', `01-${tp.slice(3)}`, '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
    '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01']) {
    assert.strictEqual(t.parseTraceparent(bad), null, String(bad));
  }
  assert.strictEqual(t.formatTraceparent('4bf92f3577b34da6a3ce929d0e0e4736', '00f067aa0ba902b7'), tp);
}

// batches: ≤64 spans, ≤512 KiB, oversized span dropped
{
  const base = fixtureSpans().spans[0];
  const many = Array.from({ length: 130 }, (_, i) => ({ ...base, spanId: i.toString(16).padStart(16, '0') }));
  assert.strictEqual(t.encodeRequests(many).payloads.length, 3);
  const big = { ...base, attributes: { ...base.attributes, 'input.value': 'x'.repeat(200 * 1024) } };
  const r = t.encodeRequests([big, big, big, big]);
  assert.strictEqual(r.payloads.length, 2);
  for (const p of r.payloads) assert.ok(p.length <= t.MAX_BATCH_BYTES, `payload ${p.length}`);
  const huge = { ...base, attributes: { ...base.attributes, 'input.value': 'x'.repeat(600 * 1024) } };
  assert.deepStrictEqual(t.encodeRequests([huge, base]).oversized, 1);
}

function ids() {
  let n = 0;
  return { trace: () => 'ab'.repeat(16), span: () => (++n).toString(16).padStart(16, '0') };
}
const ctx = { 'aura.tenant_id': 'tenant-a', 'aura.session_id': 's', 'aura.run_id': 'r' };

// tracer: parent/child, sanitize, per-tenant publish with header
{
  const sent = [];
  const tr = t.createTracer({ publish: (s, p, h) => sent.push({ s, p, h }), ids: ids(), service: 'svc' });
  const root = tr.startSpan('agent.run', { parent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', attributes: ctx });
  assert.strictEqual(root.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  const child = tr.startSpan('tool', { parent: root, attributes: { ...ctx, 'aura.mcp.tool': 'search', api_key: 'sk-secretsecret', 'input.value': 'hi' } });
  assert.strictEqual(child.traceparent(), `00-4bf92f3577b34da6a3ce929d0e0e4736-${child.spanId}-01`);
  child.setError(new Error('boom'));
  child.end();
  child.end();
  root.end();
  const other = tr.startSpan('x', { attributes: { ...ctx, 'aura.tenant_id': 'tenant-b' } });
  other.end();
  tr.startSpan('no-tenant', { attributes: { 'aura.run_id': 'r' } }).end();
  assert.strictEqual(sent.length, 0, 'nothing before flush');
  tr.flush();
  assert.deepStrictEqual(sent.map((m) => [m.s, m.h['x-project-name']]).sort(), [
    ['aura.otel.traces', 'tenant-a'],
    ['aura.otel.traces', 'tenant-b'],
  ]);
  const a = sent.find((m) => m.h['x-project-name'] === 'tenant-a').p.toString('latin1');
  assert.ok(a.includes('aura.mcp.tool') && a.includes('boom') && a.includes('exception'));
  assert.ok(!a.includes('api_key') && !a.includes('sk-secret'), 'disallowed keys dropped');
  assert.ok(!a.includes('input.value'), 'content dropped without opt-in');
  assert.strictEqual(tr.stats.dropped_no_tenant, 1);
  assert.strictEqual(tr.stats.ended, 4);
}

// content opt-in is redacted, not dropped
{
  const sent = [];
  const tr = t.createTracer({ publish: (s, p) => sent.push(p), ids: ids(), captureContent: true });
  tr.startSpan('llm', { attributes: { ...ctx, 'input.value': 'token Bearer abc.def' } }).end();
  tr.flush();
  const s = sent[0].toString('utf8');
  assert.ok(s.includes('input.value') && s.includes('***') && !s.includes('abc.def'));
}

// bounded queue drops; publish errors never throw; 64 queued → immediate flush
{
  const tr = t.createTracer({ maxQueue: 2, ids: ids() });
  for (let i = 0; i < 5; i++) tr.startSpan('s', { attributes: ctx }).end();
  assert.strictEqual(tr.stats.dropped_full, 3);
  assert.strictEqual(tr.pending(), 2);
  tr.flush();
  assert.strictEqual(tr.stats.dropped_publish, 2, 'no publisher yet → dropped');

  const boom = t.createTracer({ publish: () => { throw new Error('nats down'); }, ids: ids() });
  boom.startSpan('s', { attributes: ctx }).end();
  boom.flush();
  assert.strictEqual(boom.stats.dropped_publish, 1);

  const sent = [];
  const fast = t.createTracer({ publish: (s, p) => sent.push(p), ids: ids() });
  for (let i = 0; i < 64; i++) fast.startSpan('s', { attributes: ctx }).end();
  assert.strictEqual(sent.length, 1, 'flush at 64 spans');
}

console.log('trace.selftest: PASS');
