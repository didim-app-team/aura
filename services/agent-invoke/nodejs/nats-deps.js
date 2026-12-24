'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Live NATS Core helpers for agent_invoke (Phase B).
 * Injectable `connect` for tests; production uses `nats` package.
 */

function requireNatsTls() {
  const candidates = [
    path.join(__dirname, 'nats-tls.js'),
    path.join(__dirname, '..', '..', 'nats-tls', 'nats-tls.js'),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error('nats_tls_module_missing');
  return require(found);
}

/** Longer than aura-nats-rpc-bridge waits for the Function (25s), so that its answer still arrives. */
const MCP_TIMEOUT_MS = 27000;

function buildStreamSubject(runId) {
  return `aura.stream.${runId}`;
}

/**
 * @param {{
 *   servers?: string,
 *   connect?: Function,
 *   requestTimeoutMs?: number,
 * }} opts
 */
async function createNatsDeps(opts) {
  const o = opts || {};
  const { natsOptions, whenConnected } = requireNatsTls();
  let nc = o.nc;
  if (!nc) {
    const connect =
      o.connect ||
      (async (...args) => {
        // eslint-disable-next-line import/no-extraneous-dependencies, global-require
        const { connect: natsConnect } = require('nats');
        return natsConnect(...args);
      });
    nc = await connect({
      servers: o.servers || process.env.NATS_URL || 'nats://127.0.0.1:4222',
      ...natsOptions(),
    });
  }
  const ready = whenConnected(nc);
  const sc =
    o.stringCodec ||
    (await (async () => {
      try {
        // eslint-disable-next-line global-require
        return require('nats').StringCodec();
      } catch (_) {
        return {
          encode: (s) => Buffer.from(String(s)),
          decode: (b) => Buffer.from(b).toString('utf8'),
        };
      }
    })());
  const timeout = o.requestTimeoutMs || 5000;
  // eslint-disable-next-line global-require
  const newHeaders = o.headers || (() => require('nats').headers());
  const natsHeaders = (map) => {
    const h = newHeaders();
    for (const [k, v] of Object.entries(map)) h.set(k, v);
    return h;
  };

  async function requestJson(subject, payload, { traceparent, timeoutMs = timeout } = {}) {
    await ready();
    const msg = await nc.request(
      subject,
      sc.encode(JSON.stringify(payload || {})),
      { timeout: timeoutMs, ...(traceparent ? { headers: natsHeaders({ traceparent }) } : {}) },
    );
    return JSON.parse(sc.decode(msg.data));
  }

  return {
    nc,
    async resolve(req) {
      return requestJson('aura.rpc.control.resolve', req);
    },
    async recall(req) {
      return requestJson('aura.rpc.memory.recall', req);
    },
    /** `meta.traceparent` → NATS header (rpc-bridge relays it to mcp_invoke) · `meta.timeoutMs`. */
    async mcpTool(req, meta) {
      return requestJson('aura.rpc.mcp.tool', req, { timeoutMs: MCP_TIMEOUT_MS, ...meta });
    },
    /** Span export (services/otel/trace.js publish): Core, fire-and-forget. */
    publishSpans(subject, payload, headers) {
      nc.publish(subject, payload, { headers: natsHeaders(headers || {}) });
    },
    async publishStream(runId, frame) {
      await ready();
      nc.publish(
        buildStreamSubject(runId),
        sc.encode(JSON.stringify(frame || {})),
      );
      // Flush so Gateway SSE Core subscribers observe frames before HTTP returns.
      if (typeof nc.flush === 'function') {
        await nc.flush();
      }
    },
    async *subscribeControl(runId, opts) {
      const { buildControlSubject } = require('./run-control');
      const sub = nc.subscribe(buildControlSubject(runId));
      const signal = opts && opts.signal;
      const stop = () => sub.unsubscribe();
      if (signal) {
        if (signal.aborted) stop();
        else signal.addEventListener('abort', stop, { once: true });
      }
      try {
        for await (const msg of sub) {
          try {
            yield JSON.parse(sc.decode(msg.data));
          } catch {
            /* ignore */
          }
        }
      } finally {
        if (signal) signal.removeEventListener('abort', stop);
        if (!sub.isClosed()) sub.unsubscribe();
      }
    },
    async publishCapture(envelope) {
      await ready();
      const js = nc.jetstream ? nc.jetstream() : null;
      const payload = sc.encode(JSON.stringify(envelope || {}));
      if (js && typeof js.publish === 'function') {
        await js.publish('aura.tasks.memory.capture', payload);
        return;
      }
      nc.publish('aura.tasks.memory.capture', payload);
    },
    /** Envelope → JetStream, subject = its type. Resolves once stored. */
    async publishEvent(event) {
      await ready();
      await nc.jetstream().publish(event.type, sc.encode(JSON.stringify(event)), { msgID: event.id }); // one per id
    },
    async close() {
      if (nc && typeof nc.close === 'function') await nc.close();
    },
  };
}

/**
 * Lazy JetStream publisher for turn-end → aura.tasks.memory.capture.
 * @param {{ servers?: string, connect?: Function }} opts
 */
function createCapturePublisher(opts) {
  const o = opts || {};
  const ensure = requireNatsTls().keepOpen(() => createNatsDeps(o));
  return async function publishCapture(envelope) {
    const deps = await ensure();
    return deps.publishCapture(envelope);
  };
}

/** The pod's shared connection: `await sharedNatsDeps(url)()`. */
function sharedNatsDeps(servers) {
  if (!global.__auraNatsDeps) global.__auraNatsDeps = requireNatsTls().keepOpen(() => createNatsDeps({ servers }));
  return global.__auraNatsDeps;
}

module.exports = {
  sharedNatsDeps,
  MCP_TIMEOUT_MS,
  buildStreamSubject,
  createNatsDeps,
  createCapturePublisher,
};
