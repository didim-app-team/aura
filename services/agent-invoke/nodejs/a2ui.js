'use strict';

/** Allowed A2UI component catalog (Chat UI parity). */
const DEFAULT_A2UI_CATALOG = Object.freeze([
  'Text',
  'Button',
  'TextField',
  'Column',
  'Row',
  'Card',
  'Image',
]);

/**
 * Validate A2UI messages; reject unknown components.
 * @returns {{ ok: true, messages: object[] } | { ok: false, error: string, rejected: string[] }}
 */
function validateA2uiMessages(messages, catalog = DEFAULT_A2UI_CATALOG) {
  if (!Array.isArray(messages)) {
    return { ok: false, error: 'a2ui_messages_required', rejected: [] };
  }
  const allow = new Set(catalog);
  const rejected = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const comps =
      (msg.createSurface && msg.createSurface.components) ||
      (msg.updateComponents && msg.updateComponents.components) ||
      [];
    for (const c of comps) {
      const name = c && c.component;
      if (!name || !allow.has(name)) {
        rejected.push(name || '(missing)');
      }
    }
  }
  if (rejected.length) {
    return { ok: false, error: 'a2ui_catalog_rejected', rejected };
  }
  return { ok: true, messages };
}

/**
 * Publish validated A2UI frame on aura.stream (edge payload).
 */
async function emitA2ui(ctx, messages, catalog) {
  const v = validateA2uiMessages(messages, catalog);
  if (!v.ok) {
    const err = new Error(v.error);
    err.code = v.error;
    err.rejected = v.rejected;
    throw err;
  }
  if (!ctx || typeof ctx.publishStream !== 'function' || !ctx.run_id) {
    throw Object.assign(new Error('publish_stream_required'), {
      code: 'publish_stream_required',
    });
  }
  if (ctx.runControl) ctx.runControl.raiseIfCancelled();
  await ctx.publishStream(ctx.run_id, {
    type: 'a2ui',
    messages: v.messages,
  });
  return { ok: true, count: v.messages.length };
}

/**
 * Emit UI then optionally wait for a2ui.action.
 */
async function emitA2uiAndWait(ctx, messages, opts) {
  const o = opts || {};
  await emitA2ui(ctx, messages, o.catalog);
  if (!o.wait) return { ok: true, waited: false };
  if (!ctx.runControl || typeof ctx.runControl.waitA2uiAction !== 'function') {
    throw Object.assign(new Error('run_control_required'), { code: 'run_control_required' });
  }
  const action = await ctx.runControl.waitA2uiAction(
    o.surfaceId || null,
    o.timeoutMs || 120000,
  );
  return { ok: true, waited: true, action };
}

module.exports = {
  DEFAULT_A2UI_CATALOG,
  validateA2uiMessages,
  emitA2ui,
  emitA2uiAndWait,
};
