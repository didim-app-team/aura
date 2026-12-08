'use strict';

const assert = require('assert');
const { listFeedback, upsertFeedback, clearFeedback } = require('./feedback');

const TENANT = '11111111-1111-4111-8111-111111111111';

function createStore() {
  const feedback = [];
  const audits = [];
  let guc = null;
  const client = {
    feedback,
    audits,
    async query(text, params = []) {
      if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') {
        if (text !== 'BEGIN') guc = null;
        return { rows: [] };
      }
      if (/set_config\('app\.tenant_id'/.test(text)) {
        guc = params[0];
        return { rows: [{ set_config: params[0] }] };
      }
      if (/INSERT INTO control_chat_feedback/.test(text)) {
        assert.strictEqual(guc, TENANT);
        const [
          tenantId,
          principalId,
          sessionId,
          messageId,
          runId,
          agentName,
          agentVersion,
          rating,
        ] = params;
        let row = feedback.find(
          (f) =>
            f.tenant_id === tenantId &&
            f.principal_id === principalId &&
            f.message_id === messageId
        );
        const now = new Date().toISOString();
        if (row) {
          row.rating = rating;
          row.session_id = sessionId;
          row.run_id = runId != null ? runId : row.run_id;
          row.agent_name = agentName != null ? agentName : row.agent_name;
          row.agent_version = agentVersion != null ? agentVersion : row.agent_version;
          row.updated_at = now;
        } else {
          row = {
            tenant_id: tenantId,
            principal_id: principalId,
            session_id: sessionId,
            message_id: messageId,
            run_id: runId,
            agent_name: agentName,
            agent_version: agentVersion,
            rating,
            updated_at: now,
          };
          feedback.push(row);
        }
        return {
          rows: [
            {
              message_id: row.message_id,
              rating: row.rating,
              session_id: row.session_id,
              updated_at: row.updated_at,
            },
          ],
        };
      }
      if (/FROM control_chat_feedback/.test(text) && /ORDER BY updated_at DESC/.test(text)) {
        const [tenantId, principalId, sessionId] = params;
        return {
          rows: feedback
            .filter(
              (f) =>
                f.tenant_id === tenantId &&
                f.principal_id === principalId &&
                f.session_id === sessionId
            )
            .map((f) => ({
              message_id: f.message_id,
              rating: f.rating,
              run_id: f.run_id,
              agent_name: f.agent_name,
              agent_version: f.agent_version,
              updated_at: f.updated_at,
            })),
        };
      }
      if (/DELETE FROM control_chat_feedback/.test(text)) {
        const [tenantId, principalId, messageId] = params;
        for (let i = feedback.length - 1; i >= 0; i--) {
          const f = feedback[i];
          if (
            f.tenant_id === tenantId &&
            f.principal_id === principalId &&
            f.message_id === messageId
          ) {
            feedback.splice(i, 1);
          }
        }
        return { rows: [] };
      }
      if (/INSERT INTO control_audit/.test(text)) {
        audits.push({
          tenant_id: params[0],
          actor: params[1],
          action: params[2],
          resource_type: params[3],
          resource_id: params[4],
          reason: params[5],
        });
        return { rows: [] };
      }
      throw new Error(`unexpected SQL: ${text}`);
    },
  };
  return client;
}

async function main() {
  const client = createStore();
  const bad = await upsertFeedback(client, TENANT, 'u1', {
    session_id: 's1',
    message_id: 'm1',
    rating: 'maybe',
  });
  assert.strictEqual(bad.status, 400);

  const up = await upsertFeedback(client, TENANT, 'u1', {
    session_id: 's1',
    message_id: 'm1',
    rating: 'up',
    run_id: 'r1',
    agent_name: 'demo',
    agent_version: '1.0.0',
  });
  assert.strictEqual(up.status, 200);
  assert.strictEqual(up.body.feedback.rating, 'up');
  assert.ok(client.audits.some((a) => a.action === 'feedback.upsert'));

  const flip = await upsertFeedback(client, TENANT, 'u1', {
    session_id: 's1',
    message_id: 'm1',
    rating: 'down',
  });
  assert.strictEqual(flip.body.feedback.rating, 'down');
  assert.strictEqual(client.feedback.length, 1);

  const list = await listFeedback(client, TENANT, 'u1', 's1');
  assert.strictEqual(list.body.feedback.length, 1);
  assert.strictEqual(list.body.feedback[0].rating, 'down');

  const other = await listFeedback(client, TENANT, 'u2', 's1');
  assert.strictEqual(other.body.feedback.length, 0);

  const cleared = await clearFeedback(client, TENANT, 'u1', 'm1');
  assert.strictEqual(cleared.status, 200);
  assert.strictEqual(client.feedback.length, 0);
  assert.ok(client.audits.some((a) => a.action === 'feedback.clear'));

  console.log('feedback.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
