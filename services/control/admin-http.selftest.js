'use strict';

const assert = require('assert');
const crypto = require('crypto');
const { createAdminHandlers, CONTENT_IMMUTABLE } = require('./admin-http');
const { createMockTransit } = require('../transit/transit');
const { createMemorySecretsStore } = require('./secrets-store');

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
/** A path as POST /v1/bundles/presign gives it out. */
const uriOf = (kind, name, version, tenant = TENANT_A) =>
  `s3://aura-content/tenants/${tenant}/bundles/${kind}/${name}/${version}/99999999-9999-4999-8999-999999999999`;

function createMemoryStore() {
  const sources = [];
  const overlays = [];
  const overlayItems = [];
  const audits = [];
  const tenants = [];
  const favorites = [];
  const attachments = [];
  const chatFeedback = [];
  const scans = new Map();
  let guc = null;

  const client = {
    sources,
    overlays,
    overlayItems,
    audits,
    tenants,
    favorites,
    attachments,
    chatFeedback,
    async query(text, params = []) {
      if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') {
        if (text === 'ROLLBACK' || text === 'COMMIT') guc = null;
        return { rows: [] };
      }
      if (/set_config\('app\.tenant_id'/.test(text)) {
        guc = params[0];
        return { rows: [{ set_config: params[0] }] };
      }
      if (/FROM tenant_meta ORDER BY display_name/.test(text)) {
        return {
          rows: [...tenants]
            .sort((a, b) =>
              String(a.display_name).localeCompare(String(b.display_name)) ||
              String(a.id).localeCompare(String(b.id))
            )
            .map((t) => ({ id: t.id, display_name: t.display_name, capture_content: !!t.capture_content })),
        };
      }
      if (/INSERT INTO tenant_meta/.test(text)) {
        const id = params[0];
        const display_name = params[1];
        const existing = tenants.find((t) => t.id === id);
        const now = new Date().toISOString();
        if (existing) {
          existing.display_name = display_name;
          existing.updated_at = now;
          return {
            rows: [
              {
                id: existing.id,
                display_name: existing.display_name,
                created_at: existing.created_at,
                updated_at: existing.updated_at,
              },
            ],
          };
        }
        const row = { id, display_name, created_at: now, updated_at: now };
        tenants.push(row);
        return { rows: [row] };
      }
      if (/UPDATE tenant_meta\s+SET capture_content/.test(text)) {
        const row = tenants.find((t) => t.id === params[0]);
        if (!row) return { rows: [] };
        row.capture_content = params[1];
        return { rows: [{ id: row.id, display_name: row.display_name, capture_content: row.capture_content }] };
      }
      if (/UPDATE tenant_meta/.test(text)) {
        const row = tenants.find((t) => t.id === params[0]);
        if (!row) return { rows: [] };
        row.display_name = params[1];
        row.updated_at = new Date().toISOString();
        return {
          rows: [
            {
              id: row.id,
              display_name: row.display_name,
              created_at: row.created_at,
              updated_at: row.updated_at,
            },
          ],
        };
      }
      if (/SELECT DISTINCT tenant_id/.test(text)) {
        const ids = [...new Set(sources.map((s) => s.tenant_id))];
        return { rows: ids.map((tenant_id) => ({ tenant_id })) };
      }
      if (/INSERT INTO source_meta/.test(text)) {
        const row = {
          id: params[0],
          tenant_id: params[1],
          kind: params[2],
          name: params[3],
          version: params[4],
          entrypoint: params[5],
          function: params[6],
          bundle_uri: params[7],
          checksum: params[8],
          sig_uri: params[9],
          config: JSON.parse(params[10]),
          runtime: params[11],
          status: 'pending',
          ephemeral: params[12] === true,
          inputs: params[13] == null ? null : JSON.parse(params[13]),
          secret_refs: params[14] == null ? null : JSON.parse(params[14]),
          egress_hosts: params[15] == null ? null : JSON.parse(params[15]),
          created_at: new Date().toISOString(),
        };
        if (
          sources.some(
            (s) =>
              s.tenant_id === row.tenant_id &&
              s.kind === row.kind &&
              s.name === row.name &&
              s.version === row.version
          )
        ) {
          const err = new Error('duplicate');
          err.code = '23505';
          throw err;
        }
        sources.push(row);
        return { rows: [row] };
      }
      if (/INSERT INTO control_audit/.test(text)) {
        audits.push({
          tenant_id: params[0],
          actor: params[1],
          action: params[2],
          resource_type: params[3],
          resource_id: params[4],
          reason: params[5],
          detail: params[6] == null ? null : JSON.parse(params[6]),
        });
        return { rows: [] };
      }
      if (/SELECT id, kind, runtime, entrypoint, bundle_uri, checksum, status, egress_hosts/.test(text)) {
        assert.strictEqual(guc, params[0]);
        return { rows: sources.filter((s) => s.tenant_id === params[0] && s.id === params[1]) };
      }
      if (/INSERT INTO control_bundle_scans/.test(text)) {
        assert.strictEqual(guc, params[1]);
        if (client.scansBroken) throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
        const [source_id, tenant_id, status, error, files, findings, skipped, rules_version] = params;
        scans.set(source_id, { source_id, tenant_id, status, error, files, findings, skipped, rules_version, scanned_at: 'now' });
        return { rows: [{ scanned_at: 'now' }] };
      }
      if (/FROM control_bundle_scans b/.test(text)) {
        return {
          rows: [...scans.values()]
            .filter((r) => r.tenant_id === params[0])
            .map((r) => ({ ...r, egress_hosts: sources.find((s) => s.id === r.source_id).egress_hosts })),
        };
      }
      if (/FROM control_bundle_scans WHERE/.test(text)) {
        const row = scans.get(params[1]);
        return { rows: row && row.tenant_id === params[0] ? [row] : [] };
      }
      if (/SELECT egress_hosts FROM source_meta/.test(text) || /UPDATE source_meta SET egress_hosts/.test(text)) {
        assert.strictEqual(guc, params[0]);
        const row = sources.find((s) => s.tenant_id === params[0] && s.id === params[1]);
        if (row && /^UPDATE/.test(text)) row.egress_hosts = params[2] == null ? null : JSON.parse(params[2]);
        return { rows: row ? [{ egress_hosts: row.egress_hosts }] : [] };
      }
      if (/FROM source_meta WHERE tenant_id = \$1::uuid AND ephemeral = false/.test(text)) {
        assert.strictEqual(guc, params[0]);
        return {
          rows: sources.filter((s) => s.tenant_id === params[0] && s.ephemeral !== true),
        };
      }
      if (/FROM source_meta WHERE tenant_id = \$1::uuid\s+ORDER BY kind/.test(text)) {
        assert.strictEqual(guc, params[0]);
        return { rows: sources.filter((s) => s.tenant_id === params[0]) };
      }
      if (/FROM source_meta\s+WHERE tenant_id = \$1::uuid AND kind = \$2 AND name = \$3/.test(text)) {
        return {
          rows: sources.filter(
            (s) => s.tenant_id === params[0] && s.kind === params[1] && s.name === params[2] &&
              (!/version = \$4/.test(text) || s.version === params[3])
          ),
        };
      }
      if (/SELECT id::text AS id, kind FROM source_meta/.test(text)) {
        const row = sources.find((s) => s.tenant_id === params[0] && s.id === params[1]);
        return { rows: row ? [{ id: row.id, kind: row.kind }] : [] };
      }
      if (/INSERT INTO control_attachments/.test(text)) {
        assert.strictEqual(guc, params[0]);
        attachments.push({ object_key: params[1], principal_id: params[2] });
        return { rows: [] };
      }
      if (/INSERT INTO control_favorites/.test(text)) {
        const [tenantId, principalId, sourceMetaId] = params;
        if (
          favorites.some(
            (f) => f.principal_id === principalId && f.source_meta_id === sourceMetaId
          )
        ) {
          return { rows: [] };
        }
        const row = {
          tenant_id: tenantId,
          principal_id: principalId,
          source_meta_id: sourceMetaId,
          created_at: new Date().toISOString(),
        };
        favorites.push(row);
        return {
          rows: [{ source_meta_id: sourceMetaId, created_at: row.created_at }],
        };
      }
      if (/FROM control_favorites/.test(text) && /ORDER BY created_at DESC/.test(text)) {
        const [tenantId, principalId] = params;
        return {
          rows: favorites
            .filter((f) => f.tenant_id === tenantId && f.principal_id === principalId)
            .map((f) => ({
              source_meta_id: f.source_meta_id,
              created_at: f.created_at,
            })),
        };
      }
      if (/DELETE FROM control_favorites/.test(text)) {
        const [tenantId, principalId, sourceMetaId] = params;
        for (let i = favorites.length - 1; i >= 0; i--) {
          const f = favorites[i];
          if (
            f.tenant_id === tenantId &&
            f.principal_id === principalId &&
            f.source_meta_id === sourceMetaId
          ) {
            favorites.splice(i, 1);
          }
        }
        return { rows: [] };
      }
      if (/INSERT INTO control_chat_feedback/.test(text)) {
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
        let row = chatFeedback.find(
          (f) =>
            f.tenant_id === tenantId &&
            f.principal_id === principalId &&
            f.message_id === messageId
        );
        const now = new Date().toISOString();
        if (row) {
          row.rating = rating;
          row.session_id = sessionId;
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
          chatFeedback.push(row);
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
          rows: chatFeedback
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
        for (let i = chatFeedback.length - 1; i >= 0; i--) {
          const f = chatFeedback[i];
          if (
            f.tenant_id === tenantId &&
            f.principal_id === principalId &&
            f.message_id === messageId
          ) {
            chatFeedback.splice(i, 1);
          }
        }
        return { rows: [] };
      }
      if (
        /SELECT id, kind, name, version, runtime, bundle_uri, checksum, status\s+FROM source_meta/.test(
          text
        ) ||
        /SELECT id, tenant_id, kind, name, version, entrypoint, function, bundle_uri/.test(text) ||
        /SELECT id, status, bundle_uri, checksum(?:, runtime, entrypoint(?:, function)?)?(?:, kind, name, version)?(?:,\s+config, inputs, secret_refs)?\s+FROM source_meta/.test(
          text
        ) ||
        /SELECT id, inputs FROM source_meta/.test(text) ||
        /SELECT id, status, ephemeral FROM source_meta/.test(text) ||
        /SELECT id, status FROM source_meta/.test(text) ||
        /SELECT id, kind, name, version, status FROM source_meta/.test(text) ||
        /SELECT config FROM source_meta\s+WHERE tenant_id = \$1::uuid AND id = \$2::uuid/.test(text) ||
        /SELECT id FROM source_meta WHERE tenant_id/.test(text)
      ) {
        const row = sources.find((s) => s.tenant_id === params[0] && s.id === params[1]);
        return { rows: row ? [row] : [] };
      }
      if (/FROM source_meta\s+WHERE tenant_id = \$1::uuid AND kind = 'agent' AND status = 'active' AND ephemeral = false/.test(text)) {
        return {
          rows: sources.filter(
            (s) => s.tenant_id === params[0] && s.kind === 'agent' && s.status === 'active' && s.ephemeral !== true
          ),
        };
      }
      if (/SELECT 1 AS shadow FROM source_meta/.test(text)) {
        const hit = sources.some(
          (s) => s.tenant_id === params[0] && s.kind === params[1] && s.name === params[2] && s.version === params[3]
        );
        return { rows: hit ? [{ shadow: 1 }] : [] };
      }
      if (/UPDATE source_meta SET ephemeral = false/.test(text)) {
        const row = sources.find(
          (s) => s.tenant_id === params[0] && s.id === params[1] && s.ephemeral === true
        );
        if (!row) return { rows: [] };
        row.ephemeral = false;
        return { rows: [{ id: row.id, ephemeral: false }] };
      }
      if (
        /UPDATE source_meta SET status = 'retired'[\s\S]*ephemeral = true/.test(text) ||
        (/UPDATE source_meta SET status = 'retired'/.test(text) && /ephemeral = true/.test(text))
      ) {
        const maxDays = Number(params[1]);
        const cutoff = Date.now() - maxDays * 86400000;
        const retired = [];
        for (const s of sources) {
          if (
            s.tenant_id === params[0] &&
            s.ephemeral === true &&
            s.status === 'active' &&
            new Date(s.created_at).getTime() < cutoff
          ) {
            s.status = 'retired';
            retired.push({ id: s.id });
          }
        }
        return { rows: retired };
      }
      if (/UPDATE source_meta SET status = 'active'/.test(text)) {
        const row = sources.find(
          (s) => s.tenant_id === params[0] && s.id === params[1] && s.status === 'pending'
        );
        if (!row) return { rows: [] };
        row.status = 'active';
        return { rows: [{ id: row.id, status: 'active' }] };
      }
      if (/UPDATE source_meta SET status = 'retired'/.test(text)) {
        const row = sources.find(
          (s) => s.tenant_id === params[0] && s.id === params[1] && s.status === 'active'
        );
        if (!row) return { rows: [] };
        row.status = 'retired';
        return { rows: [{ id: row.id, status: 'retired' }] };
      }
      if (/FROM source_meta\s+WHERE tenant_id = \$1::uuid\s+AND kind = \$2 AND name = \$3 AND version = \$4\s+AND status = 'active'/.test(text)) {
        const row = sources.find(
          (s) =>
            s.tenant_id === params[0] &&
            s.kind === params[1] &&
            s.name === params[2] &&
            s.version === params[3] &&
            s.status === 'active'
        );
        return { rows: row ? [row] : [] };
      }
      if (/INSERT INTO user_meta\b/.test(text)) {
        const existing = overlays.find(
          (o) => o.source_meta_id === params[1] && o.principal_id === params[2]
        );
        const row = {
          id: existing ? existing.id : crypto.randomUUID(),
          tenant_id: params[0],
          source_meta_id: params[1],
          principal_id: params[2],
          visibility: params[3] != null ? params[3] : existing ? existing.visibility : 'private',
          owner_principal:
            params[4] != null ? params[4] : existing ? existing.owner_principal : params[2],
          group_id: params[5] !== undefined ? params[5] : existing ? existing.group_id : null,
          updated_at: new Date().toISOString(),
        };
        if (existing) {
          Object.assign(existing, row);
          return { rows: [existing] };
        }
        overlays.push(row);
        return { rows: [row] };
      }
      if (/FROM user_meta\s+WHERE tenant_id = \$1::uuid AND source_meta_id = \$2::uuid\s+ORDER BY/.test(text)) {
        return {
          rows: overlays.filter(
            (o) => o.tenant_id === params[0] && o.source_meta_id === params[1]
          ),
        };
      }
      if (/FROM user_meta\s+WHERE tenant_id = \$1::uuid\s+AND source_meta_id = \$2::uuid\s+AND principal_id = \$3/.test(text)) {
        const row = overlays.find(
          (o) =>
            o.tenant_id === params[0] &&
            o.source_meta_id === params[1] &&
            o.principal_id === params[2]
        );
        return { rows: row ? [row] : [] };
      }
      if (/DELETE FROM user_meta\b/.test(text)) {
        const idx = overlays.findIndex(
          (o) =>
            o.tenant_id === params[0] &&
            o.source_meta_id === params[1] &&
            o.principal_id === params[2]
        );
        if (idx < 0) return { rows: [] };
        const [removed] = overlays.splice(idx, 1);
        for (let i = overlayItems.length - 1; i >= 0; i--) {
          if (overlayItems[i].overlay_id === removed.id) overlayItems.splice(i, 1);
        }
        return { rows: [{ id: removed.id }] };
      }
      if (/FROM user_meta_items\b/.test(text) && /overlay_id = ANY\(\$2::uuid\[\]\)/.test(text)) {
        const ids = new Set(params[1] || []);
        return {
          rows: overlayItems.filter((i) => i.tenant_id === params[0] && ids.has(i.overlay_id)),
        };
      }
      if (/FROM user_meta_items\b/.test(text)) {
        return {
          rows: overlayItems.filter(
            (i) => i.tenant_id === params[0] && i.overlay_id === params[1]
          ),
        };
      }
      if (/DELETE FROM user_meta_items\b/.test(text) && /value IS NOT NULL/.test(text)) {
        for (let i = overlayItems.length - 1; i >= 0; i--) {
          const it = overlayItems[i];
          if (it.tenant_id === params[0] && it.overlay_id === params[1] && it.value != null) {
            overlayItems.splice(i, 1);
          }
        }
        return { rows: [] };
      }
      if (/DELETE FROM user_meta_items\b/.test(text) && /secret_ref IS NOT NULL/.test(text)) {
        for (let i = overlayItems.length - 1; i >= 0; i--) {
          const it = overlayItems[i];
          if (it.tenant_id === params[0] && it.overlay_id === params[1] && it.secret_ref != null) {
            overlayItems.splice(i, 1);
          }
        }
        return { rows: [] };
      }
      if (/DELETE FROM user_meta_items\b/.test(text)) {
        for (let i = overlayItems.length - 1; i >= 0; i--) {
          const it = overlayItems[i];
          if (
            it.tenant_id === params[0] &&
            it.overlay_id === params[1] &&
            it.key === params[2]
          ) {
            overlayItems.splice(i, 1);
          }
        }
        return { rows: [] };
      }
      if (/INSERT INTO user_meta_items\b/.test(text)) {
        const parsedVal = params[3] != null ? JSON.parse(params[3]) : null;
        const existing = overlayItems.find(
          (i) => i.overlay_id === params[1] && i.key === params[2]
        );
        const row = {
          tenant_id: params[0],
          overlay_id: params[1],
          key: params[2],
          value: parsedVal,
          user_secret_id: params[4] || null,
          secret_ref: params[5] || null,
          updated_at: new Date().toISOString(),
        };
        if (existing) Object.assign(existing, row);
        else overlayItems.push(row);
        return { rows: [row] };
      }
      if (/FROM control_audit/.test(text)) {
        assert.strictEqual(guc, params[0]);
        const actionFilter = params[3] || null;
        let rows = audits
          .filter((a) => a.tenant_id === params[0])
          .filter((a) => {
            if (!actionFilter) return true;
            return a.action === actionFilter || a.action.startsWith(actionFilter + '.');
          })
          .map((a, i) => ({
            id: a.id || `audit-${i}`,
            actor: a.actor,
            action: a.action,
            resource_type: a.resource_type,
            resource_id: a.resource_id,
            reason: a.reason,
            at: a.at || new Date().toISOString(),
          }))
          .sort((a, b) => String(b.at).localeCompare(String(a.at)));
        const cursor = params[1];
        const limit = Number(params[2] || 50);
        if (cursor) {
          const idx = rows.findIndex((r) => r.id === cursor);
          rows = idx >= 0 ? rows.slice(idx + 1) : rows;
        }
        return { rows: rows.slice(0, limit) };
      }
      if (/SELECT id::text AS id, kind, runtime, entrypoint, config FROM source_meta/.test(text)) {
        return { rows: sources.filter((s) => s.tenant_id === params[0] && s.id === params[1]) };
      }
      // ACL tables (platform catalog / enforce): no rows in this fake.
      if (/FROM control_source_acl|FROM control_group_members|FROM control_mcp_acl/.test(text)) {
        return { rows: [] };
      }
      throw new Error(`unexpected: ${text}`);
    },
  };

  return client;
}

async function main() {
  assert.ok(CONTENT_IMMUTABLE.has('bundle_uri'));
  assert.ok(CONTENT_IMMUTABLE.has('checksum'));

  const store = createMemoryStore();
  const blob = Buffer.from('bundle-bytes-v1');
  const goodChecksum = 'sha256:' + crypto.createHash('sha256').update(blob).digest('hex');
  const objects = new Map();

  const quotaLimiter = {
    async peek(tenantId) {
      return {
        tenant_id: tenantId,
        present: true,
        tokens: 10,
        inflight: 0,
        run_count: 0,
        limits: { ratePerSec: 10, burst: 30, maxInflight: 20 },
      };
    },
    async reset(tenantId) {
      return { ok: true, reset: true, tenant_id: tenantId };
    },
  };

  const secretsStore = createMemorySecretsStore({
    'aura-naver-search': {
      client_id: 'id',
      client_secret: 'sec',
    },
  });
  const rotated = [];

  const { dispatch } = createAdminHandlers({
    client: store,
    quotaLimiter,
    secretsStore,
    publishSecretsRotated: async (event) => {
      rotated.push(event);
    },
    authenticate: (t) => (t === 'Bearer ops-token' ? { ok: true, actor: 'ops@aura' } : { ok: false }),
    objectStore: {
      async getObject(uri) {
        return objects.get(uri) || null;
      },
      async presignPut({ bundle_uri }) {
        return {
          upload_url: 'https://rustfs.test/put',
          bundle_uri,
          headers: {},
        };
      },
    },
  });

  const unauth = await dispatch({ method: 'GET', path: '/v1/tenants' });
  assert.strictEqual(unauth.status, 401);

  const health = await dispatch({
    method: 'GET',
    path: '/healthz',
    authorization: 'Bearer ops-token',
  });
  assert.strictEqual(health.status, 200);

  const tenants0 = await dispatch({
    method: 'GET',
    path: '/v1/tenants',
    authorization: 'Bearer ops-token',
  });
  assert.strictEqual(tenants0.status, 200);
  assert.ok(Array.isArray(tenants0.body.tenants));

  const createdAuto = await dispatch({
    method: 'POST',
    path: '/v1/tenants',
    authorization: 'Bearer ops-token',
    body: { display_name: 'Auto Lab' },
  });
  assert.strictEqual(createdAuto.status, 200);
  assert.ok(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      createdAuto.body.tenant.id
    ),
    'auto-generated tenant UUID'
  );
  assert.strictEqual(createdAuto.body.tenant.display_name, 'Auto Lab');

  const upsertT = await dispatch({
    method: 'POST',
    path: '/v1/tenants',
    authorization: 'Bearer ops-token',
    body: { id: TENANT_A, display_name: 'Acme Lab' },
  });
  assert.strictEqual(upsertT.status, 200);
  assert.strictEqual(upsertT.body.tenant.display_name, 'Acme Lab');
  const upsertB = await dispatch({
    method: 'POST',
    path: '/v1/tenants',
    authorization: 'Bearer ops-token',
    body: { id: TENANT_B, display_name: 'Beta' },
  });
  assert.strictEqual(upsertB.status, 200);
  const tenantsNamed = await dispatch({
    method: 'GET',
    path: '/v1/tenants',
    authorization: 'Bearer ops-token',
  });
  const acme = tenantsNamed.body.tenants.find((t) => t.id === TENANT_A);
  assert.ok(acme && acme.display_name === 'Acme Lab');
  assert.strictEqual(acme.capture_content, false, 'capture_content defaults off');
  assert.ok(tenantsNamed.body.tenants.some((t) => t.id === TENANT_B));

  // Content capture opt-in (agent-observability-phoenix.md §4): ops PATCH · audited · boolean only.
  const capOn = await dispatch({
    method: 'PATCH',
    path: `/v1/tenants/${TENANT_A}`,
    authorization: 'Bearer ops-token',
    body: { capture_content: true, reason: 'golden set' },
  });
  assert.strictEqual(capOn.status, 200);
  assert.strictEqual(capOn.body.tenant.capture_content, true);
  assert.strictEqual(capOn.body.tenant.display_name, 'Acme Lab', 'display_name untouched');
  const capAudit = store.audits.find((a) => a.action === 'tenant.capture_content');
  assert.ok(capAudit, 'capture_content change is audited');
  assert.deepStrictEqual(capAudit.detail, { capture_content: true });
  const capListed = await dispatch({ method: 'GET', path: '/v1/tenants', authorization: 'Bearer ops-token' });
  assert.strictEqual(capListed.body.tenants.find((t) => t.id === TENANT_A).capture_content, true);
  const capBad = await dispatch({
    method: 'PATCH',
    path: `/v1/tenants/${TENANT_A}`,
    authorization: 'Bearer ops-token',
    body: { capture_content: 'yes' },
  });
  assert.strictEqual(capBad.status, 400);
  assert.strictEqual(capBad.body.error, 'capture_content_invalid');
  const capMissing = await dispatch({
    method: 'PATCH',
    path: '/v1/tenants/99999999-9999-4999-8999-999999999990',
    authorization: 'Bearer ops-token',
    body: { capture_content: true },
  });
  assert.strictEqual(capMissing.status, 404);

  const noTenant = await dispatch({
    method: 'POST',
    path: '/v1/sources',
    authorization: 'Bearer ops-token',
    headers: {},
    body: {},
  });
  assert.strictEqual(noTenant.status, 400);

  const hdr = { 'x-aura-tenant-id': TENANT_A };
  const auth = { authorization: 'Bearer ops-token', headers: hdr };

  const presign = await dispatch({
    ...auth,
    method: 'POST',
    path: '/v1/bundles/presign',
    body: { kind: 'agent', name: 'demo', version: '1.0.0' },
  });
  assert.strictEqual(presign.status, 200);
  assert.ok(presign.body.bundle_uri.includes(TENANT_A));

  const runtimeInCfg = await dispatch({
    ...auth,
    method: 'POST',
    path: '/v1/sources',
    body: {
      kind: 'agent',
      name: 'demo',
      version: '1.0.0',
      entrypoint: 'main:factory',
      bundle_uri: presign.body.bundle_uri,
      checksum: goodChecksum,
      config: { runtime: 'python' },
    },
  });
  assert.strictEqual(runtimeInCfg.status, 400);

  const created = await dispatch({
    ...auth,
    method: 'POST',
    path: '/v1/sources',
    body: {
      kind: 'agent',
      name: 'demo',
      version: '1.0.0',
      entrypoint: 'main:factory',
      bundle_uri: presign.body.bundle_uri,
      checksum: goodChecksum,
      runtime: 'nodejs',
      config: { timeout_seconds: 30 },
    },
  });
  assert.strictEqual(created.status, 201);
  assert.strictEqual(created.body.source.status, 'pending');
  const sourceId = created.body.source.id;

  const got = await dispatch({
    ...auth,
    method: 'GET',
    path: `/v1/sources/${sourceId}`,
  });
  assert.strictEqual(got.status, 200);
  assert.strictEqual(got.body.source.id, sourceId);
  assert.strictEqual(got.body.source.kind, 'agent');
  assert.strictEqual(got.body.source.name, 'demo');
  assert.strictEqual(got.body.source.entrypoint, 'main:factory');
  assert.strictEqual(got.body.source.config.timeout_seconds, 30);

  const missing = await dispatch({
    ...auth,
    method: 'GET',
    path: '/v1/sources/00000000-0000-4000-8000-000000000099',
  });
  assert.strictEqual(missing.status, 404);

  const dup = await dispatch({
    ...auth,
    method: 'POST',
    path: '/v1/sources',
    body: {
      kind: 'agent',
      name: 'demo',
      version: '1.0.0',
      entrypoint: 'main:factory',
      bundle_uri: presign.body.bundle_uri,
      checksum: goodChecksum,
    },
  });
  assert.strictEqual(dup.status, 409);

  const badActivate = await dispatch({
    ...auth,
    method: 'POST',
    path: `/v1/sources/${sourceId}/activate`,
  });
  assert.strictEqual(badActivate.status, 422);
  assert.strictEqual(badActivate.body.error, 'bundle_missing');

  objects.set(presign.body.bundle_uri, Buffer.from('tampered'));
  const mismatch = await dispatch({
    ...auth,
    method: 'POST',
    path: `/v1/sources/${sourceId}/activate`,
  });
  assert.strictEqual(mismatch.status, 422);
  assert.strictEqual(mismatch.body.error, 'checksum_mismatch');
  assert.strictEqual(store.sources[0].status, 'pending');

  objects.set(presign.body.bundle_uri, blob);
  const activated = await dispatch({
    ...auth,
    method: 'POST',
    path: `/v1/sources/${sourceId}/activate`,
  });
  assert.strictEqual(activated.status, 200);
  assert.strictEqual(activated.body.source.status, 'active');
  assert.ok(store.audits.some((a) => a.action === 'source.activate'));

  const overlay = await dispatch({
    ...auth,
    method: 'PUT',
    path: `/v1/sources/${sourceId}/overlays/user-1`,
    body: {
      visibility: 'tenant',
      config: { llm: { model: 'b' } },
      secret_refs: { api_key: 'k8s:secret/demo#key' },
    },
  });
  assert.strictEqual(overlay.status, 200);
  assert.strictEqual(overlay.body.overlay.visibility, 'tenant');
  assert.deepStrictEqual(overlay.body.overlay.config, { llm: { model: 'b' } });
  assert.deepStrictEqual(overlay.body.overlay.secret_refs, { api_key: 'k8s:secret/demo#key' });
  assert.strictEqual(store.overlayItems.length, 2, 'decomposed into per-key user_meta_items rows');

  // visibility=group without group_id rejected
  const badGroupOverlay = await dispatch({
    ...auth,
    method: 'PUT',
    path: `/v1/sources/${sourceId}/overlays/group-eng`,
    body: { visibility: 'group', config: { region: 'eu' } },
  });
  assert.strictEqual(badGroupOverlay.status, 400);
  assert.strictEqual(badGroupOverlay.body.error, 'group_id_required');

  // Must not be stolen by GET /v1/sources/:kind/:name (kind=uuid, name=overlays).
  const overlayList = await dispatch({
    ...auth,
    method: 'GET',
    path: `/v1/sources/${sourceId}/overlays`,
  });
  assert.strictEqual(overlayList.status, 200);
  assert.ok(Array.isArray(overlayList.body.overlays), 'GET overlays must return {overlays:[]}');
  const listedOv = overlayList.body.overlays.find((r) => r.principal_id === 'user-1');
  assert.ok(listedOv, 'listed overlay must include upserted principal');
  assert.strictEqual(listedOv.visibility, 'tenant');
  assert.deepStrictEqual(listedOv.config, { llm: { model: 'b' } });
  assert.deepStrictEqual(listedOv.secret_refs, { api_key: 'k8s:secret/demo#key' });
  assert.strictEqual(
    overlayList.body.sources,
    undefined,
    'must not return listSourceVersions shape {sources}'
  );

  const plaintext = await dispatch({
    ...auth,
    method: 'PUT',
    path: `/v1/sources/${sourceId}/overlays/user-2`,
    body: { secrets: { api_key: 'x' } },
  });
  assert.strictEqual(plaintext.status, 400);

  const delNoReason = await dispatch({
    ...auth,
    method: 'DELETE',
    path: `/v1/sources/${sourceId}/overlays/user-1`,
    body: {},
  });
  assert.strictEqual(delNoReason.status, 400);

  const deleted = await dispatch({
    ...auth,
    method: 'DELETE',
    path: `/v1/sources/${sourceId}/overlays/user-1`,
    body: { reason: 'cleanup' },
  });
  assert.strictEqual(deleted.status, 200);
  assert.ok(store.audits.some((a) => a.action === 'overlay.delete' && a.reason === 'cleanup'));

  const retired = await dispatch({
    ...auth,
    method: 'POST',
    path: `/v1/sources/${sourceId}/retire`,
    body: { reason: 'superseded' },
  });
  assert.strictEqual(retired.status, 200);
  assert.strictEqual(store.sources[0].status, 'retired');

  const tenants1 = await dispatch({
    method: 'GET',
    path: '/v1/tenants',
    authorization: 'Bearer ops-token',
  });
  assert.ok(tenants1.body.tenants.some((t) => t.id === TENANT_A));
  assert.ok(tenants1.body.tenants.some((t) => t.id === TENANT_B));

  const qGet = await dispatch({
    ...auth,
    method: 'GET',
    path: `/v1/quotas/${TENANT_A}`,
  });
  assert.strictEqual(qGet.status, 200);
  assert.strictEqual(qGet.body.tenant_id, TENANT_A);
  assert.strictEqual(qGet.body.present, true);
  assert.strictEqual(qGet.body.tokens, 10);
  assert.ok(qGet.body.limits && qGet.body.limits.ratePerSec === 10);
  const qReset = await dispatch({
    ...auth,
    method: 'POST',
    path: `/v1/quotas/${TENANT_A}/reset`,
    body: { reason: 'ops clear' },
  });
  assert.strictEqual(qReset.status, 200);
  assert.ok(qReset.body.reset);
  assert.ok(store.audits.some((a) => a.action === 'quota.reset'));

  // quotaRpc path (live NATS shape) — preferred over quotaLimiter when injected.
  const rpcCalls = [];
  const { dispatch: dispatchRpc } = createAdminHandlers({
    client: store,
    quotaRpc: async (req) => {
      rpcCalls.push(req);
      if (req.op === 'get') {
        return {
          tenant_id: req.tenant_id,
          present: false,
          tokens: 30,
          inflight: 0,
          run_count: 0,
          limits: { ratePerSec: 10, burst: 30, maxInflight: 20 },
        };
      }
      return { ok: true, reset: true, tenant_id: req.tenant_id };
    },
    authenticate: (t) =>
      t === 'Bearer ops-token' ? { ok: true, actor: 'ops@aura' } : { ok: false },
    objectStore: {
      async getObject() {
        return null;
      },
      async presignPut({ bundle_uri }) {
        return { upload_url: 'https://rustfs.test/put', bundle_uri, headers: {} };
      },
    },
  });
  const rpcGet = await dispatchRpc({
    ...auth,
    method: 'GET',
    path: `/v1/quotas/${TENANT_A}`,
  });
  assert.strictEqual(rpcGet.status, 200);
  assert.strictEqual(rpcGet.body.present, false);
  assert.strictEqual(rpcGet.body.tokens, 30);
  assert.deepStrictEqual(rpcCalls[0], { op: 'get', tenant_id: TENANT_A });
  const rpcReset = await dispatchRpc({
    ...auth,
    method: 'POST',
    path: `/v1/quotas/${TENANT_A}/reset`,
    body: { reason: 'rpc clear' },
  });
  assert.strictEqual(rpcReset.status, 200);
  assert.ok(rpcReset.body.reset);
  assert.deepStrictEqual(rpcCalls[1], { op: 'reset', tenant_id: TENANT_A });

  const audit = await dispatch({
    ...auth,
    method: 'GET',
    path: '/v1/audit',
    query: { limit: '10' },
  });
  assert.strictEqual(audit.status, 200, 'GET /v1/audit must succeed');
  assert.ok(Array.isArray(audit.body.items), 'audit.items array');
  assert.ok(audit.body.items.length >= 1, 'audit has entries after activate/retire/overlay');
  assert.ok(audit.body.items.every((i) => i.action && i.actor), 'audit rows shaped');

  const auditFiltered = await dispatch({
    ...auth,
    method: 'GET',
    path: '/v1/audit',
    query: { limit: '50', action: 'source.retire' },
  });
  assert.strictEqual(auditFiltered.status, 200);
  assert.ok(
    auditFiltered.body.items.length >= 1 &&
      auditFiltered.body.items.every((i) => i.action === 'source.retire'),
    'audit action filter exact'
  );
  const auditPrefix = await dispatch({
    ...auth,
    method: 'GET',
    path: '/v1/audit',
    query: { action: 'overlay' },
  });
  assert.ok(
    auditPrefix.body.items.every((i) => i.action === 'overlay' || i.action.startsWith('overlay.')),
    'audit action filter prefix'
  );

  const { customBundleUri, customChecksum } = require('./admin-http');
  const badFn = await dispatch({
    ...auth,
    method: 'POST',
    path: '/v1/sources',
    body: {
      kind: 'agent',
      name: 'custom-demo',
      version: '1.0.0',
      function: 'wrong-prefix',
      runtime: 'custom',
    },
  });
  assert.strictEqual(badFn.status, 400);
  assert.strictEqual(badFn.body.error, 'function_prefix_invalid');

  const customCreated = await dispatch({
    ...auth,
    method: 'POST',
    path: '/v1/sources',
    body: {
      kind: 'agent',
      name: 'custom-demo',
      version: '1.0.0',
      function: 'aura-agent-invoke-demo',
      runtime: 'custom',
      config: { region: 'lab' },
    },
  });
  assert.strictEqual(customCreated.status, 201);
  assert.strictEqual(customCreated.body.source.runtime, 'custom');
  assert.strictEqual(customCreated.body.source.function, 'aura-agent-invoke-demo');
  assert.strictEqual(customCreated.body.source.entrypoint, null);
  assert.strictEqual(
    customCreated.body.source.bundle_uri,
    customBundleUri('aura-agent-invoke-demo')
  );
  assert.strictEqual(
    customCreated.body.source.checksum,
    customChecksum('aura-agent-invoke-demo')
  );
  const customId = customCreated.body.source.id;
  const customActivated = await dispatch({
    ...auth,
    method: 'POST',
    path: `/v1/sources/${customId}/activate`,
  });
  assert.strictEqual(customActivated.status, 200);
  assert.strictEqual(customActivated.body.source.status, 'active');

  const customDl = await dispatch({
    ...auth,
    method: 'GET',
    path: `/v1/sources/${customId}/bundle`,
  });
  assert.strictEqual(customDl.status, 400);
  assert.strictEqual(customDl.body.error, 'bundle_not_downloadable');

  const {
    createAgentBundleUri,
    createAgentChecksum,
    PLATFORM_CREATE_AGENT,
  } = require('./admin-http');
  const createAgentMcp = await dispatch({
    ...auth,
    method: 'POST',
    path: '/v1/sources',
    body: {
      kind: 'mcp',
      name: 'bad-create-agent',
      version: '1',
      entrypoint: PLATFORM_CREATE_AGENT,
      runtime: 'nodejs',
    },
  });
  assert.strictEqual(createAgentMcp.status, 400);
  assert.strictEqual(createAgentMcp.body.error, 'createAgent_agent_only');

  const createAgentCreated = await dispatch({
    ...auth,
    method: 'POST',
    path: '/v1/sources',
    body: {
      kind: 'agent',
      name: 'research-platform',
      version: '1-nodejs',
      entrypoint: PLATFORM_CREATE_AGENT,
      runtime: 'nodejs',
      config: { model: 'aura-default' },
    },
  });
  assert.strictEqual(createAgentCreated.status, 201);
  assert.strictEqual(createAgentCreated.body.source.entrypoint, PLATFORM_CREATE_AGENT);
  assert.strictEqual(
    createAgentCreated.body.source.bundle_uri,
    createAgentBundleUri('agent', 'research-platform', '1-nodejs')
  );
  assert.strictEqual(
    createAgentCreated.body.source.checksum,
    createAgentChecksum('agent', 'research-platform', '1-nodejs')
  );
  const createAgentId = createAgentCreated.body.source.id;
  const createAgentActivated = await dispatch({
    ...auth,
    method: 'POST',
    path: `/v1/sources/${createAgentId}/activate`,
  });
  assert.strictEqual(createAgentActivated.status, 200);
  assert.strictEqual(createAgentActivated.body.source.status, 'active');

  const createAgentDl = await dispatch({
    ...auth,
    method: 'GET',
    path: `/v1/sources/${createAgentId}/bundle`,
  });
  assert.strictEqual(createAgentDl.status, 400);
  assert.strictEqual(createAgentDl.body.error, 'bundle_not_downloadable');

  const {
    streamableHttpBundleUri,
    streamableHttpChecksum,
    PLATFORM_STREAMABLE_HTTP,
  } = require('./admin-http');
  const streamableHttpAgent = await dispatch({
    ...auth,
    method: 'POST',
    path: '/v1/sources',
    body: {
      kind: 'agent',
      name: 'bad-streamable',
      version: '1',
      entrypoint: PLATFORM_STREAMABLE_HTTP,
      runtime: 'nodejs',
      config: { transport: 'streamable_http', mcp_endpoint: 'http://x/mcp' },
    },
  });
  assert.strictEqual(streamableHttpAgent.status, 400);
  assert.strictEqual(streamableHttpAgent.body.error, 'streamableHttp_mcp_only');

  const streamableHttpNoEp = await dispatch({
    ...auth,
    method: 'POST',
    path: '/v1/sources',
    body: {
      kind: 'mcp',
      name: 'no-endpoint',
      version: '1',
      entrypoint: PLATFORM_STREAMABLE_HTTP,
      runtime: 'nodejs',
      config: { transport: 'streamable_http' },
    },
  });
  assert.strictEqual(streamableHttpNoEp.status, 400);
  assert.strictEqual(streamableHttpNoEp.body.error, 'mcp_endpoint_required');

  const streamableHttpCreated = await dispatch({
    ...auth,
    method: 'POST',
    path: '/v1/sources',
    body: {
      kind: 'mcp',
      name: 'sql-mcp-rag',
      version: '1-http',
      entrypoint: PLATFORM_STREAMABLE_HTTP,
      runtime: 'nodejs',
      config: {
        transport: 'streamable_http',
        mcp_endpoint: 'http://sql-mcp.sql-mcp.svc.cluster.local:8080/mcp',
      },
    },
  });
  assert.strictEqual(streamableHttpCreated.status, 201);
  assert.strictEqual(streamableHttpCreated.body.source.entrypoint, PLATFORM_STREAMABLE_HTTP);
  assert.strictEqual(streamableHttpCreated.body.source.function, null);
  assert.strictEqual(streamableHttpCreated.body.source.runtime, 'nodejs');
  assert.strictEqual(
    streamableHttpCreated.body.source.bundle_uri,
    streamableHttpBundleUri('sql-mcp-rag', '1-http')
  );
  assert.strictEqual(
    streamableHttpCreated.body.source.checksum,
    streamableHttpChecksum('sql-mcp-rag', '1-http')
  );
  const streamableHttpId = streamableHttpCreated.body.source.id;
  const streamableHttpActivated = await dispatch({
    ...auth,
    method: 'POST',
    path: `/v1/sources/${streamableHttpId}/activate`,
  });
  assert.strictEqual(streamableHttpActivated.status, 200);
  assert.strictEqual(streamableHttpActivated.body.source.status, 'active');

  const streamableHttpDl = await dispatch({
    ...auth,
    method: 'GET',
    path: `/v1/sources/${streamableHttpId}/bundle`,
  });
  assert.strictEqual(streamableHttpDl.status, 400);
  assert.strictEqual(streamableHttpDl.body.error, 'bundle_not_downloadable');

  const { a2aBundleUri, a2aChecksum, PLATFORM_A2A } = require('./admin-http');
  const a2aMcp = await dispatch({
    ...auth,
    method: 'POST',
    path: '/v1/sources',
    body: {
      kind: 'mcp',
      name: 'bad-a2a',
      version: '1',
      entrypoint: PLATFORM_A2A,
      runtime: 'nodejs',
      config: { a2a_endpoint: 'https://remote.example.com/a2a' },
    },
  });
  assert.strictEqual(a2aMcp.status, 400);
  assert.strictEqual(a2aMcp.body.error, 'a2a_agent_only');

  const a2aNoEp = await dispatch({
    ...auth,
    method: 'POST',
    path: '/v1/sources',
    body: { kind: 'agent', name: 'a2a-no-ep', version: '1', entrypoint: PLATFORM_A2A, runtime: 'nodejs' },
  });
  assert.strictEqual(a2aNoEp.status, 400);
  assert.strictEqual(a2aNoEp.body.error, 'a2a_endpoint_required');

  const a2aPlain = await dispatch({
    ...auth,
    method: 'POST',
    path: '/v1/sources',
    body: {
      kind: 'agent',
      name: 'a2a-plain',
      version: '1',
      entrypoint: PLATFORM_A2A,
      runtime: 'nodejs',
      config: { a2a_endpoint: 'https://remote.example.com/a2a', token: 'plain-secret' },
    },
  });
  assert.strictEqual(a2aPlain.status, 400);
  assert.strictEqual(a2aPlain.body.error, 'a2a_secrets_plaintext_forbidden');

  const a2aCreated = await dispatch({
    ...auth,
    method: 'POST',
    path: '/v1/sources',
    body: {
      kind: 'agent',
      name: 'remote-a2a',
      version: '1',
      entrypoint: PLATFORM_A2A,
      runtime: 'nodejs',
      config: { a2a_endpoint: 'https://remote.example.com/a2a' },
    },
  });
  assert.strictEqual(a2aCreated.status, 201);
  assert.strictEqual(a2aCreated.body.source.entrypoint, PLATFORM_A2A);
  assert.strictEqual(a2aCreated.body.source.function, null);
  assert.strictEqual(a2aCreated.body.source.bundle_uri, a2aBundleUri('remote-a2a', '1'));
  assert.strictEqual(a2aCreated.body.source.checksum, a2aChecksum('remote-a2a', '1'));
  const a2aActivated = await dispatch({
    ...auth,
    method: 'POST',
    path: `/v1/sources/${a2aCreated.body.source.id}/activate`,
  });
  assert.strictEqual(a2aActivated.status, 200);
  assert.strictEqual(a2aActivated.body.source.status, 'active');

  const zipDl = await dispatch({
    ...auth,
    method: 'GET',
    path: `/v1/sources/${sourceId}/bundle`,
  });
  assert.strictEqual(zipDl.status, 200);
  assert.strictEqual(zipDl.body.checksum, goodChecksum);
  assert.strictEqual(zipDl.body.filename, 'agent-demo-1.0.0.zip');
  assert.strictEqual(
    Buffer.from(zipDl.body.content_base64, 'base64').toString('utf8'),
    blob.toString('utf8')
  );
  assert.ok(store.audits.some((a) => a.action === 'source.bundle.download'));

  const secretsList = await dispatch({
    ...auth,
    method: 'GET',
    path: '/v1/secrets',
  });
  assert.strictEqual(secretsList.status, 200);
  assert.ok(Array.isArray(secretsList.body.items));
  assert.ok(
    secretsList.body.items.some((i) => i.secrets_ref === 'k8s:secret/aura-naver-search')
  );
  assert.ok(
    secretsList.body.items.every(
      (i) => i.data == null && i.values == null && Array.isArray(i.keys)
    )
  );

  const secretPut = await dispatch({
    ...auth,
    method: 'PUT',
    path: '/v1/secrets/aura-lab-demo',
    body: {
      data: { token: 's3cret' },
      reason: 'lab create',
    },
  });
  assert.strictEqual(secretPut.status, 200);
  assert.strictEqual(secretPut.body.secret.secrets_ref, 'k8s:secret/aura-lab-demo');
  assert.deepStrictEqual(secretPut.body.secret.keys, ['token']);
  assert.strictEqual(secretPut.body.secret.data, undefined);
  assert.ok(store.audits.some((a) => a.action === 'secret.upsert'));
  assert.ok(rotated.some((e) => e.payload && e.payload.secrets_ref === 'k8s:secret/aura-lab-demo'));
  assert.ok(rotated.every((e) => e.payload && e.payload.value == null && e.payload.data == null));
  assert.ok(!JSON.stringify(rotated).includes('s3cret'));

  const secretMerge = await dispatch({
    ...auth,
    method: 'PUT',
    path: '/v1/secrets/aura-lab-demo',
    body: { data: { token: '', extra: 'x' }, merge: true },
  });
  assert.strictEqual(secretMerge.status, 200);
  assert.deepStrictEqual(secretMerge.body.secret.keys.sort(), ['extra', 'token']);

  const badName = await dispatch({
    ...auth,
    method: 'PUT',
    path: '/v1/secrets/Bad_Name',
    body: { data: { a: '1' } },
  });
  assert.strictEqual(badName.status, 400);

  const ephemeralCreated = await dispatch({
    ...auth,
    method: 'POST',
    path: '/v1/sources',
    body: {
      kind: 'agent',
      name: 'ephemeral-demo',
      version: '0.0.1',
      entrypoint: PLATFORM_CREATE_AGENT,
      runtime: 'nodejs',
      ephemeral: true,
      config: { system_prompt: 'test' },
    },
  });
  assert.strictEqual(ephemeralCreated.status, 201);
  assert.strictEqual(ephemeralCreated.body.source.ephemeral, true);
  const ephemeralId = ephemeralCreated.body.source.id;
  assert.strictEqual(
    (await dispatch({ ...auth, method: 'POST', path: `/v1/sources/${ephemeralId}/activate` }))
      .status,
    200
  );
  const listedDefault = await dispatch({ ...auth, method: 'GET', path: '/v1/sources' });
  assert.strictEqual(listedDefault.status, 200);
  assert.ok(
    !(listedDefault.body.sources || []).some((s) => s.id === ephemeralId),
    'default list hides ephemeral'
  );
  const listedAll = await dispatch({
    ...auth,
    method: 'GET',
    path: '/v1/sources',
    query: { ephemeral: 'true' },
  });
  assert.ok((listedAll.body.sources || []).some((s) => s.id === ephemeralId));
  const published = await dispatch({
    ...auth,
    method: 'POST',
    path: `/v1/sources/${ephemeralId}/publish`,
  });
  assert.strictEqual(published.status, 200);
  assert.strictEqual(published.body.source.ephemeral, false);
  assert.ok(store.audits.some((a) => a.action === 'source.publish'));
  const listedAfter = await dispatch({ ...auth, method: 'GET', path: '/v1/sources' });
  assert.ok((listedAfter.body.sources || []).some((s) => s.id === ephemeralId));

  const aged = await dispatch({
    ...auth,
    method: 'POST',
    path: '/v1/sources',
    body: {
      kind: 'agent',
      name: 'ephemeral-aged',
      version: '0.0.1',
      entrypoint: PLATFORM_CREATE_AGENT,
      runtime: 'nodejs',
      ephemeral: true,
    },
  });
  const agedId = aged.body.source.id;
  await dispatch({ ...auth, method: 'POST', path: `/v1/sources/${agedId}/activate` });
  const agedRow = store.sources.find((s) => s.id === agedId);
  agedRow.created_at = new Date(Date.now() - 8 * 86400000).toISOString();
  const gc = await dispatch({
    ...auth,
    method: 'POST',
    path: '/v1/sources/ephemeral/gc',
    body: { max_age_days: 7 },
  });
  assert.strictEqual(gc.status, 200);
  assert.ok(gc.body.retired.includes(agedId));
  assert.strictEqual(agedRow.status, 'retired');

  const favPrincipal = {
    ...auth,
    headers: { 'x-aura-tenant-id': TENANT_A, 'x-aura-principal-id': 'gallery-user' },
  };
  const favEmpty = await dispatch({ ...favPrincipal, method: 'GET', path: '/v1/favorites' });
  assert.strictEqual(favEmpty.status, 200);
  assert.deepStrictEqual(favEmpty.body.favorites, []);
  const favPut = await dispatch({
    ...favPrincipal,
    method: 'PUT',
    path: `/v1/favorites/${ephemeralId}`,
  });
  assert.strictEqual(favPut.status, 200);
  assert.strictEqual(favPut.body.favorite, true);
  const favList = await dispatch({ ...favPrincipal, method: 'GET', path: '/v1/favorites' });
  assert.strictEqual(favList.body.favorites.length, 1);
  assert.strictEqual(favList.body.favorites[0].source_meta_id, ephemeralId);
  const favDel = await dispatch({
    ...favPrincipal,
    method: 'DELETE',
    path: `/v1/favorites/${ephemeralId}`,
  });
  assert.strictEqual(favDel.status, 200);
  assert.strictEqual(favDel.body.favorite, false);

  const { dispatch: dispatchAttach } = createAdminHandlers({
    client: store,
    authenticate: () => ({ ok: true, actor: 'ops' }),
    transit: createMockTransit(),
    objectStore: {
      async getObject() {
        return null;
      },
      async presignPut({ bundle_uri }) {
        return {
          upload_url: `https://example.invalid/upload`,
          bundle_uri,
          headers: { 'content-type': 'application/octet-stream' },
        };
      },
      presignPutRef({ content_uri, content_type }) {
        return {
          upload_url: 'https://example.invalid/ref-put',
          content_uri,
          headers: {
            Authorization: 'sig',
            'content-type': content_type || 'application/octet-stream',
          },
        };
      },
      async putRefObject() {
        return { size_bytes: 1 };
      },
    },
  });
  const attachAuth = { ...auth, headers: { ...auth.headers, 'x-aura-principal-id': 'attach-user' } };
  const attachPre = await dispatchAttach({
    ...attachAuth,
    method: 'POST',
    path: '/v1/attachments/presign',
    body: {
      name: 'note.txt',
      content_type: 'text/plain',
      size_bytes: 12,
    },
  });
  assert.strictEqual(attachPre.status, 410);
  assert.strictEqual(attachPre.body.error, 'plaintext_upload_forbidden');
  const attachPut = await dispatchAttach({
    ...attachAuth,
    method: 'POST',
    path: '/v1/attachments',
    body: {
      name: 'note.txt',
      content_type: 'text/plain',
      size_bytes: 12,
      content_base64: Buffer.from('hello world!').toString('base64'),
    },
  });
  assert.strictEqual(attachPut.status, 200);
  assert.ok(attachPut.body.content_ref.key.includes('/refs/'));
  assert.strictEqual(attachPut.body.content_ref.enc.alg, 'AES-256-GCM');
  assert.ok(!attachPut.body.upload_url);
  assert.deepStrictEqual(store.attachments, [
    { object_key: attachPut.body.content_ref.key, principal_id: 'attach-user' },
  ]);
  const attachBad = await dispatchAttach({
    ...attachAuth,
    method: 'POST',
    path: '/v1/attachments',
    body: {
      name: 'x.bin',
      content_type: 'application/octet-stream',
      size_bytes: 1,
      content_base64: Buffer.from('x').toString('base64'),
    },
  });
  assert.strictEqual(attachBad.status, 400);

  const fbPrincipal = {
    ...auth,
    headers: { 'x-aura-tenant-id': TENANT_A, 'x-aura-principal-id': 'fb-user' },
  };
  const fbPut = await dispatch({
    ...fbPrincipal,
    method: 'PUT',
    path: '/v1/feedback',
    body: {
      session_id: 'sess-1',
      message_id: 'msg-1',
      rating: 'up',
      run_id: 'run-1',
    },
  });
  assert.strictEqual(fbPut.status, 200);
  assert.strictEqual(fbPut.body.feedback.rating, 'up');
  const fbList = await dispatch({
    ...fbPrincipal,
    method: 'GET',
    path: '/v1/feedback',
    query: { session_id: 'sess-1' },
  });
  assert.strictEqual(fbList.body.feedback.length, 1);
  const fbDel = await dispatch({
    ...fbPrincipal,
    method: 'DELETE',
    path: '/v1/feedback/msg-1',
  });
  assert.strictEqual(fbDel.status, 200);
  assert.ok(store.audits.some((a) => a.action === 'feedback.upsert'));
  assert.ok(store.audits.some((a) => a.action === 'feedback.clear'));

  await bundleInputsCases();
  await bundleIdentityCases();
  await retireDependencyCases();

  console.log('admin-http.selftest: PASS');
}

