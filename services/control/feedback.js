'use strict';

/**
 * control_chat_feedback SoR (chat-feedback.md).
 */

const { withTenantTx } = require('./tenant-tx');

/**
 * @param {{ query: Function }} client
 * @param {string} tenantId
 * @param {string} principalId
 * @param {string} sessionId
 */
async function listFeedback(client, tenantId, principalId, sessionId) {
  const pid = requirePrincipal(principalId);
  if (pid.error) return pid.error;
  const sid = sessionId != null ? String(sessionId).trim() : '';
  if (!sid) return { status: 400, body: { error: 'session_id_required' } };

  const rows = await withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `SELECT message_id, rating, run_id, agent_name, agent_version, updated_at
         FROM control_chat_feedback
        WHERE tenant_id = $1::uuid AND principal_id = $2 AND session_id = $3
        ORDER BY updated_at DESC`,
      [tenantId, pid.value, sid]
    );
    return res.rows || [];
  });
  return { status: 200, body: { feedback: rows } };
}

/**
 * @param {{ query: Function }} client
 * @param {string} tenantId
 * @param {string} principalId
 * @param {object} body
 */
async function upsertFeedback(client, tenantId, principalId, body) {
  const pid = requirePrincipal(principalId);
  if (pid.error) return pid.error;
  const sessionId = body && body.session_id != null ? String(body.session_id).trim() : '';
  const messageId = body && body.message_id != null ? String(body.message_id).trim() : '';
  const rating = body && body.rating != null ? String(body.rating).trim() : '';
  if (!sessionId) return { status: 400, body: { error: 'session_id_required' } };
  if (!messageId) return { status: 400, body: { error: 'message_id_required' } };
  if (rating !== 'up' && rating !== 'down') {
    return { status: 400, body: { error: 'rating_invalid' } };
  }
  const runId = body && body.run_id != null ? String(body.run_id) : null;
  const agentName = body && body.agent_name != null ? String(body.agent_name) : null;
  const agentVersion = body && body.agent_version != null ? String(body.agent_version) : null;

  const row = await withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `INSERT INTO control_chat_feedback
         (tenant_id, principal_id, session_id, message_id, run_id, agent_name, agent_version, rating)
       VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (tenant_id, principal_id, message_id) DO UPDATE
         SET rating = EXCLUDED.rating,
             run_id = COALESCE(EXCLUDED.run_id, control_chat_feedback.run_id),
             agent_name = COALESCE(EXCLUDED.agent_name, control_chat_feedback.agent_name),
             agent_version = COALESCE(EXCLUDED.agent_version, control_chat_feedback.agent_version),
             session_id = EXCLUDED.session_id,
             updated_at = now()
       RETURNING message_id, rating, session_id, updated_at`,
      [tenantId, pid.value, sessionId, messageId, runId, agentName, agentVersion, rating]
    );
    await c.query(
      `INSERT INTO control_audit (tenant_id, actor, action, resource_type, resource_id, reason)
       VALUES ($1::uuid, $2, $3, $4, $5, $6)`,
      [tenantId, pid.value, 'feedback.upsert', 'control_chat_feedback', messageId, rating]
    );
    return res.rows[0];
  });
  return { status: 200, body: { feedback: row } };
}

/**
 * @param {{ query: Function }} client
 * @param {string} tenantId
 * @param {string} principalId
 * @param {string} messageId
 */
async function clearFeedback(client, tenantId, principalId, messageId) {
  const pid = requirePrincipal(principalId);
  if (pid.error) return pid.error;
  const mid = messageId != null ? String(messageId).trim() : '';
  if (!mid) return { status: 400, body: { error: 'message_id_required' } };

  await withTenantTx(client, tenantId, async (c) => {
    await c.query(
      `DELETE FROM control_chat_feedback
        WHERE tenant_id = $1::uuid AND principal_id = $2 AND message_id = $3`,
      [tenantId, pid.value, mid]
    );
    await c.query(
      `INSERT INTO control_audit (tenant_id, actor, action, resource_type, resource_id, reason)
       VALUES ($1::uuid, $2, $3, $4, $5, $6)`,
      [tenantId, pid.value, 'feedback.clear', 'control_chat_feedback', mid, null]
    );
  });
  return { status: 200, body: { cleared: true, message_id: mid } };
}

function requirePrincipal(principalId) {
  const value = principalId != null ? String(principalId).trim() : '';
  if (!value) {
    return { error: { status: 400, body: { error: 'principal_id_required' } } };
  }
  return { value };
}

module.exports = {
  listFeedback,
  upsertFeedback,
  clearFeedback,
};
