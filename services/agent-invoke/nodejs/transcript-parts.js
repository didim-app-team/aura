'use strict';

/**
 * Turn transcript parts for Chat History (chat-history-memory.md «조각»).
 * Consumes the AG-UI events this handler publishes (outside any bundle) and reduces
 * them to the same part shapes the Chat UI renders live: text · tool-call · a2ui · hitl (the decision only).
 * A2UI keeps the original messages in order so the UI re-renders the same surface.
 */

const FIELD_MAX_CHARS = 8 * 1024;
const PARTS_MAX_BYTES = 256 * 1024;

function capText(v) {
  const s = typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v);
  if (s.length <= FIELD_MAX_CHARS) return { text: s, truncated: false };
  return { text: s.slice(0, FIELD_MAX_CHARS), truncated: true };
}

function a2uiMessagesOf(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    if (Array.isArray(value.messages)) return value.messages;
    if (value.agentToRenderer && typeof value.agentToRenderer === 'object') {
      return a2uiMessagesOf(value.agentToRenderer);
    }
    return [value];
  }
  return [];
}

function createTranscriptCollector() {
  /** @type {Array<Record<string, any>>} */
  const parts = [];
  const textById = new Map(); // messageId -> part
  const toolById = new Map(); // toolCallId -> part

  function textPart(messageId) {
    if (messageId && textById.has(messageId)) return textById.get(messageId);
    const last = parts[parts.length - 1];
    if (!messageId && last && last.type === 'text' && !last._id) return last;
    const p = { type: 'text', text: '', _id: messageId || undefined };
    parts.push(p);
    if (messageId) textById.set(messageId, p);
    return p;
  }

  function consume(event) {
    if (!event || typeof event !== 'object') return;
    const t = String(event.type || '');
    if (t === 'TEXT_MESSAGE_START') {
      textPart(String(event.messageId || '').trim());
    } else if (t === 'TEXT_MESSAGE_CONTENT') {
      const p = textPart(String(event.messageId || '').trim());
      p.text += String(event.delta == null ? '' : event.delta);
    } else if (t === 'TOOL_CALL_START') {
      const id = String(event.toolCallId || '');
      const p = {
        type: 'tool-call',
        toolCallId: id,
        toolName: String(event.toolCallName || 'tool'),
        argsText: '',
        status: 'complete',
      };
      parts.push(p);
      if (id) toolById.set(id, p);
    } else if (t === 'TOOL_CALL_ARGS') {
      const p = toolById.get(String(event.toolCallId || ''));
      if (p) p.argsText += String(event.delta == null ? event.args || '' : event.delta);
    } else if (t === 'TOOL_CALL_RESULT') {
      const p = toolById.get(String(event.toolCallId || ''));
      if (p) {
        p.result = event.content;
        if (event.error != null) p.status = 'error';
      }
    } else if (t === 'CUSTOM' && event.name === 'hitl.resolved') {
      const v = event.value || {};
      parts.push({
        type: 'hitl',
        interruptId: String(v.interrupt_id || ''),
        toolCallId: String(v.toolCallId || ''),
        server: String(v.server || ''),
        toolName: String(v.tool || ''),
        decision: String(v.decision || ''),
        argsHash: String(v.args_sha256 || '').slice(0, 8),
      });
    } else if (t === 'CUSTOM' && event.name === 'tools.unavailable') {
      parts.push({ type: 'tools-unavailable', servers: ((event.value || {}).servers || []).map(String) });
    } else if (t === 'CUSTOM' && event.name === 'answer.truncated') {
      parts.push({ type: 'answer-truncated', toolCall: (event.value || {}).tool_call === true });
    } else if (t === 'CUSTOM' && event.name === 'answer.sources') {
      const v = event.value || {};
      parts.push({ type: 'answer-sources', web: v.web, internal: v.internal, sources: Array.isArray(v.sources) ? v.sources : [] });
    } else if (t === 'CUSTOM' && event.name === 'a2ui') {
      const msgs = a2uiMessagesOf(event.value);
      if (msgs.length === 0) return;
      // One a2ui part per turn, like the live reducer (surfaces accumulate).
      let p = parts.find((x) => x.type === 'a2ui');
      if (!p) {
        p = { type: 'a2ui', messages: [] };
        parts.push(p);
      }
      p.messages.push(...msgs);
    }
  }

  /** Serializable parts (empty text dropped, big fields capped). */
  function snapshot() {
    const out = [];
    for (const p of parts) {
      if (p.type === 'text') {
        if (p.text) out.push({ type: 'text', text: p.text });
      } else if (p.type === 'tool-call') {
        const args = capText(p.argsText);
        // Small results keep their JSON shape (rendered like live); long ones become capped text.
        const res = p.result === undefined ? null : capText(p.result);
        const result = res && !res.truncated ? p.result : res ? res.text : undefined;
        out.push({
          type: 'tool-call',
          toolCallId: p.toolCallId,
          toolName: p.toolName,
          argsText: args.text,
          ...(result !== undefined ? { result } : {}),
          status: p.status,
          ...(args.truncated || (res && res.truncated) ? { truncated: true } : {}),
        });
      } else if (p.type === 'a2ui') {
        out.push({ type: 'a2ui', messages: p.messages });
      } else if (['hitl', 'tools-unavailable', 'answer-truncated', 'answer-sources'].includes(p.type)) {
        out.push({ ...p });
      }
    }
    if (Buffer.byteLength(JSON.stringify(out)) <= PARTS_MAX_BYTES) return out;
    // Too big for PG: keep text and the bounded sources, drop tool/a2ui bodies (content_ref = follow-up).
    return out.map((p) => {
      if (p.type === 'a2ui') return { type: 'a2ui', messages: [], omitted: true };
      if (p.type === 'tool-call') {
        return {
          type: 'tool-call',
          toolCallId: p.toolCallId,
          toolName: p.toolName,
          argsText: '',
          status: p.status,
          omitted: true,
        };
      }
      return p;
    });
  }

  return { consume, snapshot };
}

module.exports = {
  createTranscriptCollector,
  FIELD_MAX_CHARS,
  PARTS_MAX_BYTES,
};