/** Bundle input items: register / activate gate / overlay / shared secrets (bundle-inputs-user-secrets.md §5.2). */
async function bundleInputsCases() {
  const store = createMemoryStore();
  const inputStore = createMemorySecretsStore({}, { namespace: 'aura-mcp-secrets' });
  const blob = Buffer.from('notion-bundle');
  const checksum = 'sha256:' + crypto.createHash('sha256').update(blob).digest('hex');
  const sharedRotated = [];
  const { dispatch } = createAdminHandlers({
    client: store,
    secretsStore: createMemorySecretsStore(),
    inputSecretsStore: inputStore,
    authenticate: (t) => (t === 'Bearer ops-token' ? { ok: true, actor: 'ops@aura' } : { ok: false }),
    objectStore: { async getObject() { return blob; } },
    publishSecretsRotated: async (event) => {
      sharedRotated.push(event);
    },
  });
  const auth = { authorization: 'Bearer ops-token', headers: { 'x-aura-tenant-id': TENANT_A } };
  const inputs = [
    { name: 'api_base', type: 'url', required: true },
    { name: 'admin_token', type: 'string', secret: true, required: true },
    { name: 'notion_token', type: 'string', secret: true, required: true, user_editable: true },
  ];
  const base = {
    kind: 'mcp',
    runtime: 'nodejs',
    entrypoint: 'index.js:createMcp',
    bundle_uri: uriOf('mcp', 'notion', '1'),
    checksum,
  };

  // Shared secret goes to aura-mcp-secrets with tenant labels; listed under scope=shared.
  const shared = await dispatch({
    ...auth,
    method: 'PUT',
    path: '/v1/secrets/notion-admin',
    body: { scope: 'shared', data: { token: 'adm' } },
  });
  assert.strictEqual(shared.status, 200);
  assert.strictEqual(shared.body.secret.secrets_ref, 'k8s:secret/aura-mcp-secrets/notion-admin');
  assert.ok(!JSON.stringify(shared.body).includes('adm"'));
  assert.ok(
    sharedRotated.some(
      (e) => e.payload && e.payload.secrets_ref === 'k8s:secret/aura-mcp-secrets/notion-admin'
    )
  );
  assert.ok(sharedRotated.every((e) => e.payload && e.payload.value == null && e.payload.data == null));
  assert.ok(!JSON.stringify(sharedRotated).includes('"adm"'));
  const sharedList = await dispatch({ ...auth, method: 'GET', path: '/v1/secrets', query: { scope: 'shared' } });
  assert.deepStrictEqual(sharedList.body.items.map((i) => i.name), ['notion-admin']);

  // Schema violation / secret value in config / foreign ref.
  const badSchema = await dispatch({
    ...auth, method: 'POST', path: '/v1/sources',
    body: { ...base, name: 'notion', version: '0', bundle_uri: uriOf('mcp', 'notion', '0'), inputs: [{ name: 'Bad Name' }] },
  });
  assert.strictEqual(badSchema.status, 400);
  assert.strictEqual(badSchema.body.error, 'inputs_schema_invalid');
  const secretInCfg = await dispatch({
    ...auth, method: 'POST', path: '/v1/sources',
    body: { ...base, name: 'notion', version: '0', bundle_uri: uriOf('mcp', 'notion', '0'), inputs, config: { admin_token: 'plain' } },
  });
  assert.strictEqual(secretInCfg.status, 400);
  await inputStore.upsert({ name: 'other-tenant', data: { token: 'x' }, labels: { 'aura.secret/scope': 'shared', 'aura.secret/tenant': 'someone-else' } });
  const foreign = await dispatch({
    ...auth, method: 'POST', path: '/v1/sources',
    body: { ...base, name: 'notion', version: '0', bundle_uri: uriOf('mcp', 'notion', '0'), inputs, secret_refs: { admin_token: 'k8s:secret/aura-mcp-secrets/other-tenant#token' } },
  });
  assert.strictEqual(foreign.status, 403);
  assert.strictEqual(foreign.body.error, 'secret_forbidden');

  // Item definitions work for every kind/runtime; secret / user_editable only for mcp nodejs|python.
  const agentSecret = await dispatch({
    ...auth, method: 'POST', path: '/v1/sources',
    body: { ...base, kind: 'agent', name: 'helper', version: '0', bundle_uri: uriOf('agent', 'helper', '0'), inputs },
  });
  assert.strictEqual(agentSecret.status, 400);
  assert.strictEqual(agentSecret.body.error, 'inputs_capability_unsupported');
  assert.deepStrictEqual(agentSecret.body.inputs, ['admin_token', 'notion_token']);
  const agentPlainInputs = [
    { name: 'tone', type: 'select', options: ['formal', 'casual'], label: 'Tone', required: true },
    { name: 'max_items', type: 'number', description: 'Max list size' },
  ];
  const agentPlain = await dispatch({
    ...auth, method: 'POST', path: '/v1/sources',
    body: { ...base, kind: 'agent', name: 'helper', version: '1', bundle_uri: uriOf('agent', 'helper', '1'), inputs: agentPlainInputs },
  });
  assert.strictEqual(agentPlain.status, 201);
  assert.deepStrictEqual(agentPlain.body.source.inputs, agentPlainInputs);
  const agentBlocked = await dispatch({ ...auth, method: 'POST', path: `/v1/sources/${agentPlain.body.source.id}/activate` });
  assert.strictEqual(agentBlocked.status, 422);
  assert.deepStrictEqual(agentBlocked.body.inputs, ['tone']);

  // Registered without admin values → activate blocked for locked required items only.
  const created = await dispatch({
    ...auth, method: 'POST', path: '/v1/sources',
    body: { ...base, name: 'notion', version: '1', bundle_uri: uriOf('mcp', 'notion', '1'), inputs },
  });
  assert.strictEqual(created.status, 201);
  assert.deepStrictEqual(created.body.source.inputs, inputs);
  const blocked = await dispatch({ ...auth, method: 'POST', path: `/v1/sources/${created.body.source.id}/activate` });
  assert.strictEqual(blocked.status, 422);
  assert.strictEqual(blocked.body.error, 'inputs_admin_value_missing');
  assert.deepStrictEqual(blocked.body.inputs, ['api_base', 'admin_token']);

  const good = await dispatch({
    ...auth, method: 'POST', path: '/v1/sources',
    body: {
      ...base, name: 'notion', version: '2', bundle_uri: uriOf('mcp', 'notion', '2'), inputs,
      config: { api_base: 'https://api.notion.com' },
      secret_refs: { admin_token: 'k8s:secret/aura-mcp-secrets/notion-admin#token' },
    },
  });
  assert.strictEqual(good.status, 201);
  const sid = good.body.source.id;
  assert.strictEqual((await dispatch({ ...auth, method: 'POST', path: `/v1/sources/${sid}/activate` })).status, 200);
  const got = await dispatch({ ...auth, method: 'GET', path: `/v1/sources/${sid}` });
  assert.deepStrictEqual(got.body.source.secret_refs, { admin_token: 'k8s:secret/aura-mcp-secrets/notion-admin#token' });

  // Legacy top-level secrets_ref column is removed; overlays use user_meta_items (secret_refs / items).
  const ov = await dispatch({
    ...auth, method: 'PUT', path: `/v1/sources/${sid}/overlays/alice`,
    body: { secrets_ref: 'k8s:secret/aura-naver-search' },
  });
  assert.strictEqual(ov.status, 400);
  assert.strictEqual(ov.body.error, 'legacy_secrets_ref_removed');

  const ovShared = await dispatch({
    ...auth, method: 'PUT', path: `/v1/sources/${sid}/overlays/vendor-acme`,
    body: {
      visibility: 'tenant',
      secret_refs: { admin_token: 'k8s:secret/aura-mcp-secrets/notion-admin#token' },
    },
  });
  assert.strictEqual(ovShared.status, 200);
  assert.strictEqual(ovShared.body.overlay.visibility, 'tenant');
  assert.deepStrictEqual(ovShared.body.overlay.secret_refs, {
    admin_token: 'k8s:secret/aura-mcp-secrets/notion-admin#token',
  });
}

