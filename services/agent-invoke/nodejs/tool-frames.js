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

module.exports = { toolCallFrames, toolResultContent, TOOL_RESULT_MAX_CHARS };
