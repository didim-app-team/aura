'use strict';

/**
 * First gate of tool approval (deploy/docs/hitl-approval.md §4): every MCP call of a turn passes here,
 * outside any bundle. mcp_invoke checks the proof again (§5). Python parity: tool_gate.py.
 */

const fs = require('fs');
const path = require('path');

function requireHitl() {
  const packed = path.join(__dirname, 'hitl-approval.js');
  // eslint-disable-next-line global-require, import/no-dynamic-require
  return require(fs.existsSync(packed) ? packed : path.join(__dirname, '..', '..', 'hitl', 'approval.js'));
}
const { argsSha256, enforceMode, hitlEvent, policyFor, uuidv7 } = requireHitl();

const EVENT_REQUESTED = 'aura.events.agent.hitl.requested';
const EVENT_EXPIRED = 'aura.events.agent.hitl.expired';
const MAX_ARGS_BYTES = 64 * 1024;
/** Fission functionTimeout of aura-agent-invoke(-py): the whole turn must end inside it. */
const FUNCTION_TIMEOUT_MS = 120000;
/** Left after a decision for the tool call and the answer. */
const RESERVE_MS = 15000;
/** With less than this to decide in, asking is pointless. */
const MIN_WAIT_MS = 5000;
/** A decision the Gateway took in the last moment is still on its way. */
const GRACE_MS = 2000;

const refuse = (error, extra) => ({ ok: false, error, ...extra });

/** cfg.tools[].approval_required (§3.5): names or "*". It can only add an approval. */
function tightened(cfgTools, { server, version, tool }) {
  return (Array.isArray(cfgTools) ? cfgTools : []).some((s) => {
    if (!s || s.server !== server || s.version !== version) return false;
    const v = s.approval_required;
    return Array.isArray(v) ? v.includes(tool) || v.includes('*') : Boolean(v);
  });
}

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

/**
 * Edited arguments against the tool's own input schema: the keywords tools really use. Others are
 * ignored, the MCP still validates its input.
 */
function schemaAccepts(schema, v) {
  if (!schema || typeof schema !== 'object') return schema !== false;
  const t = typeOf(v);
  if (schema.type !== undefined) {
    const types = [].concat(schema.type);
    if (!types.includes(t) && !(t === 'integer' && types.includes('number'))) return false;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(v))) return false;
  for (const key of ['anyOf', 'oneOf']) {
    if (Array.isArray(schema[key]) && !schema[key].some((s) => schemaAccepts(s, v))) return false;
  }
  if (t === 'string') {
    const n = [...v].length;
    return !(n < schema.minLength || n > schema.maxLength);
  }
  if (t === 'number' || t === 'integer') return !(v < schema.minimum || v > schema.maximum);
  if (t === 'array') {
    if (v.length < schema.minItems || v.length > schema.maxItems) return false;
    return v.every((x) => schemaAccepts(schema.items, x));
  }
  if (t === 'object') {
    const props = schema.properties || {};
    if ((schema.required || []).some((k) => v[k] === undefined)) return false;
    return Object.keys(v).every((k) =>
      Object.hasOwn(props, k) ? schemaAccepts(props[k], v[k]) : schemaAccepts(schema.additionalProperties, v[k]),
    );
  }
  return true;
}

/**
 * @param {object} o
 * @param {'off'|'shadow'|'on'} [o.enforce]
 * @param {object} o.task
 * @param {Array<object>} [o.cfgTools] the called agent's cfg.tools
 * @param {boolean} o.stream
 * @param {object|null} o.runControl
 * @param {(runId: string, event: object) => Promise<any>} o.publishStream
 * @param {(event: object) => Promise<any>} [o.publishEvent] envelope → JetStream subject = its type
 * @param {(state: object) => Promise<any>} [o.saveInterrupt]
 * @param {number} o.startedAt when the Function got the task (ms)
 */