/** Bundle identity: name = lineage · agent owner · input contract (bundle-identity.md §2). */
async function bundleIdentityCases() {
  const store = createMemoryStore();
  const { dispatch } = createAdminHandlers({
    client: store,
    secretsStore: createMemorySecretsStore(),
    inputSecretsStore: createMemorySecretsStore({}, { namespace: 'aura-mcp-secrets' }),
    authenticate: (t) => (t === 'Bearer ops-token' ? { ok: true, actor: 'ops@aura' } : { ok: false }),
  });
  const as = (principal) => ({
    authorization: 'Bearer ops-token',
    headers: { 'x-aura-tenant-id': TENANT_A, ...(principal ? { 'x-aura-principal-id': principal } : {}) },
  });
  const agent = (name, version, extra = {}) => ({
    kind: 'agent', name, version, entrypoint: 'aura:createAgent', runtime: 'nodejs', ...extra,
  });

  // Alice owns "helper"; she may add versions, Bob may not (even with a fresh version string).
  const a1 = await dispatch({ ...as('alice'), method: 'POST', path: '/v1/sources', body: agent('helper', '1') });
  assert.strictEqual(a1.status, 201);
  const a2 = await dispatch({ ...as('alice'), method: 'POST', path: '/v1/sources', body: agent('helper', '2') });
  assert.strictEqual(a2.status, 201);
  const b1 = await dispatch({ ...as('bob'), method: 'POST', path: '/v1/sources', body: agent('helper', '3') });
  assert.strictEqual(b1.status, 409);
  assert.deepStrictEqual(b1.body, { error: 'name_taken' });
  assert.strictEqual(store.sources.filter((s) => s.name === 'helper').length, 2);
  // Same name, other tenant: independent lineage.
  const otherTenant = await dispatch({
    authorization: 'Bearer ops-token',
    headers: { 'x-aura-tenant-id': TENANT_B, 'x-aura-principal-id': 'bob' },
    method: 'POST', path: '/v1/sources', body: agent('helper', '1'),
  });
  assert.strictEqual(otherTenant.status, 201);
  // Duplicate version by the owner is still version_exists.
  const dup = await dispatch({ ...as('alice'), method: 'POST', path: '/v1/sources', body: agent('helper', '2') });
  assert.strictEqual(dup.status, 409);
  assert.strictEqual(dup.body.error, 'version_exists');

  // MCP: tenant-owned; bindings are per version id, so an item may change type/secret.
  const mcp = (version, inputs) => ({
    kind: 'mcp', name: 'notion', version, runtime: 'nodejs', entrypoint: 'aura:streamableHttp',
    config: { mcp_endpoint: 'https://mcp.example/notion' }, inputs,
  });
  const m1 = await dispatch({
    ...as(null), method: 'POST', path: '/v1/sources',
    body: mcp('1', [{ name: 'token', type: 'string', secret: true, user_editable: true }]),
  });
  assert.strictEqual(m1.status, 201);
  const m2 = await dispatch({
    ...as(null), method: 'POST', path: '/v1/sources',
    body: mcp('2', [{ name: 'workspace', type: 'string', user_editable: true }]),
  });
  assert.strictEqual(m2.status, 201);
  const m3 = await dispatch({
    ...as(null), method: 'POST', path: '/v1/sources',
    body: mcp('3', [{ name: 'token', type: 'string', user_editable: true }]),
  });
  assert.strictEqual(m3.status, 201);
  const m4 = await dispatch({
    ...as(null), method: 'POST', path: '/v1/sources',
    body: mcp('4', [
      { name: 'token', type: 'string', secret: true, user_editable: true, required: true },
      { name: 'workspace', type: 'string', user_editable: true },
    ]),
  });
  assert.strictEqual(m4.status, 201);
}

