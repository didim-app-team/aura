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

/**
 * aura.rpc.mcp.tool reply → what the agent works with.
 * mcp-invoke answers an envelope: `mcp.invoke.done { payload: {tools|result,…} }` or
 * `mcp.invoke.error { error, inputs? }` (Node RPC has no `ok`; Python adds `ok:false`).
 * done → payload · error → `{ ok:false, error, inputs? }` · anything else unchanged.
 */
function mcpReply(out) {
  if (!out || typeof out !== 'object' || Array.isArray(out)) return out;
  const body = out.payload && typeof out.payload === 'object' ? out.payload : null;
  const failed =
    out.type === 'mcp.invoke.error' || out.ok === false || (body && body.ok === false && body.error);
  if (failed) {
    const src = out.error ? out : body || out;
    const reply = { ok: false, error: String(src.error || 'tool_error') };
    const inputs = out.inputs || (body && body.inputs);
    if (Array.isArray(inputs)) reply.inputs = inputs;
    return reply;
  }
  if (out.type === 'mcp.invoke.done' && body) return body;
  return out;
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

module.exports = { mcpReply, toolCallFrames, toolResultContent, TOOL_RESULT_MAX_CHARS };