function createToolGate(o) {
  const enforce = o.enforce || enforceMode();
  const { task } = o;
  const schemas = new Map(); // server@version/tool → inputSchema, from tools/list replies
  const schemaKey = (r, tool) => JSON.stringify([r.server, r.version, tool]);

  // The audit trail's authority is the Gateway's `decided` event. These two must not fail a turn.
  async function sideEffect(what, fn) {
    try {
      if (fn) await fn();
    } catch (err) {
      console.warn(`hitl: ${what} failed:`, String((err && err.message) || err));
    }
  }

  /**
   * @param {object} req aura.rpc.mcp.tool request
   * @param {{tool_call_id?: string, agent?: string, approval_required?: boolean, schema?: object}} info
   * @param {object|null} resolved kind=mcp resolve response, null when the call failed
   * @param {(req: object) => Promise<any>} send
   */
  async function run(req, info, resolved, send) {
    if (enforce === 'off') return send(req);
    if (enforce === 'on') {
      // Only a decision taken below may put a proof on the request.
      delete req.approval;
      if (resolved && resolved.type === 'control.resolve.error') return refuse(String(resolved.error || 'resolve_failed'));
    }
    // mcp_invoke names the call by these in its own refusal event (§6).
    req.run_id = task.run_id;
    req.tool_call_id = info.tool_call_id;
    if (req.action === 'list') return list(req, resolved, send);

    const policy = policyFor(resolved, req.tool);
    const wanted = Boolean(info.approval_required) || tightened(o.cfgTools, req);
    const mode = policy && policy.mode === 'auto' && wanted ? 'required' : policy && policy.mode;
    if (enforce === 'shadow') {
      if (mode && mode !== 'auto') await shadow(req, info, policy, mode);
      return send(req);
    }
    if (!policy) return refuse('approval_policy_unavailable');
    if (mode === 'deny') return refuse('tool_denied_by_policy');
    if (mode === 'auto') return send(req);
    return ask(req, info, policy, send);
  }

  async function list(req, resolved, send) {
    if (enforce === 'on' && !policyFor(resolved, '*')) return refuse('approval_policy_unavailable');
    const out = await send(req);
    if (!out || !Array.isArray(out.tools)) return out;
    for (const t of out.tools) if (t && t.name) schemas.set(schemaKey(req, t.name), t.inputSchema);
    if (enforce !== 'on') return out;
    return { ...out, tools: out.tools.filter((t) => !t || policyFor(resolved, t.name).mode !== 'deny') };
  }

  const describe = (req, info, policy, id, hash) => ({
    interrupt_id: id,
    run_id: task.run_id,
    tool_call_id: info.tool_call_id || id,
    server: req.server,
    version: req.version,
    tool: req.tool,
    risk: policy.risk || 'medium',
    agent: info.agent || task.agent,
    args_sha256: hash,
    principal_id: task.principal.id,
  });

  const event = (type, detail) => hitlEvent(type, task.principal.tenant_id, detail);

  async function shadow(req, info, policy, mode) {
    await sideEffect('shadow event', () => {
      const detail = describe(req, info, policy, uuidv7(), argsSha256(req.arguments || {}));
      return o.publishEvent && o.publishEvent(event(EVENT_REQUESTED, { ...detail, mode, enforce, interactive: Boolean(o.stream && o.runControl) }));
    });
  }

  async function ask(req, info, policy, send) {
    const { runControl } = o;
    if (!o.stream || !runControl) return refuse('approval_required_noninteractive');
    const args = req.arguments && typeof req.arguments === 'object' ? req.arguments : {};
    if (Buffer.byteLength(JSON.stringify(args)) > MAX_ARGS_BYTES) return refuse('approval_args_too_large');
    const left = o.startedAt + (o.functionTimeoutMs || FUNCTION_TIMEOUT_MS) - RESERVE_MS - Date.now();
    const waitMs = Math.min((Number(policy.timeout_s) || 60) * 1000, left);
    if (waitMs < (o.minWaitMs ?? MIN_WAIT_MS)) return refuse('hitl_timeout');

    const id = uuidv7();
    const detail = describe(req, info, policy, id, argsSha256(args));
    const schema = info.schema || schemas.get(schemaKey(req, req.tool));
    const expiresAt = new Date(Date.now() + waitMs).toISOString();
    // Listen before asking: the answer can be faster than the next line.
    const answered = runControl.waitHitl(id, waitMs + (o.graceMs ?? GRACE_MS));
    answered.catch(() => {});
    await sideEffect('requested event', () => o.publishEvent && o.publishEvent(event(EVENT_REQUESTED, detail)));
    await sideEffect('interrupt checkpoint', () => o.saveInterrupt && o.saveInterrupt({ ...detail, expires_at: expiresAt }));
    await o.publishStream(task.run_id, {
      type: 'CUSTOM',
      name: 'hitl.request',
      value: {
        id,
        interrupt_id: id,
        reason: 'tool_call',
        toolCallId: detail.tool_call_id,
        message: `${req.server}.${req.tool} 실행을 승인하시겠습니까?`,
        expiresAt,
        responseSchema: {
          type: 'object',
          required: ['decision'],
          properties: {
            decision: { enum: schema ? ['approve', 'edit', 'reject'] : ['approve', 'reject'] },
            ...(schema ? { args: schema } : {}),
            comment: { type: 'string' },
          },
        },
        metadata: {
          server: req.server,
          version: req.version,
          tool: req.tool,
          risk: detail.risk,
          agent: detail.agent,
          args,
          // Without the tool's schema an edit could not be checked.
          editable: Boolean(schema),
        },
      },
    });

    const settle = (decision, hash = detail.args_sha256) =>
      o.publishStream(task.run_id, {
        type: 'CUSTOM',
        name: 'hitl.resolved',
        value: {
          interrupt_id: id,
          toolCallId: detail.tool_call_id,
          server: req.server,
          version: req.version,
          tool: req.tool,
          decision,
          args_sha256: hash,
        },
      });

    let msg;
    try {
      msg = await answered;
    } catch (err) {
      const reason = err && err.code === 'cancelled' ? 'cancelled' : 'timeout';
      await sideEffect('expired event', () => o.publishEvent && o.publishEvent(event(EVENT_EXPIRED, { ...detail, reason })));
      if (reason === 'cancelled') throw err;
      await settle('expired');
      return refuse('hitl_timeout');
    }

    const answer = (msg && msg.payload) || {};
    const comment = typeof answer.comment === 'string' && answer.comment ? { comment: answer.comment } : {};
    if (answer.decision === 'reject') {
      await settle('rejected');
      return refuse('rejected_by_human', comment);
    }
    if ((answer.decision !== 'approve' && answer.decision !== 'edit') || typeof msg.approval !== 'string') {
      await settle('rejected');
      return refuse('approval_invalid');
    }
    if (answer.decision === 'approve') {
      await settle('approved');
      return send({ ...req, arguments: args, approval: msg.approval });
    }
    const edited = answer.args;
    if (typeOf(edited) !== 'object' || !schema || !schemaAccepts(schema, edited)) {
      await settle('rejected');
      return refuse('approval_args_invalid');
    }
    await settle('edited', argsSha256(edited));
    const out = await send({ ...req, arguments: edited, approval: msg.approval });
    // The model asked for something else: tell it what really ran.
    const note = { edited_by_human: { arguments: edited, ...comment } };
    return typeOf(out) === 'object' ? { ...out, ...note } : { result: out, ...note };
  }

  return { enforce, run };
}

module.exports = { createToolGate, tightened, schemaAccepts, MAX_ARGS_BYTES };