/** Retire is blocked while active agents pin the version (bundle-identity.md §6). */
async function retireDependencyCases() {
  const PLATFORM = '00000000-0000-4000-a000-000000000001';
  const store = createMemoryStore();
  const { dispatch } = createAdminHandlers({
    client: store,
    secretsStore: createMemorySecretsStore(),
    inputSecretsStore: createMemorySecretsStore({}, { namespace: 'aura-mcp-secrets' }),
    authenticate: (t) => (t === 'Bearer ops-token' ? { ok: true, actor: 'ops@aura' } : { ok: false }),
  });
  const as = (tenant, principal) => ({
    authorization: 'Bearer ops-token',
    headers: { 'x-aura-tenant-id': tenant, ...(principal ? { 'x-aura-principal-id': principal } : {}) },
  });
  const seed = (tenant, kind, name, version, config = {}, extra = {}) => {
    const row = {
      id: crypto.randomUUID(), tenant_id: tenant, kind, name, version,
      entrypoint: kind === 'agent' ? 'aura:createAgent' : 'main:factory', runtime: 'nodejs',
      status: 'active', ephemeral: false, config, created_at: new Date().toISOString(), ...extra,
    };
    store.sources.push(row);
    return row;
  };
  const retire = (tenant, id, body, principal) =>
    dispatch({ ...as(tenant, principal), method: 'POST', path: `/v1/sources/${id}/retire`, body });

  // MCP pinned by an active agent → 409 with the dependent; nothing changes.
  const notion2 = seed(TENANT_A, 'mcp', 'notion', '2');
  const notion8 = seed(TENANT_A, 'mcp', 'notion', '8');
  const user = seed(TENANT_A, 'agent', 'notion-assistant', '1', {
    tools: [{ server: 'notion', version: '2' }], display_name: 'Notion 비서',
  });
  seed(TENANT_A, 'agent', 'draft', '1', { tools: [{ server: 'notion', version: '8' }] }, { ephemeral: true });
  const blocked = await retire(TENANT_A, notion2.id, { reason: 'cleanup' });
  assert.strictEqual(blocked.status, 409);
  assert.strictEqual(blocked.body.error, 'source_in_use');
  assert.deepStrictEqual(blocked.body.dependents, [
    { id: user.id, tenant_id: TENANT_A, name: 'notion-assistant', version: '1', display_name: 'Notion 비서' },
  ]);
  assert.strictEqual(notion2.status, 'active');
  assert.ok(!store.audits.some((a) => a.action === 'source.retire' && a.resource_id === notion2.id));

  // Only an ephemeral draft pins v8 → not blocking.
  assert.strictEqual((await retire(TENANT_A, notion8.id, { reason: 'cleanup' })).status, 200);
  assert.strictEqual(notion8.status, 'retired');

  // Validation still comes first: no reason → 400 even when in use.
  assert.strictEqual((await retire(TENANT_A, notion2.id, {})).status, 400);

  // force → retired; audit records who still pinned it.
  const forced = await retire(TENANT_A, notion2.id, { reason: 'cleanup', force: true });
  assert.strictEqual(forced.status, 200);
  assert.strictEqual(notion2.status, 'retired');
  const audit = store.audits.find((a) => a.action === 'source.retire' && a.resource_id === notion2.id);
  assert.ok(audit && /force/.test(audit.reason) && audit.reason.includes('notion-assistant@1'), audit && audit.reason);

  // Agent pinned as a sub_agent → 409; once the parent is retired, the child retires.
  const child = seed(TENANT_A, 'agent', 'helper', '1', { owner_principal_id: 'alice' });
  const parent = seed(TENANT_A, 'agent', 'lead', '1', {
    owner_principal_id: 'bob', sub_agents: [{ name: 'helper', version: '1', description: 'x' }],
  });
  const childBlocked = await retire(TENANT_A, child.id, { reason: 'mine' }, 'alice');
  assert.strictEqual(childBlocked.status, 409);
  assert.deepStrictEqual(childBlocked.body.dependents.map((d) => d.id), [parent.id]);
  // Self-service (principal) cannot force past someone else's agent.
  const selfForce = await retire(TENANT_A, child.id, { reason: 'mine', force: true }, 'alice');
  assert.strictEqual(selfForce.status, 409);
  assert.strictEqual(child.status, 'active');
  assert.strictEqual((await retire(TENANT_A, parent.id, { reason: 'gone' }, 'bob')).status, 200);
  assert.strictEqual((await retire(TENANT_A, child.id, { reason: 'mine' }, 'alice')).status, 200);

  // Other tenants' agents do not pin a tenant-owned MCP.
  const tavilyA = seed(TENANT_A, 'mcp', 'tavily', '1');
  seed(TENANT_B, 'agent', 'researcher', '1', { tools: [{ server: 'tavily', version: '1' }] });
  assert.strictEqual((await retire(TENANT_A, tavilyA.id, { reason: 'x' })).status, 200);

  // Platform MCP: agents in every tenant count, unless that tenant has its own row of that version.
  store.tenants.push(
    { id: TENANT_A, display_name: 'a' },
    { id: TENANT_B, display_name: 'b' },
    { id: PLATFORM, display_name: 'platform' }
  );
  const shared = seed(PLATFORM, 'mcp', 'gmail', '3');
  const userB = seed(TENANT_B, 'agent', 'mailer', '1', { tools: [{ server: 'gmail', version: '3' }] });
  const platBlocked = await retire(PLATFORM, shared.id, { reason: 'x' });
  assert.strictEqual(platBlocked.status, 409);
  assert.deepStrictEqual(platBlocked.body.dependents.map((d) => [d.id, d.tenant_id]), [[userB.id, TENANT_B]]);
  // Tenant B registers its own gmail@3 → B's agent resolves that one; the platform row is free.
  seed(TENANT_B, 'mcp', 'gmail', '3');
  assert.strictEqual((await retire(PLATFORM, shared.id, { reason: 'x' })).status, 200);
}

