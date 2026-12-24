/**
 * Run control uplink (aura.control.<run_id>) — cancel / HITL / tool_result / a2ui.action.
 */

function buildControlSubject(runId) {
  if (!runId || /[*>.]/.test(runId)) {
    throw new Error('run_id_invalid');
  }
  return `aura.control.${runId}`;
}

class RunControl {
  constructor() {
    this.cancelled = false;
    this._abort = new AbortController();
    this.toolResults = new Map();
    this.a2uiActions = [];
    this._hitl = new Map();
    this._toolWait = new Map();
    this._a2uiWait = new Map();
  }

  apply(msg) {
    if (!msg || typeof msg !== 'object') return 'ignored';
    const t = msg.type;
    if (t === 'cancel') {
      this.cancelled = true;
      this._abort.abort();
      for (const map of [this._hitl, this._toolWait, this._a2uiWait]) {
        for (const [, entry] of map) {
          entry.reject(Object.assign(new Error('cancelled'), { code: 'cancelled' }));
        }
        map.clear();
      }
      return 'cancel';
    }
    if (t === 'hitl.resume') {
      const id = String(msg.interrupt_id || '');
      if (!id) return 'ignored';
      const entry = this._hitl.get(id);
      if (entry) {
        this._hitl.delete(id);
        entry.resolve(msg);
      }
      return 'hitl.resume';
    }
    if (t === 'tool_result') {
      const id = String(msg.toolCallId || msg.tool_call_id || '');
      if (!id) return 'ignored';
      this.toolResults.set(id, msg.result);
      const entry = this._toolWait.get(id);
      if (entry) {
        this._toolWait.delete(id);
        entry.resolve(msg);
      }
      return 'tool_result';
    }
    if (t === 'a2ui.action') {
      this.a2uiActions.push(msg);
      const surfaceId = String(msg.surfaceId || msg.surface_id || '');
      if (surfaceId) {
        const entry = this._a2uiWait.get(surfaceId);
        if (entry) {
          this._a2uiWait.delete(surfaceId);
          entry.resolve(msg);
        }
      }
      // Also wake waiters keyed as '*'
      const any = this._a2uiWait.get('*');
      if (any) {
        this._a2uiWait.delete('*');
        any.resolve(msg);
      }
      return 'a2ui.action';
    }
    return 'ignored';
  }

  /** Aborted on cancel: for work that is waiting on something else, such as an LLM call. */
  get signal() {
    return this._abort.signal;
  }

  raiseIfCancelled() {
    if (this.cancelled) {
      const err = new Error('cancelled');
      err.code = 'cancelled';
      throw err;
    }
  }

  _waitMap(map, key, timeoutMs, timeoutCode) {
    if (this.cancelled) {
      return Promise.reject(Object.assign(new Error('cancelled'), { code: 'cancelled' }));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        map.delete(key);
        reject(Object.assign(new Error(timeoutCode), { code: timeoutCode }));
      }, timeoutMs);
      map.set(key, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });
  }

  waitHitl(interruptId, timeoutMs = 120000) {
    return this._waitMap(this._hitl, interruptId, timeoutMs, 'hitl_timeout');
  }

  waitToolResult(toolCallId, timeoutMs = 120000) {
    if (this.toolResults.has(toolCallId)) {
      return Promise.resolve({
        type: 'tool_result',
        toolCallId,
        result: this.toolResults.get(toolCallId),
      });
    }
    return this._waitMap(this._toolWait, toolCallId, timeoutMs, 'tool_result_timeout');
  }

  waitA2uiAction(surfaceId, timeoutMs = 120000) {
    const key = surfaceId || '*';
    const pending = this.a2uiActions.find(
      (a) => !surfaceId || String(a.surfaceId || a.surface_id || '') === String(surfaceId),
    );
    if (pending) return Promise.resolve(pending);
    return this._waitMap(this._a2uiWait, key, timeoutMs, 'a2ui_action_timeout');
  }
}

/**
 * subscribe(subject) -> async iterable of control messages.
 */
const ABORTED = Symbol('aborted');

async function pumpControl({ runId, subscribe, control, signal }) {
  const subject = buildControlSubject(runId);
  const it = subscribe(subject, { signal })[Symbol.asyncIterator]();
  // Abort must end the pump even when no control message ever arrives
  // (idle NATS subscription would otherwise block turn end forever).
  const aborted = new Promise((resolve) => {
    if (!signal) return;
    if (signal.aborted) resolve(ABORTED);
    else signal.addEventListener('abort', () => resolve(ABORTED), { once: true });
  });
  try {
    for (;;) {
      if (signal && signal.aborted) break;
      const step = await Promise.race([it.next(), aborted]);
      if (step === ABORTED || step.done) break;
      const msg = step.value;
      const action = control.apply(msg && typeof msg === 'object' ? msg : {});
      if (action === 'cancel') break;
    }
  } finally {
    // Do not await: return() on a generator suspended in await queues behind next().
    // Subscribers end their source on signal (see nats-deps subscribeControl).
    if (typeof it.return === 'function') Promise.resolve(it.return()).catch(() => {});
  }
}

module.exports = {
  buildControlSubject,
  RunControl,
  pumpControl,
};
