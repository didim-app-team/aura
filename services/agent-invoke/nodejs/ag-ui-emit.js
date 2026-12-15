'use strict';

/**
 * AG-UI B+ publisher — aura.stream payload = AG-UI events + monotonic seq.
 * Accepts legacy Aura frames at the call site and converts them (wire has no Aura types).
 */

const AG_UI_TYPES = new Set([
  'RUN_STARTED',
  'RUN_FINISHED',
  'RUN_ERROR',
  'TEXT_MESSAGE_START',
  'TEXT_MESSAGE_CONTENT',
  'TEXT_MESSAGE_END',
  'TOOL_CALL_START',
  'TOOL_CALL_ARGS',
  'TOOL_CALL_END',
  'TOOL_CALL_RESULT',
  'STATE_SNAPSHOT',
  'CUSTOM',
  'RAW',
]);

function isAgUiEvent(frame) {
  return !!(frame && typeof frame === 'object' && AG_UI_TYPES.has(String(frame.type || '')));
}

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * @param {(runId: string, event: object) => Promise<void>} rawPublish
 * @param {{ runId?: string, sessionId?: string, agent?: string, version?: string }} meta
 */
function createAgUiPublisher(rawPublish, meta) {
  const m = meta || {};
  let seq = 0;
  let messageId = null;
  let textOpen = false;
  const toolOpen = new Map(); // toolCallId -> name

  async function emit(event) {
    seq += 1;
    const out = { ...event, seq };
    const runId = m.runId || event.runId;
    await rawPublish(runId, out);
    return out;
  }

  async function closeTextIfOpen() {
    if (!textOpen || !messageId) return;
    await emit({ type: 'TEXT_MESSAGE_END', messageId });
    textOpen = false;
  }

  async function ensureTextOpen(preferredId) {
    if (textOpen && messageId) return messageId;
    messageId = preferredId || newId('msg');
    await emit({
      type: 'TEXT_MESSAGE_START',
      messageId,
      role: 'assistant',
    });
    textOpen = true;
    return messageId;
  }

  /**
   * Publish AG-UI or convert legacy Aura frame.
   */
  async function publish(runId, frame) {
    if (!frame || typeof frame !== 'object') return null;
    if (m.runId == null) m.runId = runId;

    if (isAgUiEvent(frame)) {
      if (frame.type === 'TEXT_MESSAGE_START') {
        messageId = frame.messageId || messageId || newId('msg');
        textOpen = true;
      }
      if (frame.type === 'TEXT_MESSAGE_END') textOpen = false;
      if (frame.type === 'RUN_FINISHED' || frame.type === 'RUN_ERROR') {
        await closeTextIfOpen();
      }
      return emit({ ...frame });
    }

    const t = String(frame.type || '');
    switch (t) {
      case 'run.started':
        return emit({
          type: 'RUN_STARTED',
          runId: runId || frame.run_id || m.runId,
          threadId: frame.session_id || m.sessionId || null,
          agent: frame.agent || m.agent || null,
          version: frame.version || m.version || null,
        });
      case 'token': {
        const mid = await ensureTextOpen(frame.message_id);
        return emit({
          type: 'TEXT_MESSAGE_CONTENT',
          messageId: mid,
          delta: String(frame.text || ''),
        });
      }
      case 'tool.started': {
        await closeTextIfOpen();
        const toolCallId = frame.tool_call_id || frame.toolCallId || newId('call');
        const toolCallName = frame.tool || frame.toolCallName || 'tool';
        toolOpen.set(toolCallId, toolCallName);
        const events = [];
        events.push(
          await emit({
            type: 'TOOL_CALL_START',
            toolCallId,
            toolCallName,
            parentMessageId: messageId || undefined,
          }),
        );
        if (frame.args != null || frame.arguments != null) {
          const args = frame.args != null ? frame.args : frame.arguments;
          const delta = typeof args === 'string' ? args : JSON.stringify(args);
          events.push(
            await emit({
              type: 'TOOL_CALL_ARGS',
              toolCallId,
              delta,
            }),
          );
        }
        return events[events.length - 1];
      }
      case 'tool.finished': {
        const toolCallId =
          frame.tool_call_id || frame.toolCallId || [...toolOpen.keys()].pop() || 'call-unknown';
        toolOpen.delete(toolCallId);
        await emit({ type: 'TOOL_CALL_END', toolCallId });
        if (frame.summary != null || frame.result != null) {
          return emit({
            type: 'TOOL_CALL_RESULT',
            toolCallId,
            content: frame.result != null ? frame.result : frame.summary,
            ...(frame.error != null ? { error: frame.error } : {}),
          });
        }
        return null;
      }
      case 'hitl.request':
        await closeTextIfOpen();
        return emit({
          type: 'CUSTOM',
          name: 'hitl.request',
          value: {
            interrupt_id: frame.interrupt_id,
            payload: frame.payload,
          },
        });
      case 'a2ui':
        await closeTextIfOpen();
        return emit({
          type: 'CUSTOM',
          name: 'a2ui',
          value: frame.messages != null ? { messages: frame.messages } : frame.payload || frame,
        });
      case 'state.snapshot':
        return emit({
          type: 'STATE_SNAPSHOT',
          snapshot: frame.state != null ? frame.state : frame.snapshot,
        });
      case 'error':
        await closeTextIfOpen();
        return emit({
          type: 'RUN_ERROR',
          message: frame.message || 'error',
          code: frame.code || undefined,
        });
      case 'run.completed':
        await closeTextIfOpen();
        return emit({
          type: 'RUN_FINISHED',
          runId: runId || m.runId,
          threadId: m.sessionId || null,
        });
      default:
        return emit({ type: 'RAW', event: frame });
    }
  }

  return {
    publish,
    emit,
    closeTextIfOpen,
    getSeq: () => seq,
    isAgUiEvent,
  };
}

module.exports = {
  AG_UI_TYPES,
  isAgUiEvent,
  createAgUiPublisher,
  newId,
};
