'use strict';
// E2E publisher for run-live-tests.sh: one 3-span trace through services/otel/trace.js → NATS Core.
// Usage: node publish.js <nats-url> <tenant> → prints the trace id.
const { connect, headers } = require('nats');
const { createTracer, SPAN_KIND } = require('../../../services/otel/trace');

(async () => {
  const [url, tenant] = process.argv.slice(2);
  const nc = await connect({ servers: url });
  const tracer = createTracer({
    service: 'e2e',
    publish: (subject, payload, hdrs) => {
      const h = headers();
      for (const [k, v] of Object.entries(hdrs)) h.set(k, v);
      nc.publish(subject, payload, { headers: h });
    },
  });
  const ctx = { 'aura.tenant_id': tenant, 'aura.session_id': `sess-${tenant}`, 'aura.run_id': 'run-1', 'session.id': `sess-${tenant}` };
  const root = tracer.startSpan('agent.run', { kind: SPAN_KIND.SERVER, attributes: { ...ctx, 'openinference.span.kind': 'AGENT' } });
  const llm = tracer.startSpan('llm.chat', { parent: root, kind: SPAN_KIND.CLIENT, attributes: {
    ...ctx, 'openinference.span.kind': 'LLM', 'llm.token_count.prompt': 11, 'llm.token_count.completion': 4 } });
  const tool = tracer.startSpan('tool.call', { parent: llm.traceparent(), attributes: { ...ctx, 'openinference.span.kind': 'TOOL', 'aura.mcp.tool': 'search' } });
  tool.setError(new Error('tool failed'));
  tool.end();
  tracer.flush(); // child first: the ingester must still roll it up into the parents
  llm.end();
  root.setOk();
  root.end();
  tracer.flush();
  await nc.flush();
  await nc.close();
  console.log(root.traceId);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