async function egressRegistration() {
  const store = createMemoryStore();
  const roles = { ops: { ok: true, actor: 'ops', role: 'ops' }, chat: { ok: true, actor: 'alice', role: 'user', tenant_id: TENANT_A, principal_id: 'alice' } };
  const h = createAdminHandlers({ client: store.client || store, authenticate: (t) => roles[String(t).replace('Bearer ', '')] || { ok: false } });
  const call = (who, method, path, body) =>
    h.dispatch({ method, path, authorization: `Bearer ${who}`, headers: { 'x-aura-tenant-id': TENANT_A }, body });
  const bundle = (name, extra) => ({
    kind: 'mcp', name, version: '1', entrypoint: 'main:factory',
    bundle_uri: uriOf('mcp', name, '1'), checksum: `sha256:${'a'.repeat(64)}`, ...extra,
  });
  const audits = (store.client || store).audits;

  const made = await call('ops', 'POST', '/v1/sources', bundle('gmail', { egress_hosts: ['GMAIL.googleapis.com', 'oauth2.googleapis.com:443'] }));
  assert.strictEqual(made.status, 201);
  const hosts = ['gmail.googleapis.com:443', 'oauth2.googleapis.com:443'];
  assert.deepStrictEqual(made.body.source.egress_hosts, hosts);
  assert.deepStrictEqual(audits.at(-1).detail, { egress_hosts: hosts });
  const plain = await call('ops', 'POST', '/v1/sources', bundle('plain'));
  assert.strictEqual(plain.body.source.egress_hosts, null);
  const inside = await call('ops', 'POST', '/v1/sources', bundle('bad', { egress_hosts: ['aura-pg-rw.aura.svc:5432'] }));
  assert.deepStrictEqual([inside.status, inside.body.error], [400, 'egress_host_internal']);

  // Remote endpoints register their own address; in-cluster ones do not need it.
  const remote = (name, mcp_endpoint) => ({ kind: 'mcp', name, version: '1', entrypoint: 'aura:streamableHttp', config: { mcp_endpoint } });
  const ext = await call('ops', 'POST', '/v1/sources', remote('ext', 'https://mcp.example.com/rpc'));
  assert.deepStrictEqual(ext.body.source.egress_hosts, ['mcp.example.com:443']);
  const incluster = await call('ops', 'POST', '/v1/sources', remote('in', 'http://sql-mcp.sql-mcp.svc.cluster.local:8080/mcp'));
  assert.strictEqual(incluster.body.source.egress_hosts, null);

  // Chat users can create built-in agents, but never open an address.
  const chat = await call('chat', 'POST', '/v1/sources', {
    kind: 'agent', name: 'mine', version: '1', entrypoint: 'aura:createAgent', egress_hosts: ['evil.com'],
  });
  assert.deepStrictEqual([chat.status, chat.body.error], [403, 'egress_admin_only']);
  const chatA2a = await call('chat', 'POST', '/v1/sources', {
    kind: 'agent', name: 'a2a', version: '1', entrypoint: 'aura:a2a', config: { a2a_endpoint: 'https://evil.com/a2a' },
  });
  assert.deepStrictEqual([chatA2a.status, chatA2a.body.error], [403, 'registration_admin_only']);
  const id = made.body.source.id;
  assert.strictEqual((await call('chat', 'PUT', `/v1/sources/${id}/egress`, { egress_hosts: ['evil.com'] })).status, 403);

  // Edit, with before/after in the audit trail.
  const put = await call('ops', 'PUT', `/v1/sources/${id}/egress`, { egress_hosts: ['slack.com'] });
  assert.deepStrictEqual([put.status, put.body.egress_hosts], [200, ['slack.com:443']]);
  assert.deepStrictEqual([audits.at(-1).action, audits.at(-1).detail], ['source.egress', { before: hosts, after: ['slack.com:443'] }]);
  assert.strictEqual((await call('ops', 'PUT', `/v1/sources/${id}/egress`, {})).status, 400);
  assert.strictEqual((await call('ops', 'PUT', `/v1/sources/${crypto.randomUUID()}/egress`, { egress_hosts: [] })).status, 404);
  assert.deepStrictEqual((await call('ops', 'PUT', `/v1/sources/${id}/egress`, { egress_hosts: [] })).body.egress_hosts, []);
}

