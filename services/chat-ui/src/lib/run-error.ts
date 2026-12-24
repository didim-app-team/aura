/** Sentences for a run that did not finish. The raw error is never shown (agent-invoke run-errors.js has the codes). */
import type { AgUiContentPart } from './ag-ui-client';

const MAY_HAVE_RUN =
  '메일 발송 같은 작업은 이미 처리됐을 수 있으니, 다시 요청하기 전에 확인해 주세요.';
const GENERIC = '오류가 나서 답변을 만들지 못했습니다. 다시 시도해 주세요.';

const COPY = new Map([
  ['llm_unavailable', 'AI 모델에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.'],
  ['llm_stream_interrupted', 'AI 모델의 답변이 중간에 끊겼습니다. 다시 시도해 주세요.'],
  ['llm_invalid_response', 'AI 모델이 올바른 답변을 보내지 않았습니다. 다시 시도해 주세요.'],
  ['llm_rate_limited', '요청이 많아 지금은 답변할 수 없습니다. 잠시 후 다시 시도해 주세요.'],
  ['llm_budget_exceeded', 'AI 모델 사용 한도를 넘어 답변할 수 없습니다. 관리자에게 문의해 주세요.'],
  ['llm_request_rejected', 'AI 모델이 이 요청을 처리하지 못했습니다. 내용이나 첨부를 줄여 다시 시도해 주세요.'],
  ['agent_step_limit', '너무 많은 단계가 필요해 답변을 마치지 못했습니다. 요청을 나누어 다시 시도해 주세요.'],
  ['task_not_started', '지금은 요청을 실행할 수 없습니다. 잠시 후 다시 시도해 주세요.'],
  ['task_outcome_unknown', `응답을 받지 못해 결과를 알 수 없습니다. ${MAY_HAVE_RUN}`],
  ['run_lost', `실행 결과를 받지 못했습니다. ${MAY_HAVE_RUN}`],
  ['stream_broken', `연결이 끊겨 답변을 끝까지 받지 못했습니다. ${MAY_HAVE_RUN}`],
]);

/** End the message: no tool keeps running, and unless the run finished, the reason comes last. */
export function closeRun(content: AgUiContentPart[], ...error: unknown[]): AgUiContentPart[] {
  const open = content.some((p) => p.type === 'tool-call' && p.status === 'running');
  const closed = content.map((p) =>
    p.type === 'tool-call' && p.status === 'running' ? { ...p, status: 'stopped' as const } : p,
  );
  if (!error.length) return closed;
  if (error.includes('cancelled')) {
    const text = open ? '중단했습니다. 이미 시작된 도구 작업은 처리됐을 수 있습니다.' : '중단했습니다.';
    return [...closed, { type: 'notice', tone: 'info', text }];
  }
  const text = error.map((e) => COPY.get(String(e))).find(Boolean) ?? GENERIC;
  return [...closed, { type: 'notice', tone: 'error', text }];
}

/** The answer ended at the length limit of the model's output. What came before it stays. */
export function answerTruncated(toolCall: unknown): AgUiContentPart {
  const text =
    toolCall === true
      ? '도구에 보낼 내용이 중간에 끊겨 도구를 실행하지 않았습니다. 요청을 나누어 다시 시도해 주세요.'
      : '답변이 길어 중간에 끝났습니다.';
  return { type: 'notice', tone: 'info', text };
}

export function toolsUnavailable(servers: unknown): AgUiContentPart {
  const names = Array.isArray(servers) ? servers.map(String).join(', ') : '';
  return { type: 'notice', tone: 'info', text: `지금 연결할 수 없어 이 답변에 쓰지 못한 도구: ${names}` };
}
