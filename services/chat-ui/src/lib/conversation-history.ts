import type { AgUiContentPart } from './ag-ui-client';

/** Prior turns sent per invoke; agents cap again (12 messages · 6000 chars). */
export const HISTORY_MAX_PRIOR = 12;

export type WireMessage = { role: 'user' | 'assistant'; content: string };

type ThreadMessage = { role: 'user' | 'assistant'; content: AgUiContentPart[] };

function textOf(parts: AgUiContentPart[]): string {
  return parts
    .map((p) => (p.type === 'text' ? p.text : ''))
    .join('')
    .trim();
}

/**
 * AG-UI `RunAgentInput.messages` for invoke: prior text turns of this thread
 * + the current user input. Agents use it as LLM conversation history
 * (deploy/docs/chat-ui.md «대화 이력»).
 */
export function buildInvokeMessages(
  thread: ThreadMessage[],
  currentText: string,
): WireMessage[] {
  const prior: WireMessage[] = [];
  for (const m of thread) {
    const t = textOf(m.content);
    if (t) prior.push({ role: m.role, content: t });
  }
  const out = prior.slice(-HISTORY_MAX_PRIOR);
  const cur = currentText.trim();
  if (cur) out.push({ role: 'user', content: cur });
  return out;
}
