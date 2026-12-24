'use strict';

/** MCP tool stream frames → AG-UI TOOL_CALL_* (paired id · args · capped result). */

const crypto = require('crypto');

const TOOL_RESULT_MAX_CHARS = 4000;

function toolResultContent(out) {
  let text;
  if (typeof out === 'string') text = out;
  else {
    try {
      text = JSON.stringify(out === undefined ? null : out);
    } catch {
      text = String(out);
    }
  }
  return text.length > TOOL_RESULT_MAX_CHARS ? `${text.slice(0, TOOL_RESULT_MAX_CHARS)}…` : text;
}

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/**
 * aura.rpc.mcp.tool reply → what the agent works with.
 * mcp-invoke answers `mcp.tool.done {tools|result}` (RPC), `mcp.invoke.done {payload}` or
 * `*.error {error, inputs?}`; without an answer from it, the reply is the bridge's or the Fission router's.
 * done → payload · any failure → `{ ok:false, error, inputs?, result? }` · anything else unchanged.
 * A tool may also fail inside a successful reply: `result.ok === false`, or MCP's own `result.isError`.
 */
function mcpReply(out) {
  if (!isObject(out)) return out;
  if (!out.type && typeof out.component === 'string' && typeof out.reason === 'string') {
    return { ok: false, error: 'tool_unavailable' };
  }
  const body = isObject(out.payload) ? out.payload : null;
  const result = isObject((body || out).result) ? (body || out).result : null;
  const resultFailed = Boolean(result) && (result.ok === false || result.isError === true);
  const failed =
    /\.error$/.test(String(out.type || '')) || out.ok === false || (body && body.ok === false && body.error) || resultFailed;
  if (failed) {
    const error = [out, body, result].map((o) => o && o.error).find(Boolean) || 'tool_error';
    const reply = { ok: false, error: typeof error === 'string' ? error : JSON.stringify(error) };
    const inputs = out.inputs || (body && body.inputs);
    if (Array.isArray(inputs)) reply.inputs = inputs;
    if (resultFailed) reply.result = result;
    return reply;
  }
  if (out.type === 'mcp.invoke.done' && body) return body;
  return out;
}

/** No reply at all: the same shape as a refused call, so that the run goes on and the model hears of it. */
function mcpCallFailure(err) {
  const code = String((err && err.code) || '');
  if (code === 'TIMEOUT') return { ok: false, error: 'tool_timeout' };
  if (code === '503') return { ok: false, error: 'tool_unavailable' };
  return { ok: false, error: 'tool_call_failed' };
}

/**
 * The user's answer to an approval request (hitl-approval.md §4.3), not a fault: told as an error, the model
 * apologises for a failure or answers from memory. Wording was measured; Python parity: _not_approved.
 */
function notApproved(tool, out) {
  const declined = out.error === 'rejected_by_human';
  const [what, why] = declined
    ? ['they declined it', 'they declined it']
    : ['none came in time', 'it was not approved in time'];
  const next = declined && out.comment ? '. If they left a comment, act on it' : ', and that they can ask again';
  return (
    `TOOL CALL NOT RUN: "${tool}" needs the user's approval and ${what}, so there is no result and nothing changed. ` +
    `Start your answer by telling the user that it was not done because ${why}${next}. ` +
    'This is not an error. Do not answer the request from memory and do not make up data.'
  );
}

/** Tool output as the model reads it. A failure starts with a sentence: small models read `{"ok":false}` as data. */
function toolOutputForModel(tool, out) {
  if (typeof out === 'string') return out;
  const text = JSON.stringify(out === undefined ? null : out);
  if (!isObject(out) || out.ok !== false) return text;
  if (out.error === 'rejected_by_human' || out.error === 'hitl_timeout') return `${notApproved(tool, out)}\n${text}`;
  const unsure = out.error === 'tool_timeout'
    ? 'It may still have been carried out, so tell the user to check before trying again. '
    : '';
  return (
    `TOOL CALL FAILED: "${tool}" returned an error (${out.error || 'tool_error'}), not a result. ${unsure}` +
    `Tell the user that it failed and why. Do not say it worked, and do not make up its data.\n${text}`
  );
}

/** tool.started frame + finished(out) builder sharing one tool_call_id. */
function toolCallFrames(tool, server, args) {
  const callId = `call-${crypto.randomBytes(8).toString('hex')}`;
  const started = {
    type: 'tool.started',
    tool,
    server,
    tool_call_id: callId,
    args: args == null ? {} : args,
  };
  function finished(out) {
    const frame = {
      type: 'tool.finished',
      tool,
      server,
      tool_call_id: callId,
      result: toolResultContent(out),
    };
    if (out && typeof out === 'object' && out.ok === false) {
      frame.error = String(out.error || 'tool_error');
    }
    return frame;
  }
  return { started, finished };
}

module.exports = { mcpCallFailure, mcpReply, toolCallFrames, toolOutputForModel, toolResultContent, TOOL_RESULT_MAX_CHARS };
