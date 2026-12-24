'use strict';

/**
 * What a failed run says on aura.stream (it reaches the browser): a code, never the error itself.
 * The Chat turns codes into sentences (chat-ui lib/run-error.ts). Python parity: run_errors.py.
 */

const CODE = /^[a-z][a-z0-9_]{2,63}$/;

function runErrorCode(err) {
  if (!err) return 'agent_failed';
  if (err.name === 'GraphRecursionError') return 'agent_step_limit';
  return [err.code, err.message].find((v) => typeof v === 'string' && CODE.test(v)) || 'agent_failed';
}

/** An LLM call that gave no usable answer. `detail` is for the log only. */
class LlmError extends Error {
  constructor(code, detail) {
    super(code);
    this.name = 'LlmError';
    this.code = code;
    this.status = 502;
    this.detail = detail;
  }
}

function llmErrorCode(status, error) {
  if (error === 'stream_interrupted') return 'llm_stream_interrupted';
  if (status === 429) return 'llm_rate_limited';
  if (status === 402) return 'llm_budget_exceeded';
  if (status >= 400 && status < 500 && status !== 408) return 'llm_request_rejected';
  return 'llm_unavailable';
}

/** Log line for the operator: the code the user saw and what really happened. */
function logRunError(runId, err) {
  const detail = err && err.detail !== undefined ? ` ${JSON.stringify(err.detail)}` : '';
  console.error(`agent-invoke: run ${runId} failed: ${String((err && err.message) || err)}${detail}`.slice(0, 1000));
}

module.exports = { LlmError, llmErrorCode, logRunError, runErrorCode };