async function bundleScan() {
  const store = createMemoryStore();
  const objects = new Map();
  const roles = { ops: { ok: true, actor: 'ops', role: 'ops' }, chat: { ok: true, actor: 'alice', role: 'user', tenant_id: TENANT_A, principal_id: 'alice' } };
  const make = (extra = {}) => createAdminHandlers({
    client: store,
    objectStore: { getObject: async (uri) => objects.get(uri) || null },
    authenticate: (t) => roles[String(t).replace('Bearer ', '')] || { ok: false },
    ...extra,
  });
  const caller = (h) => (who, method, path, body, tenant = TENANT_A) =>
    h.dispatch({ method, path, authorization: `Bearer ${who}`, headers: { 'x-aura-tenant-id': tenant }, body });
  const call = caller(make());
  const bundle = (name, code, extra) => {
    const buf = Buffer.from(code);
    objects.set(uriOf('mcp', name, '1'), buf);
    return {
      kind: 'mcp', name, version: '1', entrypoint: 'main:factory', bundle_uri: uriOf('mcp', name, '1'),
      checksum: `sha256:${crypto.createHash('sha256').update(buf).digest('hex')}`, ...extra,
    };
  };
  const key = `AKIA${'Q7ZP2LX9VB4NC8RT'}`;

  // Registration already shows what the scan found.
  const code = `const k = '${key}';\nrequire('child_process');\nfetch('https://slack.com/api');`;
  const made = await call('ops', 'POST', '/v1/sources', bundle('risky', code));
  assert.strictEqual(made.status, 201);
  assert.deepStrictEqual(made.body.scan.counts, { hardcoded_secret: 1, command_exec: 1, unregistered_host: 1 });
  const id = made.body.source.id;

  // Warnings do not stop activation; the audit trail keeps counts only.
  const on = await call('ops', 'POST', `/v1/sources/${id}/activate`);
  assert.deepStrictEqual([on.status, on.body.source.status, on.body.scan.total], [200, 'active', 3]);
  assert.deepStrictEqual(store.audits.at(-1).detail, {
    scan: { status: 'done', error: null, counts: { hardcoded_secret: 1, command_exec: 1, unregistered_host: 1 } },
  });
  const seen = await call('ops', 'GET', `/v1/sources/${id}/scan`);
  assert.deepStrictEqual(seen.body.scan.findings.map((f) => [f.rule, f.file, f.line, f.action]), [
    ['hardcoded_secret', 'main.js', 1, 'warn'],
    ['command_exec', 'main.js', 2, 'warn'],
    ['unregistered_host', 'main.js', 3, 'warn'],
  ]);

  // Registering the address clears its warning without a new scan.
  await call('ops', 'PUT', `/v1/sources/${id}/egress`, { egress_hosts: ['slack.com'] });
  assert.strictEqual((await call('ops', 'GET', `/v1/sources/${id}/scan`)).body.scan.total, 2);
  const list = await call('ops', 'GET', '/v1/bundle-scans');
  assert.deepStrictEqual(list.body.scans.map((s) => [s.source_id, s.total, s.findings]), [[id, 2, undefined]]);

  // An active version can be scanned again, and stays active.
  const again = await call('ops', 'POST', `/v1/sources/${id}/scan`);
  assert.deepStrictEqual([again.status, again.body.scan.total], [200, 2]);
  assert.strictEqual(store.audits.at(-1).action, 'source.scan');
  assert.strictEqual(store.sources[0].status, 'active');
  objects.delete(uriOf('mcp', 'risky', '1'));
  const gone = await call('ops', 'POST', `/v1/sources/${id}/scan`);
  assert.deepStrictEqual([gone.body.scan.status, gone.body.scan.error], ['failed', 'bundle_missing'], 'not a pass');

  assert.strictEqual((await call('ops', 'POST', `/v1/sources/${crypto.randomUUID()}/scan`)).status, 404);
  assert.strictEqual((await call('ops', 'POST', '/v1/sources/nope/scan')).status, 404);
  assert.strictEqual((await call('ops', 'GET', `/v1/sources/${id}/scan`, undefined, TENANT_B)).status, 404);
  assert.deepStrictEqual((await call('ops', 'GET', '/v1/bundle-scans', undefined, TENANT_B)).body.scans, []);
  for (const [m, p] of [['GET', '/v1/bundle-scans'], ['GET', `/v1/sources/${id}/scan`], ['POST', `/v1/sources/${id}/scan`]]) {
    assert.strictEqual((await call('chat', m, p)).status, 403, `${m} ${p} is for ops`);
  }
  const platform = await call('ops', 'POST', '/v1/sources', { kind: 'agent', name: 'a', version: '1', entrypoint: 'aura:createAgent' });
  assert.strictEqual(platform.body.scan, undefined);
  assert.strictEqual((await call('ops', 'GET', `/v1/sources/${platform.body.source.id}/scan`)).body.scannable, false);
  assert.strictEqual((await call('ops', 'POST', `/v1/sources/${platform.body.source.id}/scan`)).body.error, 'bundle_not_scannable');
  assert.strictEqual((await call('ops', 'POST', `/v1/sources/${platform.body.source.id}/activate`)).status, 200);

  // A scan that crashes, or a result that cannot be stored, does not stop activation either.
  const crash = caller(make({ scanBundle: async () => { throw new Error('boom'); } }));
  store.scansBroken = true;
  const log = console.error;
  console.error = () => {};
  const b2 = (await crash('ops', 'POST', '/v1/sources', bundle('two', '1'))).body.source;
  const on2 = await crash('ops', 'POST', `/v1/sources/${b2.id}/activate`);
  console.error = log;
  store.scansBroken = false;
  assert.deepStrictEqual([on2.status, on2.body.scan.status, on2.body.scan.error], [200, 'failed', 'scan_error']);

  // Later: a rule switched to 'deny' refuses, and so does a bundle that could not be scanned.
  const { RULES } = require('./bundle-scan-rules');
  const bundleScanRules = { ...RULES, command_exec: { action: 'deny' } };
  const strict = caller(make({ bundleScanRules }));
  const b3 = (await strict('ops', 'POST', '/v1/sources', bundle('three', "require('child_process')"))).body.source;
  const no = await strict('ops', 'POST', `/v1/sources/${b3.id}/activate`);
  assert.deepStrictEqual([no.status, no.body], [422, { error: 'bundle_scan_denied', rules: ['command_exec'] }]);
  assert.strictEqual(store.sources.find((s) => s.id === b3.id).status, 'pending');
  const b4 = (await strict('ops', 'POST', '/v1/sources', bundle('four', "x = 'open"))).body.source;
  assert.strictEqual((await strict('ops', 'POST', `/v1/sources/${b4.id}/activate`)).body.error, 'bundle_scan_incomplete');
  const b5 = (await strict('ops', 'POST', '/v1/sources', bundle('five', "eval('1')"))).body.source;
  assert.strictEqual((await strict('ops', 'POST', `/v1/sources/${b5.id}/activate`)).status, 200);
}

main().then(egressRegistration).then(bundleScan).catch((err) => {
  console.error(err);
  process.exit(1);
});
