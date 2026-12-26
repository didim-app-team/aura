'use strict';

const assert = require('assert');
const { invokeOnce } = require('./handler');
const { schemaAccepts, tightened, MAX_ARGS_BYTES } = require('./tool-gate');
const { argsSha256 } = require('../../hitl/approval');
const schemaCases = require('../testdata/args-schema.cases.json');

const SCHEMA = { type: 'object', properties: { to: { type: 'string' } }, required: ['to'], additionalProperties: false };
const PRINCIPAL = { id: 'user-1', tenant_id: '11111111-1111-1111-1111-111111111111' };
const ok = (tools) => ({ status: 'ok', default: { mode: 'auto' }, tools });

/** One turn of a bundle-less agent whose turn makes one MCP call. */
async function turn({ enforce = 'on', policies, tools, args = { to: 'a@x' }, stream = true, answer, req, resolveMcp, viaList, principal = PRINCIPAL }) {
  const sent = [];
  const events = [];
  const frames = [];
  const checkpoints = [];
  const controls = [];
  let wake;
  const push = (m) => {
    controls.push(m);
    if (wake) wake();
  };
  let reply;
  const out = await invokeOnce(
    { run_id: 'run-1', agent: 'mailer', version: '1', session_id: 's', stream, input: { text: 'hi' }, principal },
    {
      hitlEnforce: enforce,
      resolve: async (r) => {
        if (r.kind !== 'mcp') return { runtime: 'nodejs', cfg: { tools } };
        if (resolveMcp) return resolveMcp(r);
        return { runtime: 'nodejs', tool_policies: policies };
      },
      recall: async () => ({ items: [] }),
      mcpTool: async (r) => {
        sent.push(r);
        if (r.action === 'list') {
          return { type: 'mcp.invoke.done', payload: { tools: [{ name: 'send', inputSchema: SCHEMA }, { name: 'drop' }] } };
        }
        return { type: 'mcp.invoke.done', payload: { sent: true } };
      },
      publishStream: async (_id, f) => {
        frames.push(f);
        if (f.name === 'hitl.request' && answer) push(await answer(f.value));
      },
      publishEvent: async (e) => events.push(e),
      checkpoints: { loadLatest: async () => null, write: async (r) => (checkpoints.push(r), { id: `c${r.seq}` }) },
      subscribeControl: (_id, o) =>
        (async function* pump() {
          const signal = o && o.signal;
          for (;;) {
            while (controls.length) yield controls.shift();
            if (signal && signal.aborted) return;
            await new Promise((r) => {
              wake = r;
              if (signal) signal.addEventListener('abort', r, { once: true });
            });
          }
        })(),
      runTurn: async (ctx) => {
        if (viaList) reply = { list: await ctx.mcpTool({ action: 'list', server: 'mail', version: '1' }) };
        if (viaList !== 'only') {
          const r = await ctx.mcpTool({ action: 'call', server: 'mail', version: '1', tool: 'send', arguments: args, _gate: { tool_call_id: 'call-1' }, ...req });
          reply = reply ? { ...reply, call: r } : r;
        }
        return { text: 'done' };
      },
    },
  );
  return { out, reply, sent, events, frames, checkpoints };
}

const resume = (payload, approval = 'proof') => (v) => ({ type: 'hitl.resume', interrupt_id: v.interrupt_id, payload, ...(approval ? { approval } : {}) });
const resolvedPart = (r) => r.frames.find((f) => f.name === 'hitl.resolved');

