'use strict';

/**
 * Tool approval events → control_audit (deploy/docs/hitl-approval.md §6).
 * AURA_EVENTS keeps them 90 days, control_audit keeps them for good. The row id is the event id,
 * so a redelivered event writes nothing.
 */

const { takeConnection } = require('./tenant-tx');

const DURABLE = 'aura_control_hitl_audit';
const STREAM = 'AURA_EVENTS';
const SUBJECTS = ['aura.events.agent.hitl.>', 'aura.events.mcp.tool.approval_denied'];
const DECISIONS = { approve: 'hitl.approved', edit: 'hitl.edited', reject: 'hitl.rejected' };

/** Ids, hashes and grades only: an unexpected field (an argument, a comment) must not reach the table. */
const DETAIL_KEYS = [
  'interrupt_id', 'server', 'version', 'tool', 'risk', 'agent', 'args_sha256', 'requested_args_sha256',
  'decision', 'comment_chars', 'reason', 'principal_id', 'mode', 'enforce', 'interactive',
];

/** @returns {object|null} control_audit row, null = not an approval event */
function auditRow(event) {
  const p = event && event.payload;
  if (!p || typeof p !== 'object' || !event.id || !event.tenant_id) return null;
  let action;
  let actor;
  switch (event.type) {
    case 'aura.events.agent.hitl.requested':
      action = 'hitl.requested';
      actor = p.principal_id;
      break;
    case 'aura.events.agent.hitl.decided':
      action = Object.hasOwn(DECISIONS, p.decision) ? DECISIONS[p.decision] : null;
      actor = p.decided_by;
      break;
    case 'aura.events.agent.hitl.expired':
      action = 'hitl.expired';
      actor = 'system';
      break;
    case 'aura.events.mcp.tool.approval_denied':
      action = 'hitl.bypass_denied';
      actor = p.principal_id;
      break;
    default:
      return null;
  }
  if (!action || !actor) return null;
  const detail = {};
  for (const k of DETAIL_KEYS) if (p[k] != null) detail[k] = p[k];
  return {
    id: event.id,
    at: event.occurred_at,
    tenant_id: event.tenant_id,
    actor: String(actor),
    action,
    resource_id: `${p.run_id || '-'}/${p.tool_call_id || '-'}`,
    reason: typeof p.reason === 'string' ? p.reason : null,
    detail,
  };
}

/** @param {import('pg').PoolClient} client one connection, not a pool: the tenant is set per transaction */
async function writeAudit(client, row) {
  await client.query('BEGIN');
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [row.tenant_id]);
    await client.query(
      `INSERT INTO control_audit (id, at, tenant_id, actor, action, resource_type, resource_id, reason, detail)
       VALUES ($1::uuid, $2::timestamptz, $3::uuid, $4, $5, 'tool_call', $6, $7, $8::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [row.id, row.at, row.tenant_id, row.actor, row.action, row.resource_id, row.reason, JSON.stringify(row.detail)],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

/** Data the table can never take (bad uuid, constraint): retrying does not help. */
const isPoison = (err) => /^2[23]/.test(String((err && err.code) || ''));

async function handleMessage(msg, pool) {
  let row = null;
  try {
    row = auditRow(JSON.parse(Buffer.from(msg.data).toString('utf8')));
  } catch {
    /* not JSON → row stays null */
  }
  if (!row) {
    console.error('hitl-audit: event not understood, dropped:', msg.subject, msg.seq);
    msg.term('not_an_approval_event');
    return;
  }
  let taken;
  let broken;
  try {
    taken = await takeConnection(pool);
    await writeAudit(taken.conn, row);
    msg.ack();
  } catch (err) {
    broken = err;
    console.error('hitl-audit: write failed:', msg.subject, msg.seq, String((err && err.message) || err));
    if (isPoison(err)) msg.term('row_rejected');
    else msg.nak(10_000);
  } finally {
    if (taken) taken.release(broken && !isPoison(broken) ? broken : undefined);
  }
}

/**
 * Runs until the process ends. Replicas share the durable, so each event is written once.
 * @param {{ connect: () => Promise<import('nats').NatsConnection>, pool: import('pg').Pool, retryMs?: number }} opts
 */
async function runHitlAudit({ connect, pool, retryMs = 30_000 }) {
  const { AckPolicy, DeliverPolicy } = require('nats');
  for (;;) {
    let nc;
    try {
      nc = await connect();
      const jsm = await nc.jetstreamManager();
      await jsm.consumers.add(STREAM, {
        durable_name: DURABLE,
        filter_subjects: SUBJECTS,
        ack_policy: AckPolicy.Explicit,
        deliver_policy: DeliverPolicy.All,
        ack_wait: 30 * 1e9,
        max_ack_pending: 100,
      });
      const consumer = await nc.jetstream().consumers.get(STREAM, DURABLE);
      console.log('hitl-audit consuming', DURABLE);
      for await (const msg of await consumer.consume({ max_messages: 50 })) await handleMessage(msg, pool);
      // Closed by us: done. Closed by an error the client does not retry: start over below.
      if (nc.isDraining() || (nc.isClosed() && !(await nc.closed()))) return;
    } catch (err) {
      console.error('hitl-audit: stopped, retrying:', String((err && err.message) || err));
    }
    if (nc && !nc.isClosed()) await nc.close().catch(() => {});
    await new Promise((r) => setTimeout(r, retryMs));
  }
}

module.exports = { auditRow, writeAudit, handleMessage, runHitlAudit, DURABLE, SUBJECTS };