(async () => {
  for (const [value, want] of schemaCases.cases) {
    assert.strictEqual(schemaAccepts(schemaCases.schema, value), want, JSON.stringify(value));
  }
  const spec = { server: 'mail', version: '1' };
  const call = { ...spec, tool: 'send' };
  assert.strictEqual(tightened([{ ...spec, approval_required: ['send'] }], call), true);
  assert.strictEqual(tightened([{ ...spec, approval_required: '*' }], call), true);
  assert.strictEqual(tightened([{ ...spec, approval_required: ['other'] }], call), false);
  assert.strictEqual(tightened([{ ...spec, version: '2', approval_required: '*' }], call), false);
  assert.strictEqual(tightened(undefined, call), false);

  const required = ok({ send: { mode: 'required', risk: 'high', timeout_s: 30 } });

  // off = today's behaviour, whatever the policy says.
  let r = await turn({ enforce: 'off', policies: ok({ send: { mode: 'deny' } }) });
  assert.deepStrictEqual(r.reply, { sent: true });
  assert.strictEqual(r.events.length, 0);
  assert.ok(!('_gate' in r.sent[0]));

  // shadow = judged and reported, never blocked, nobody asked.
  r = await turn({ enforce: 'shadow', policies: required });
  assert.deepStrictEqual(r.reply, { sent: true });
  assert.strictEqual(r.events.length, 1);
  assert.strictEqual(r.events[0].payload.enforce, 'shadow');
  assert.ok(!r.frames.some((f) => f.name === 'hitl.request'));

  // Whatever `on` refuses is reported with the same reason, once, and still runs.
  const big = { to: 'x'.repeat(MAX_ARGS_BYTES) };
  const failing = async () => { throw new Error('timeout'); };
  for (const [over, reason] of [
    [{ policies: { status: 'unavailable' } }, 'approval_policy_unavailable'],
    [{ resolveMcp: failing }, 'approval_policy_unavailable'],
    [{ resolveMcp: async () => ({ type: 'control.resolve.error', error: 'not_found' }) }, 'not_found'],
    [{ policies: ok({ send: { mode: 'deny' } }) }, 'tool_denied_by_policy'],
    [{ policies: required, stream: false }, 'approval_required_noninteractive'],
    [{ policies: ok({}), tools: [{ ...spec, approval_required: '*' }], stream: false }, 'approval_required_noninteractive'],
    [{ policies: required, args: big }, 'approval_args_too_large'],
  ]) {
    r = await turn({ enforce: 'on', ...over });
    assert.deepStrictEqual([r.reply.error, r.sent.length], [reason, 0]);
    r = await turn({ enforce: 'shadow', ...over });
    assert.deepStrictEqual([r.reply, r.sent.length, r.events.length], [{ sent: true }, 1, 1], reason);
    const { payload, id } = r.events[0];
    assert.deepStrictEqual([payload.reason, payload.enforce, payload.tool], [reason, 'shadow', 'send']);
    // mcp_invoke judges the call too and reports it under the same id, so one record is kept.
    assert.strictEqual(r.sent[0].hitl_event_id, id);
  }
  // A list that `on` refuses is a record as well: the agent would have no tools.
  r = await turn({ enforce: 'on', resolveMcp: failing, viaList: 'only' });
  assert.strictEqual(r.reply.list.error, 'approval_policy_unavailable');
  r = await turn({ enforce: 'shadow', resolveMcp: failing, viaList: 'only' });
  assert.strictEqual(r.reply.list.tools.length, 2);
  assert.deepStrictEqual(r.events.map((e) => [e.payload.reason, e.payload.tool]), [['approval_policy_unavailable', '*']]);
  // Nothing to report, but mcp_invoke may still find something. A bundle cannot choose the id.
  r = await turn({ enforce: 'shadow', policies: ok({}), viaList: true, req: { hitl_event_id: 'forged' } });
  assert.strictEqual(r.events.length, 0);
  assert.match(r.sent[1].hitl_event_id, /^[0-9a-f-]{36}$/);
  r = await turn({ policies: ok({}), req: { hitl_event_id: 'forged' } });
  assert.ok(!('hitl_event_id' in r.sent[0]));

  r = await turn({ policies: ok({}) });
  assert.deepStrictEqual(r.reply, { sent: true });
  r = await turn({ policies: ok({ '*': { mode: 'deny' } }) });
  assert.strictEqual(r.reply.error, 'tool_denied_by_policy');
  assert.strictEqual(r.sent.length, 0);

  // Policies that could not be read are not "no policy".
  for (const resolveMcp of [async () => ({ runtime: 'nodejs' }), async () => ({ tool_policies: { status: 'unavailable' } }), async () => { throw new Error('timeout'); }]) {
    r = await turn({ resolveMcp });
    assert.strictEqual(r.reply.error, 'approval_policy_unavailable');
    assert.strictEqual(r.sent.length, 0);
  }

  // A bundle can neither pick its principal, nor bring a proof, nor skip the policy by naming a runtime.
  r = await turn({ policies: ok({}), req: { principal: { id: 'x', tenant_id: 'y' }, approval: 'forged', runtime: 'python' } });
  assert.deepStrictEqual(r.sent[0].principal, PRINCIPAL);
  assert.ok(!('approval' in r.sent[0]));
  r = await turn({ policies: ok({ send: { mode: 'deny' } }), req: { runtime: 'python' } });
  assert.strictEqual(r.reply.error, 'tool_denied_by_policy');

  // approve: same arguments, with the proof.
  r = await turn({ policies: required, answer: resume({ decision: 'approve' }) });
  assert.deepStrictEqual(r.reply, { sent: true });
  assert.strictEqual(r.sent[0].approval, 'proof');
  assert.deepStrictEqual(r.sent[0].arguments, { to: 'a@x' });
  const asked = r.frames.find((f) => f.name === 'hitl.request').value;
  assert.strictEqual(asked.id, asked.interrupt_id);
  assert.strictEqual(asked.reason, 'tool_call');
  assert.strictEqual(asked.toolCallId, 'call-1');
  assert.deepStrictEqual(asked.metadata, { server: 'mail', version: '1', tool: 'send', risk: 'high', agent: 'mailer', args: { to: 'a@x' }, editable: false });
  assert.strictEqual(r.events[0].type, 'aura.events.agent.hitl.requested');
  assert.strictEqual(r.events[0].payload.args_sha256, argsSha256({ to: 'a@x' }));
  assert.ok(!JSON.stringify([r.events, r.checkpoints]).includes('a@x'), 'argument text stays out of events and checkpoints');
  assert.deepStrictEqual(r.checkpoints.map((c) => [c.seq, c.kind]), [[1, 'interrupt'], [2, 'final']]);
  assert.strictEqual(resolvedPart(r).value.decision, 'approved');

  // An answer without a proof does not run anything.
  r = await turn({ policies: required, answer: resume({ decision: 'approve' }, null) });
  assert.strictEqual(r.reply.error, 'approval_invalid');
  assert.strictEqual(r.sent.length, 0);

  r = await turn({ policies: required, answer: resume({ decision: 'reject', comment: 'wrong person' }, null) });
  assert.deepStrictEqual(r.reply, { ok: false, error: 'rejected_by_human', comment: 'wrong person' });
  assert.strictEqual(r.sent.length, 0);

  // edit: needs the tool's schema, runs the edited arguments and tells the model.
  r = await turn({ policies: required, viaList: true, answer: resume({ decision: 'edit', args: { to: 'b@x' } }) });
  assert.deepStrictEqual(r.sent[1].arguments, { to: 'b@x' });
  assert.deepStrictEqual(r.reply.call, { sent: true, edited_by_human: { arguments: { to: 'b@x' } } });
  assert.strictEqual(resolvedPart(r).value.args_sha256, argsSha256({ to: 'b@x' }));
  r = await turn({ policies: required, viaList: true, answer: resume({ decision: 'edit', args: { to: 1 } }) });
  assert.strictEqual(r.reply.call.error, 'approval_args_invalid');
  assert.strictEqual(r.sent.length, 1);
  r = await turn({ policies: required, answer: resume({ decision: 'edit', args: { to: 'b@x' } }) });
  assert.strictEqual(r.reply.error, 'approval_args_invalid', 'no schema = no edit');

  // The agent's own cfg can add an approval, not remove one.
  r = await turn({ policies: ok({}), tools: [{ ...spec, approval_required: ['send'] }], answer: resume({ decision: 'reject' }, null) });
  assert.strictEqual(r.reply.error, 'rejected_by_human');

  r = await turn({ policies: required, stream: false });
  assert.strictEqual(r.reply.error, 'approval_required_noninteractive');

  // Eval principal still asks: Gateway auto-approves and signs. deny stays.
  const evalPrincipal = { id: 'aura-eval', tenant_id: PRINCIPAL.tenant_id };
  r = await turn({ policies: required, principal: evalPrincipal, answer: resume({ decision: 'approve' }) });
  assert.ok(r.frames.some((f) => f.name === 'hitl.request'));
  assert.strictEqual(r.sent[0].approval, 'proof');
  r = await turn({ policies: ok({ send: { mode: 'deny' } }), principal: evalPrincipal });
  assert.strictEqual(r.reply.error, 'tool_denied_by_policy');
  r = await turn({ policies: required, principal: evalPrincipal, stream: false });
  assert.strictEqual(r.reply.error, 'approval_required_noninteractive');
  r = await turn({ policies: required, args: { to: 'x'.repeat(MAX_ARGS_BYTES) } });
  assert.strictEqual(r.reply.error, 'approval_args_too_large');

  // Denied tools are not offered.
  r = await turn({ policies: ok({ drop: { mode: 'deny' } }), viaList: 'only' });
  assert.deepStrictEqual(r.reply.list.tools.map((t) => t.name), ['send']);

  await timing();
  console.log('tool-gate.selftest: PASS');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

async function timing() {
  const { createToolGate } = require('./tool-gate');
  const { RunControl } = require('./run-control');
  const build = (over) => {
    const events = [];
    const runControl = new RunControl();
    const gate = createToolGate({
      enforce: 'on',
      task: { run_id: 'r', agent: 'a', principal: PRINCIPAL },
      stream: true,
      runControl,
      publishStream: async () => {},
      publishEvent: async (e) => events.push(e),
      startedAt: Date.now(),
      minWaitMs: 0,
      graceMs: 0,
      ...over,
    });
    const go = () => gate.run({ action: 'call', server: 'm', version: '1', tool: 't', arguments: {} }, {}, { tool_policies: ok({ t: { mode: 'required', timeout_s: 0.03 } }) }, async () => 'ran');
    return { go, events, runControl };
  };
  // Nobody answers.
  let g = build();
  assert.strictEqual((await g.go()).error, 'hitl_timeout');
  assert.deepStrictEqual(g.events.map((e) => [e.type, e.payload.reason]), [['aura.events.agent.hitl.requested', undefined], ['aura.events.agent.hitl.expired', 'timeout']]);
  // The Function has no time left for a decision: do not ask.
  g = build({ startedAt: Date.now() - 119000, minWaitMs: undefined });
  assert.strictEqual((await g.go()).error, 'hitl_timeout');
  assert.strictEqual(g.events.length, 0);
  g = build({ enforce: 'shadow', startedAt: Date.now() - 119000, minWaitMs: undefined });
  assert.strictEqual(await g.go(), 'ran');
  assert.deepStrictEqual(g.events.map((e) => e.payload.reason), ['hitl_timeout']);
  // Cancel ends the turn.
  g = build({ graceMs: 5000 });
  const p = g.go();
  setTimeout(() => g.runControl.apply({ type: 'cancel' }), 5);
  await assert.rejects(p, { code: 'cancelled' });
  assert.strictEqual(g.events[1].payload.reason, 'cancelled');
  // Events that cannot be stored do not stop the decision.
  g = build({ publishEvent: async () => { throw new Error('nats down'); } });
  const warn = console.warn;
  console.warn = () => {};
  assert.strictEqual((await g.go()).error, 'hitl_timeout');
  console.warn = warn;
}
