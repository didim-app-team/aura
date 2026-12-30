'use strict';

/**
 * svc-control admin HTTP handlers (M6 ops-only).
 * Contract: deploy/docs/admin-ui.md · ARCHITECTURE §6.1.1
 */

const crypto = require('crypto');
const { withTenantTx } = require('./tenant-tx');
const { emitSecretsRotated } = require('./secrets-rotated');
const { toSecretsRef } = require('./secrets-store');
const {
  enforceFromEnv,
  filterSourcesForPrincipal,
  platformTenantIdFromEnv,
  isPlatformCatalogRow,
} = require('./acl-enforce');
const { proxyChatHistory } = require('./chat-history-proxy');
const {
  listFavorites,
  putFavorite,
  deleteFavorite,
  principalFromHeaders,
} = require('./favorites');
const { presignAttachment } = require('./attachments');
const { createErasure, getErasure, listErasures, approveErasure, cancelErasure } = require('./erasures');
const { listFeedback, upsertFeedback, clearFeedback } = require('./feedback');
const {
  getMe,
  patchMe,
  listMyGroups,
  setSourceVisibility,
  summarizeSourceForList,
  checkInheritRequest,
  inheritedConfig,
  inheritVersionState,
  lockLineage,
  isEditDraft,
} = require('./self-service');
const {
  listPrincipals,
  upsertPrincipal,
  patchPrincipal,
  listGroups,
  createGroup,
  deleteGroup,
  listGroupMembers,
  putGroupMember,
  deleteGroupMember,
  getSourceAcl,
  putSourceAcl,
  deleteSourceAclRow,
} = require('./acl-admin');
const { isChatUserPath, mintHmacToken } = require('./principal-hmac');
const { createEvaluations } = require('./evaluations');
const { checkRead, checkChange, checkUserRegistration } = require('./source-access');
const {
  assertInputCapabilities,
  validateInputs,
  validateAdminValues,
  adminValueMissing,
} = require('./inputs-schema');
const inputsAdmin = require('./inputs-admin');
const { normalizeEgressHosts, egressHostOfUrl } = require('./egress-hosts');
const toolPolicies = require('./tool-policies');
const { checkBundleIdentity } = require('./bundle-identity');
const { findRetireDependents, retireBlocked } = require('./retire-dependents');
const bundleScans = require('./bundle-scans');
const { RULES: BUNDLE_SCAN_RULES } = require('./bundle-scan-rules');
const { createScanRunner } = require('./bundle-scan-runner');

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTENT_IMMUTABLE = new Set([
  'entrypoint',
  'function',
  'bundle_uri',
  'checksum',
  'sig_uri',
  'config',
  'runtime',
  'kind',
  'name',
  'version',
]);

/**
 * @param {object} opts
 * @param {{ query: Function }} opts.client
 * @param {{ getObject: (uri: string) => Promise<Buffer|null>, presignPut?: Function }} [opts.objectStore]
 * @param {(token: string|null) => {ok:boolean, actor?:string, role?:string, tenant_id?:string, principal_id?:string, error?:string}} [opts.authenticate]
 * @param {{ peek: Function, reset: Function }} [opts.quotaLimiter] Phase 2 local/injectable (live = NATS RR→Gateway)
 * @param {(req: {op:string, tenant_id:string}) => Promise<object>} [opts.quotaRpc]
 * @param {{ list: Function, upsert: Function }} [opts.secretsStore] K8s Secret names/keys (write-only values)
 * @param {{ list: Function, upsert: Function, meta: Function, remove: Function, namespace: string }} [opts.inputSecretsStore]
 *   ns aura-mcp-secrets — admin shared + personal input secrets (bundle-inputs-user-secrets.md §3.1)
 * @param {(req: object) => Promise<{status:number,body:object}>} [opts.chatHistoryProxy]
 * @param {(req: object) => Promise<object>} [opts.mcpToolRpc] aura.rpc.mcp.tool (tools/list for the policy screen)
 * @param {(buf: Buffer, opts: object) => Promise<object>} [opts.scanBundle] static bundle scan (bundle-static-scan.md)
 * @param {object} [opts.bundleScanRules] rule → { action: 'warn'|'deny' }
 */
const agentVersions = require('./agent-versions');

function createAdminHandlers(opts = {}) {
  const client = opts.client;
  if (!client || typeof client.query !== 'function') {
    throw new Error('client_required');
  }
  const objectStore = opts.objectStore || {
    async getObject() {
      return null;
    },
    async presignPut({ bundle_uri }) {
      return {
        upload_url: `https://example.invalid/upload?uri=${encodeURIComponent(bundle_uri)}`,
        bundle_uri,
        headers: { 'content-type': 'application/octet-stream' },
      };
    },
  };
  const authenticate =
    opts.authenticate ||
    ((token) =>
      token && token.length > 0
        ? { ok: true, actor: 'ops' }
        : { ok: false, error: 'unauthorized' });
  const quotaLimiter = opts.quotaLimiter || null;
  const quotaRpc = typeof opts.quotaRpc === 'function' ? opts.quotaRpc : null;
  const secretsStore =
    opts.secretsStore &&
    typeof opts.secretsStore.list === 'function' &&
    typeof opts.secretsStore.upsert === 'function'
      ? opts.secretsStore
      : null;
  const inputSecretsStore =
    opts.inputSecretsStore && typeof opts.inputSecretsStore.meta === 'function'
      ? opts.inputSecretsStore
      : null;
  const publishSecretsRotated =
    typeof opts.publishSecretsRotated === 'function' ? opts.publishSecretsRotated : null;
  const scanDeps = {
    client,
    objectStore,
    scan: opts.scanBundle || createScanRunner(),
    rules: opts.bundleScanRules || BUNDLE_SCAN_RULES,
  };
  const chatProxy =
    typeof opts.chatHistoryProxy === 'function'
      ? opts.chatHistoryProxy
      : proxyChatHistory;
  const evaluations = createEvaluations({
    phoenix: opts.phoenix || null,
    createEvalJob: opts.createEvalJob || null,
    listEvalJobs: opts.listEvalJobs || null,
    mintEvalToken:
      opts.mintEvalToken ||
      ((tenantId, principalId) => {
        const secret = opts.hmacSecret || process.env.AURA_HMAC_SECRET || '';
        if (!secret) return '';
        return mintHmacToken(secret, tenantId, principalId, Math.floor(Date.now() / 1000) + 86400);
      }),
  });

  async function dispatch(req) {
    const method = (req.method || 'GET').toUpperCase();
    const path = normalizePath(req.path || '/');

    // Probes must not require Bearer.
    if (method === 'GET' && path === '/healthz') {
      return { status: 200, body: { ok: true } };
    }

    const auth = authenticate(req.authorization || null);
    if (!auth.ok) {
      return { status: 401, body: { error: auth.error || 'unauthorized' } };
    }
    const actor = auth.actor || 'ops';
    const role = auth.role || 'ops';
    const isUser = role === 'user';

    // HMAC user JWT: bind tenant/principal from claims (client headers are not trusted).
    const headers = { ...(req.headers || {}) };
    if (auth.tenant_id) {
      headers['x-aura-tenant-id'] = String(auth.tenant_id);
    }
    if (auth.principal_id) {
      headers['x-aura-principal-id'] = String(auth.principal_id);
    }
    req = { ...req, headers };

    if (isUser && !isChatUserPath(method, path)) {
      return { status: 403, body: { error: 'forbidden' } };
    }

    // Chat History → memory-recall (before tenant-scoped ops that require UUID tenant)
    if (path === '/v1/chat/sessions' || path.startsWith('/v1/chat/sessions/')) {
      const pathOnly = path.split('?')[0];
      return chatProxy({
        method,
        path: pathOnly,
        headers,
        body: req.body,
      });
    }

    if (method === 'GET' && path === '/v1/tenants') {
      return listTenants(client);
    }
    if (method === 'POST' && path === '/v1/tenants') {
      return upsertTenant(client, actor, req.body || {});
    }
    const tenantPatch = path.match(/^\/v1\/tenants\/([^/]+)$/);
    if (method === 'PATCH' && tenantPatch) {
      return patchTenant(client, actor, decodeURIComponent(tenantPatch[1]), req.body || {});
    }

    const quotaGet = path.match(/^\/v1\/quotas\/([^/]+)$/);
    if (method === 'GET' && quotaGet) {
      return getQuota(quotaRpc, quotaLimiter, decodeURIComponent(quotaGet[1]), req);
    }
    const quotaReset = path.match(/^\/v1\/quotas\/([^/]+)\/reset$/);
    if (method === 'POST' && quotaReset) {
      return resetQuota(quotaRpc, quotaLimiter, client, actor, decodeURIComponent(quotaReset[1]), req);
    }

    const tenantId = headers['x-aura-tenant-id'];
    if (!tenantId || !UUID_RE.test(tenantId)) {
      return { status: 400, body: { error: 'tenant_id_required' } };
    }

    if (path === '/v1/evaluations' || path.startsWith('/v1/evaluations/')) {
      try {
        if (method === 'GET' && path === '/v1/evaluations/datasets') return await evaluations.listDatasets();
        if (method === 'GET' && path === '/v1/evaluations/metrics') return evaluations.listMetrics();
        if (method === 'GET' && path === '/v1/evaluations') return await evaluations.listExperiments(tenantId);
        if (method === 'POST' && path === '/v1/evaluations') return await evaluations.start(tenantId, req.body || {});
        return { status: 404, body: { error: 'not_found' } };
      } catch (err) {
        return { status: 503, body: { error: 'phoenix_unavailable', detail: String((err && err.message) || err) } };
      }
    }

    if (method === 'POST' && path === '/v1/bundles/presign') {
      return presign(client, objectStore, tenantId, req.body || {});
    }
    if (method === 'POST' && path === '/v1/attachments/presign') {
      return presignAttachment(
        objectStore,
        client,
        tenantId,
        headers['x-aura-principal-id'],
        req.body || {}
      );
    }

    const selfPrincipal = principalFromHeaders(req.headers || {});
    if (method === 'GET' && path === '/v1/me') {
      return getMe(client, tenantId, selfPrincipal);
    }
    if (method === 'PATCH' && path === '/v1/me') {
      return patchMe(client, tenantId, selfPrincipal, req.body || {});
    }
    if (method === 'GET' && path === '/v1/me/groups') {
      return listMyGroups(client, tenantId, selfPrincipal);
    }

    // Bundle inputs — personal secrets + bindings (bundle-inputs-user-secrets.md §5.1).
    if (path === '/v1/me/secrets') {
      if (method === 'GET') return inputsAdmin.listMySecrets(client, tenantId, selfPrincipal);
      if (method === 'POST') {
        const created = await inputsAdmin.createMySecret(
          client,
          inputSecretsStore,
          tenantId,
          selfPrincipal,
          req.body || {}
        );
        if (created.status === 201 && created.body && created.body.secret && created.body.secret.id) {
          const k8sName = inputsAdmin.personalSecretName(tenantId, selfPrincipal, created.body.secret.id);
          await emitSecretsRotated(publishSecretsRotated, {
            tenant_id: tenantId,
            secrets_ref: `k8s:secret/aura-mcp-secrets/${k8sName}#value`,
            key: 'value',
          });
        }
        return created;
      }
    }
    const mySecret = path.match(/^\/v1\/me\/secrets\/([^/]+)$/);
    if (mySecret) {
      const sid = decodeURIComponent(mySecret[1]);
      if (method === 'PUT') {
        const body = req.body || {};
        const updated = await inputsAdmin.updateMySecret(
          client,
          inputSecretsStore,
          tenantId,
          selfPrincipal,
          sid,
          body
        );
        if (updated.status === 200 && body.value !== undefined) {
          const k8sName = inputsAdmin.personalSecretName(tenantId, selfPrincipal, sid);
          await emitSecretsRotated(publishSecretsRotated, {
            tenant_id: tenantId,
            secrets_ref: `k8s:secret/aura-mcp-secrets/${k8sName}#value`,
            key: 'value',
          });
        }
        return updated;
      }
      if (method === 'DELETE') {
        const q = req.query || {};
        const force = q.force === 'true' || q.force === '1' || q.force === true;
        const deleted = await inputsAdmin.deleteMySecret(
          client,
          inputSecretsStore,
          tenantId,
          selfPrincipal,
          sid,
          force
        );
        if (deleted.status === 200) {
          const k8sName = inputsAdmin.personalSecretName(tenantId, selfPrincipal, sid);
          await emitSecretsRotated(publishSecretsRotated, {
            tenant_id: tenantId,
            secrets_ref: `k8s:secret/aura-mcp-secrets/${k8sName}#value`,
            key: 'value',
          });
        }
        return deleted;
      }
    }
    if (method === 'GET' && path === '/v1/me/inputs/check') {
      const q = req.query || {};
      return inputsAdmin.checkMyInputs(client, tenantId, selfPrincipal, q.agent || '', q.version || null);
    }
    // Bindings by version id (bundle-inputs-user-secrets.md §5.1).
    const myInputs = path.match(/^\/v1\/me\/inputs\/([^/]+)$/);
    if (myInputs && myInputs[1] !== 'check') {
      const sourceId = decodeURIComponent(myInputs[1]);
      if (method === 'GET') {
        return inputsAdmin.getMyInputs(client, tenantId, selfPrincipal, sourceId);
      }
      if (method === 'PUT') {
        return inputsAdmin.putMyInputs(client, tenantId, selfPrincipal, sourceId, req.body || {});
      }
    }

    // Personal-data erase (compliance-erase.md). Ops only: not in isChatUserPath.
    if (path === '/v1/erasures') {
      if (method === 'GET') return listErasures(client, tenantId);
      if (method === 'POST') return createErasure(client, tenantId, actor, req.body || {});
    }
    const erasure = path.match(/^\/v1\/erasures\/([^/]+)(\/approve|\/cancel)?$/);
    if (erasure) {
      const requestId = decodeURIComponent(erasure[1]);
      if (method === 'GET' && !erasure[2]) return getErasure(client, tenantId, requestId);
      if (method === 'POST' && erasure[2] === '/approve') {
        return approveErasure(client, tenantId, actor, requestId, req.body || {});
      }
      if (method === 'POST' && erasure[2] === '/cancel') return cancelErasure(client, tenantId, actor, requestId);
    }

    // Tool approval policies (hitl-approval.md §3.6). Chat users may only read effective modes and tool names.
    if (path === '/v1/tool-policies') {
      if (method === 'GET') return toolPolicies.listToolPolicies(client, tenantId, req.query || {});
      if (method === 'PUT') return toolPolicies.putToolPolicy(client, tenantId, actor, req.body || {});
    }
    if (method === 'GET' && path === '/v1/tool-policies/effective') {
      return toolPolicies.effectiveToolPolicies(client, tenantId, req.query || {});
    }
    if (method === 'GET' && path === '/v1/mcp-tools') {
      return toolPolicies.listMcpTools(client, opts.mcpToolRpc, tenantId, selfPrincipal, req.query || {});
    }
    const toolPolicy = path.match(/^\/v1\/tool-policies\/([^/]+)$/);
    if (method === 'DELETE' && toolPolicy) {
      const reason = (req.body && req.body.reason) || (req.query && req.query.reason);
      return toolPolicies.deleteToolPolicy(client, tenantId, actor, decodeURIComponent(toolPolicy[1]), reason);
    }

    if (method === 'GET' && path === '/v1/principals') {
      return listPrincipals(client, tenantId);
    }
    if (method === 'POST' && path === '/v1/principals') {
      return upsertPrincipal(client, tenantId, actor, req.body || {});
    }
    const principalPatch = path.match(/^\/v1\/principals\/([^/]+)$/);
    if (method === 'PATCH' && principalPatch) {
      return patchPrincipal(
        client,
        tenantId,
        actor,
        decodeURIComponent(principalPatch[1]),
        req.body || {}
      );
    }

    if (method === 'GET' && path === '/v1/groups') {
      return listGroups(client, tenantId);
    }
    if (method === 'POST' && path === '/v1/groups') {
      return createGroup(client, tenantId, actor, req.body || {});
    }
    const groupOne = path.match(/^\/v1\/groups\/([^/]+)$/);
    if (method === 'DELETE' && groupOne) {
      return deleteGroup(client, tenantId, actor, decodeURIComponent(groupOne[1]));
    }
    const groupMembers = path.match(/^\/v1\/groups\/([^/]+)\/members$/);
    if (method === 'GET' && groupMembers) {
      return listGroupMembers(
        client,
        tenantId,
        decodeURIComponent(groupMembers[1])
      );
    }
    const groupMemberOne = path.match(
      /^\/v1\/groups\/([^/]+)\/members\/([^/]+)$/
    );
    if (groupMemberOne) {
      const gid = decodeURIComponent(groupMemberOne[1]);
      const mid = decodeURIComponent(groupMemberOne[2]);
      if (method === 'PUT') {
        return putGroupMember(client, tenantId, actor, gid, mid);
      }
      if (method === 'DELETE') {
        return deleteGroupMember(client, tenantId, actor, gid, mid);
      }
    }

    const sourceAcl = path.match(/^\/v1\/sources\/([^/]+)\/acl$/);
    if (sourceAcl) {
      const sid = decodeURIComponent(sourceAcl[1]);
      if (method === 'GET') return getSourceAcl(client, tenantId, sid);
      if (method === 'PUT') {
        return putSourceAcl(client, tenantId, actor, sid, req.body || {});
      }
    }
    const sourceAclRow = path.match(/^\/v1\/sources\/([^/]+)\/acl\/([^/]+)$/);
    if (method === 'DELETE' && sourceAclRow) {
      return deleteSourceAclRow(
        client,
        tenantId,
        actor,
        decodeURIComponent(sourceAclRow[1]),
        decodeURIComponent(sourceAclRow[2])
      );
    }

    const feedbackPrincipal = selfPrincipal;
    if (method === 'GET' && path === '/v1/feedback') {
      const sessionId =
        (req.query && (req.query.session_id || req.query.sessionId)) || '';
      return listFeedback(client, tenantId, feedbackPrincipal, sessionId);
    }
    if (method === 'PUT' && path === '/v1/feedback') {
      return upsertFeedback(client, tenantId, feedbackPrincipal, req.body || {});
    }
    const feedbackDel = path.match(/^\/v1\/feedback\/([^/]+)$/);
    if (method === 'DELETE' && feedbackDel) {
      return clearFeedback(
        client,
        tenantId,
        feedbackPrincipal,
        decodeURIComponent(feedbackDel[1])
      );
    }
    if (method === 'POST' && path === '/v1/sources') {
      const created = await createSource(client, tenantId, actor, req.body || {}, selfPrincipal, inputSecretsStore, {
        isUser,
      });
      return withRegistrationScan(scanDeps, tenantId, created);
    }
    if (method === 'GET' && path === '/v1/sources') {
      return listSources(client, tenantId, req.query || {}, selfPrincipal);
    }

    const egressPut = path.match(/^\/v1\/sources\/([^/]+)\/egress$/);
    if (method === 'PUT' && egressPut) {
      return putSourceEgress(client, tenantId, actor, decodeURIComponent(egressPut[1]), req.body || {});
    }

    if (method === 'GET' && path === '/v1/bundle-scans') return bundleScans.listScans(client, tenantId);
    const scanOne = path.match(/^\/v1\/sources\/([^/]+)\/scan$/);
    if (scanOne && method === 'GET') {
      return bundleScans.getScan(client, tenantId, decodeURIComponent(scanOne[1]));
    }
    if (scanOne && method === 'POST') {
      const sourceId = decodeURIComponent(scanOne[1]);
      return bundleScans.postScan(scanDeps, tenantId, sourceId, (c, detail) =>
        insertAudit(c, {
          tenantId,
          actor,
          action: 'source.scan',
          resource_type: 'source_meta',
          resource_id: sourceId,
          reason: null,
          detail,
        })
      );
    }

    const visPut = path.match(/^\/v1\/sources\/([^/]+)\/visibility$/);
    if (method === 'PUT' && visPut) {
      return setSourceVisibility(
        client,
        tenantId,
        selfPrincipal,
        decodeURIComponent(visPut[1]),
        req.body || {},
        { isUser }
      );
    }

    const principalId = principalFromHeaders(req.headers || {});
    if (method === 'GET' && path === '/v1/favorites') {
      return listFavorites(client, tenantId, principalId);
    }
    const favOne = path.match(/^\/v1\/favorites\/([^/]+)$/);
    if (favOne) {
      const sourceMetaId = decodeURIComponent(favOne[1]);
      if (method === 'PUT') {
        return putFavorite(client, tenantId, principalId, sourceMetaId);
      }
      if (method === 'DELETE') {
        return deleteFavorite(client, tenantId, principalId, sourceMetaId);
      }
    }

    if (method === 'GET' && path === '/v1/audit') {
      return listAudit(client, tenantId, req.query || {});
    }

    const bundleGet = path.match(/^\/v1\/sources\/([^/]+)\/bundle$/);
    if (method === 'GET' && bundleGet) {
      return downloadSourceBundle(
        client,
        objectStore,
        tenantId,
        actor,
        decodeURIComponent(bundleGet[1])
      );
    }

    const sourceGet = path.match(/^\/v1\/sources\/([^/]+)$/);
    if (method === 'GET' && sourceGet) {
      const sourceId = decodeURIComponent(sourceGet[1]);
      const denied = isUser && (await checkRead(client, tenantId, selfPrincipal, sourceId));
      if (denied) return denied;
      const got = await getSource(client, tenantId, sourceId);
      if (got.status === 200 && req.query && req.query.include === 'versions') {
        got.body.versions = await agentVersions.agentVersions(client, tenantId, selfPrincipal, sourceId);
      }
      return got;
    }

    // Overlays before /:kind/:name — otherwise GET .../:uuid/overlays is stolen as versions list.
    const overlaysList = path.match(/^\/v1\/sources\/([^/]+)\/overlays$/);
    if (method === 'GET' && overlaysList) {
      const denied = isUser && (await checkRead(client, tenantId, selfPrincipal, overlaysList[1]));
      return denied || listOverlays(client, tenantId, overlaysList[1], isUser ? selfPrincipal : null);
    }
    const overlay = path.match(/^\/v1\/sources\/([^/]+)\/overlays\/([^/]+)$/);
    if (overlay) {
      const sourceId = overlay[1];
      const principalId = decodeURIComponent(overlay[2]);
      if (method === 'PUT') {
        return upsertOverlay(
          client,
          tenantId,
          actor,
          sourceId,
          principalId,
          req.body || {},
          inputSecretsStore
        );
      }
      if (method === 'DELETE') {
        return deleteOverlay(client, tenantId, actor, sourceId, principalId, req.body || req.query || {});
      }
    }

    const kindName = path.match(/^\/v1\/sources\/([^/]+)\/([^/]+)$/);
    if (method === 'GET' && kindName) {
      return listSourceVersions(client, tenantId, decodeURIComponent(kindName[1]), decodeURIComponent(kindName[2]));
    }

    const activate = path.match(/^\/v1\/sources\/([^/]+)\/activate$/);
    if (method === 'POST' && activate) {
      const sourceId = decodeURIComponent(activate[1]);
      const denied =
        isUser && (await checkChange(client, tenantId, selfPrincipal, sourceId, { isUser, builtInOnly: true }));
      return denied || activateWithScan(scanDeps, tenantId, actor, sourceId);
    }
    const retire = path.match(/^\/v1\/sources\/([^/]+)\/retire$/);
    if (method === 'POST' && retire) {
      const denied =
        selfPrincipal && (await checkChange(client, tenantId, selfPrincipal, retire[1], { isUser }));
      if (denied) return denied;
      // Self-service (principal) may not force past other people's agents.
      return retireSource(client, tenantId, actor, retire[1], req.body || {}, {
        allowForce: !selfPrincipal,
      });
    }
    const publish = path.match(/^\/v1\/sources\/([^/]+)\/publish$/);
    if (method === 'POST' && publish) {
      const denied = isUser && (await checkChange(client, tenantId, selfPrincipal, publish[1], { isUser }));
      return denied || publishSource(client, tenantId, actor, publish[1]);
    }
    if (method === 'POST' && path === '/v1/sources/ephemeral/gc') {
      return gcEphemeralSources(client, tenantId, actor, req.body || {});
    }

    if (method === 'GET' && path === '/v1/secrets') {
      const q = req.query || {};
      if (q.scope === 'shared') return inputsAdmin.listSharedSecrets(inputSecretsStore, tenantId);
      return listSecrets(secretsStore);
    }
    const secretPut = path.match(/^\/v1\/secrets\/([^/]+)$/);
    if (method === 'PUT' && secretPut && (req.body || {}).scope === 'shared') {
      const name = decodeURIComponent(secretPut[1]);
      const shared = await upsertSharedSecret(
        inputSecretsStore,
        client,
        tenantId,
        actor,
        name,
        req.body || {}
      );
      if (shared.status === 200) {
        await emitSecretsRotated(publishSecretsRotated, {
          tenant_id: tenantId,
          secrets_ref: toSecretsRef(name, inputSecretsStore && inputSecretsStore.namespace),
        });
      }
      return shared;
    }
    if (method === 'PUT' && secretPut) {
      const name = decodeURIComponent(secretPut[1]);
      const put = await upsertSecret(
        secretsStore,
        client,
        tenantId,
        actor,
        name,
        req.body || {}
      );
      if (put.status === 200) {
        await emitSecretsRotated(publishSecretsRotated, {
          tenant_id: tenantId,
          secrets_ref: (put.body && put.body.secret && put.body.secret.secrets_ref) || toSecretsRef(name),
        });
      }
      return put;
    }

    return { status: 404, body: { error: 'not_found' } };
  }

  return { dispatch, CONTENT_IMMUTABLE };
}

function normalizePath(p) {
  if (!p) return '/';
  const q = p.indexOf('?');
  const base = q >= 0 ? p.slice(0, q) : p;
  return base.length > 1 && base.endsWith('/') ? base.slice(0, -1) : base;
}

async function listTenants(client) {
  const metaRes = await client.query(
    `SELECT id::text AS id, display_name, capture_content FROM tenant_meta ORDER BY display_name, id`
  );
  const metaRows = metaRes.rows || [];
  const metaById = new Map(metaRows.map((r) => [r.id, r.display_name]));
  const captureById = new Map(metaRows.map((r) => [r.id, r.capture_content === true]));

  const srcRes = await client.query(
    `SELECT DISTINCT tenant_id::text AS tenant_id FROM source_meta ORDER BY 1`
  );
  const fromDb = (srcRes.rows || []).map((r) => r.tenant_id);
  const set = new Set([...fromDb, ...metaById.keys()]);
  const tenants = [...set]
    .sort()
    .map((id) => ({
      id,
      display_name: metaById.has(id) ? metaById.get(id) : null,
      capture_content: captureById.get(id) === true,
    }));
  return { status: 200, body: { tenants } };
}

async function upsertTenant(client, actor, body) {
  const display_name =
    body && body.display_name != null ? String(body.display_name).trim() : '';
  if (!display_name) {
    return { status: 400, body: { error: 'display_name_required' } };
  }

  const rawId = body && body.id != null ? String(body.id).trim() : '';
  let id;
  if (rawId) {
    if (!UUID_RE.test(rawId)) {
      return { status: 400, body: { error: 'tenant_id_invalid' } };
    }
    id = rawId;
  } else {
    id = crypto.randomUUID();
  }

  const row = await withTenantTx(client, id, async (c) => {
    const ins = await c.query(
      `INSERT INTO tenant_meta (id, display_name)
       VALUES ($1::uuid, $2)
       ON CONFLICT (id) DO UPDATE
         SET display_name = EXCLUDED.display_name, updated_at = now()
       RETURNING id::text AS id, display_name, created_at, updated_at`,
      [id, display_name]
    );
    await insertAudit(c, {
      tenantId: id,
      actor,
      action: 'tenant.upsert',
      resource_type: 'tenant_meta',
      resource_id: id,
      reason: body.reason || null,
    });
    return ins.rows[0];
  });
  return { status: 200, body: { tenant: row } };
}

async function patchTenant(client, actor, id, body) {
  if (!UUID_RE.test(id)) {
    return { status: 400, body: { error: 'tenant_id_required' } };
  }
  if (body && body.capture_content !== undefined && body.display_name == null) {
    return setTenantCaptureContent(client, actor, id, body);
  }
  const display_name =
    body && body.display_name != null ? String(body.display_name).trim() : '';
  if (!display_name) {
    return { status: 400, body: { error: 'display_name_required' } };
  }
  return withTenantTx(client, id, async (c) => {
    const upd = await c.query(
      `UPDATE tenant_meta
          SET display_name = $2, updated_at = now()
        WHERE id = $1::uuid
        RETURNING id::text AS id, display_name, created_at, updated_at`,
      [id, display_name]
    );
    if (!upd.rows || !upd.rows[0]) {
      return { status: 404, body: { error: 'tenant_not_found' } };
    }
    await insertAudit(c, {
      tenantId: id,
      actor,
      action: 'tenant.rename',
      resource_type: 'tenant_meta',
      resource_id: id,
      reason: body.reason || null,
    });
    return { status: 200, body: { tenant: upd.rows[0] } };
  });
}

/** Prompt/response capture opt-in (agent-observability-phoenix.md §4). */
async function setTenantCaptureContent(client, actor, id, body) {
  if (typeof body.capture_content !== 'boolean') {
    return { status: 400, body: { error: 'capture_content_invalid' } };
  }
  return withTenantTx(client, id, async (c) => {
    const upd = await c.query(
      `UPDATE tenant_meta
          SET capture_content = $2, updated_at = now()
        WHERE id = $1::uuid
        RETURNING id::text AS id, display_name, capture_content, created_at, updated_at`,
      [id, body.capture_content]
    );
    if (!upd.rows || !upd.rows[0]) {
      return { status: 404, body: { error: 'tenant_not_found' } };
    }
    await insertAudit(c, {
      tenantId: id,
      actor,
      action: 'tenant.capture_content',
      resource_type: 'tenant_meta',
      resource_id: id,
      reason: body.reason || null,
      detail: { capture_content: body.capture_content },
    });
    return { status: 200, body: { tenant: upd.rows[0] } };
  });
}

function headerTenant(req) {
  return req.headers && req.headers['x-aura-tenant-id'];
}

async function getQuota(quotaRpc, quotaLimiter, pathTenantId, req) {
  if (!UUID_RE.test(pathTenantId)) {
    return { status: 400, body: { error: 'tenant_id_required' } };
  }
  const hdr = headerTenant(req);
  if (hdr && hdr !== pathTenantId) {
    return { status: 400, body: { error: 'tenant_id_mismatch' } };
  }
  const result = await invokeQuota(quotaRpc, quotaLimiter, 'get', pathTenantId);
  if (result.status) return result;
  return { status: 200, body: result };
}

async function resetQuota(quotaRpc, quotaLimiter, client, actor, pathTenantId, req) {
  if (!UUID_RE.test(pathTenantId)) {
    return { status: 400, body: { error: 'tenant_id_required' } };
  }
  const hdr = headerTenant(req);
  if (hdr && hdr !== pathTenantId) {
    return { status: 400, body: { error: 'tenant_id_mismatch' } };
  }
  const result = await invokeQuota(quotaRpc, quotaLimiter, 'reset', pathTenantId);
  if (result.status) return result;
  if (!result.ok) {
    return { status: 503, body: { error: result.error || 'quota_reset_failed' } };
  }
  await withTenantTx(client, pathTenantId, async (c) => {
    await insertAudit(c, {
      tenantId: pathTenantId,
      actor,
      action: 'quota.reset',
      resource_type: 'quota',
      resource_id: pathTenantId,
      reason: (req.body && req.body.reason) || null,
    });
  });
  return { status: 200, body: result };
}

async function invokeQuota(quotaRpc, quotaLimiter, op, tenantId) {
  if (quotaRpc) {
    const out = await quotaRpc({ op, tenant_id: tenantId });
    if (out && out.status) return out;
    return out || { ok: false, error: 'quota_rpc_empty' };
  }
  if (!quotaLimiter) {
    return { status: 501, body: { error: 'quota_unavailable' } };
  }
  if (op === 'get') {
    if (typeof quotaLimiter.peek !== 'function') {
      return { status: 501, body: { error: 'quota_unavailable' } };
    }
    return quotaLimiter.peek(tenantId);
  }
  if (op === 'reset') {
    if (typeof quotaLimiter.reset !== 'function') {
      return { status: 501, body: { error: 'quota_unavailable' } };
    }
    return quotaLimiter.reset(tenantId);
  }
  return { status: 400, body: { error: 'quota_op_invalid' } };
}

/**
 * `sig_uri` of every code bundle. The runtimes refuse a bundle without a value here; nothing is signed or
 * verified yet, so the value says so instead of naming a signature (services/object-store/DESIGN.md).
 */
const UNSIGNED_BUNDLE_MARK = 'unsigned:admin-registered';

/** Every upload gets its own path below the version; the server picks it. */
const bundlePrefix = (tenantId, kind, name, version) =>
  `s3://aura-content/tenants/${tenantId}/bundles/${kind}/${name}/${version}/`;

function isIssuedBundleUri(uri, tenantId, { kind, name, version }) {
  const prefix = bundlePrefix(tenantId, kind, name, version);
  return typeof uri === 'string' && uri.startsWith(prefix) && UUID_RE.test(uri.slice(prefix.length));
}

/**
 * Upload address for a new version. The file of a registered version never changes: a taken version gets
 * no address, no two addresses share a path, and presignPut signs "only if nothing is stored there yet".
 */
async function presign(client, objectStore, tenantId, body) {
  const kind = body.kind;
  const name = body.name;
  const version = body.version;
  if (!kind || !name || !version) {
    return { status: 400, body: { error: 'kind_name_version_required' } };
  }
  if (body.bundle_uri) {
    return { status: 400, body: { error: 'bundle_uri_not_allowed' } };
  }
  const bundle_uri = bundlePrefix(tenantId, kind, name, version) + crypto.randomUUID();
  if (/\.\.|\?/.test(bundle_uri)) {
    return { status: 400, body: { error: 'bundle_uri_invalid' } };
  }
  const taken = await withTenantTx(client, tenantId, async (c) => {
    const r = await c.query(
      `SELECT 1 AS taken FROM source_meta
        WHERE tenant_id = $1::uuid AND kind = $2 AND name = $3 AND version = $4`,
      [tenantId, kind, name, version]
    );
    return (r.rows || []).length > 0;
  });
  if (taken) return { status: 409, body: { error: 'version_exists' } };
  const signed = await objectStore.presignPut({
    tenant_id: tenantId,
    bundle_uri,
  });
  return {
    status: 200,
    body: {
      upload_url: signed.upload_url,
      ...(signed.upload_path ? { upload_path: signed.upload_path } : {}),
      bundle_uri: signed.bundle_uri || bundle_uri,
      headers: signed.headers || {},
    },
  };
}

function rejectPlatformKeysInConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
  return 'runtime' in config || 'function' in config;
}

function customBundleUri(functionName) {
  return `custom://fission-function/${functionName}`;
}

function customChecksum(functionName) {
  return (
    'sha256:' +
    crypto.createHash('sha256').update(`custom:${functionName}`, 'utf8').digest('hex')
  );
}

const PLATFORM_CREATE_AGENT = 'aura:createAgent';
const PLATFORM_STREAMABLE_HTTP = 'aura:streamableHttp';
const PLATFORM_A2A = 'aura:a2a';

function isPlatformA2a(entrypoint) {
  return String(entrypoint || '') === PLATFORM_A2A;
}

/** Marker URI — no Garage object (shared agent-invoke → cfg.a2a_endpoint). */
function a2aBundleUri(name, version) {
  return `platform://a2a/${name}@${version}`;
}

function a2aChecksum(name, version) {
  return (
    'sha256:' + crypto.createHash('sha256').update(`a2a:${name}@${version}`, 'utf8').digest('hex')
  );
}

function isPlatformCreateAgent(entrypoint) {
  return String(entrypoint || '') === PLATFORM_CREATE_AGENT;
}

function isPlatformStreamableHttp(entrypoint) {
  return String(entrypoint || '') === PLATFORM_STREAMABLE_HTTP;
}

function usesStreamableHttpConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
  if (config.transport === 'streamable_http') return true;
  return typeof config.mcp_endpoint === 'string' && Boolean(config.mcp_endpoint);
}

/** Marker URI — no Garage object (invoke uses cfg-only createAgent). */
function createAgentBundleUri(kind, name, version) {
  return `platform://createAgent/${kind}/${name}@${version}`;
}

function createAgentChecksum(kind, name, version) {
  return (
    'sha256:' +
    crypto
      .createHash('sha256')
      .update(`createAgent:${kind}:${name}@${version}`, 'utf8')
      .digest('hex')
  );
}

/** Marker URI — no Garage object (shared mcp-invoke → cfg.mcp_endpoint). */
function streamableHttpBundleUri(name, version) {
  return `platform://streamable-http/${name}@${version}`;
}

function streamableHttpChecksum(name, version) {
  return (
    'sha256:' +
    crypto
      .createHash('sha256')
      .update(`streamableHttp:${name}@${version}`, 'utf8')
      .digest('hex')
  );
}

/** @returns {string|null} error code */
function assertCustomFunction(kind, functionName) {
  const fn = String(functionName || '');
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(fn)) {
    return 'function_name_invalid';
  }
  if (kind === 'agent') {
    if (!fn.startsWith('aura-agent-invoke-') || fn === 'aura-agent-invoke-') {
      return 'function_prefix_invalid';
    }
    return null;
  }
  if (kind === 'mcp') {
    if (fn.startsWith('aura-mcp-invoke-rpc-')) {
      return fn === 'aura-mcp-invoke-rpc-' ? 'function_prefix_invalid' : null;
    }
    if (fn.startsWith('aura-mcp-invoke-') && fn !== 'aura-mcp-invoke-') {
      return null;
    }
    return 'function_prefix_invalid';
  }
  return 'kind_invalid';
}

async function createSource(
  client,
  tenantId,
  actor,
  body,
  principalId = null,
  inputSecretsStore = null,
  { isUser = true } = {}
) {
  if (!['agent', 'mcp'].includes(body.kind)) {
    return { status: 400, body: { error: 'kind_invalid' } };
  }
  const changing = body.inherit_change != null;
  if (isUser) {
    const denied = checkUserRegistration(changing ? { ...body, config: {} } : body, principalId);
    if (denied) return denied;
  }
  if (changing) return changeAgentVersion(client, tenantId, actor, body, principalId);
  const runtime = body.runtime || 'nodejs';
  if (!['nodejs', 'python', 'custom'].includes(runtime)) {
    return { status: 400, body: { error: 'runtime_invalid' } };
  }
  const inheritFrom = body.inherit_from != null ? body.inherit_from : null;
  if (inheritFrom !== null) {
    const bad = checkInheritRequest(body, principalId);
    if (bad) return bad;
  }
  // Bundle input items (bundle-inputs-user-secrets.md §1 · §5.2) — every kind/runtime;
  // secret / user_editable only where the executor picks values (§1.1).
  let inputs = null;
  let secretRefs = null;
  if (body.inputs != null || body.secret_refs != null) {
    try {
      inputs = validateInputs(body.inputs == null ? [] : body.inputs);
      secretRefs =
        body.secret_refs && Object.keys(body.secret_refs).length ? body.secret_refs : null;
      assertInputCapabilities(inputs, secretRefs, body.kind, runtime);
      validateAdminValues(inputs, body.config || {}, secretRefs);
    } catch (err) {
      const errBody = { error: err.code || 'inputs_schema_invalid', detail: err.detail || err.message };
      if (Array.isArray(err.inputs)) errBody.inputs = err.inputs;
      return { status: err.status || 400, body: errBody };
    }
    if (secretRefs && inputSecretsStore) {
      const refErr = await inputsAdmin.verifySharedRefs(inputSecretsStore, tenantId, secretRefs);
      if (refErr) return refErr;
    }
  }

  const createAgent = runtime !== 'custom' && isPlatformCreateAgent(body.entrypoint);
  const streamableHttp =
    runtime !== 'custom' && isPlatformStreamableHttp(body.entrypoint);
  if (createAgent && body.kind !== 'agent') {
    return { status: 400, body: { error: 'createAgent_agent_only' } };
  }
  if (streamableHttp && body.kind !== 'mcp') {
    return { status: 400, body: { error: 'streamableHttp_mcp_only' } };
  }
  const a2a = runtime !== 'custom' && isPlatformA2a(body.entrypoint);
  if (a2a && body.kind !== 'agent') {
    return { status: 400, body: { error: 'a2a_agent_only' } };
  }

  const required =
    runtime === 'custom'
      ? ['kind', 'name', 'version', 'function']
      : createAgent || streamableHttp || a2a
        ? ['kind', 'name', 'version', 'entrypoint']
        : ['kind', 'name', 'version', 'entrypoint', 'bundle_uri', 'checksum'];
  for (const k of required) {
    if (!body[k]) return { status: 400, body: { error: `${k}_required` } };
  }

  let config = body.config && typeof body.config === 'object' ? { ...body.config } : {};
  // Only the server records which versions a new one replaces.
  if (isUser) delete config.replaces;
  if (createAgent) for (const k of agentVersions.SERVER_KEYS) delete config[k];
  // Other bundles may use this key for their own purpose; the icon flow ignores the request's config.
  if (createAgent && inheritFrom === null && 'chat_starter' in config) {
    const starter = agentVersions.parseChatStarter(config.chat_starter);
    if (starter.error) return starter.error;
    if (Object.keys(starter.value).length) config.chat_starter = starter.value;
    else delete config.chat_starter;
  }
  if (rejectPlatformKeysInConfig(config)) {
    return { status: 400, body: { error: 'runtime_in_config_forbidden' } };
  }
  if (
    streamableHttp &&
    !(typeof config.mcp_endpoint === 'string' && Boolean(config.mcp_endpoint))
  ) {
    return { status: 400, body: { error: 'mcp_endpoint_required' } };
  }
  if (a2a && !(typeof config.a2a_endpoint === 'string' && Boolean(config.a2a_endpoint))) {
    return { status: 400, body: { error: 'a2a_endpoint_required' } };
  }
  if (a2a) {
    for (const k of ['token', 'authorization', 'api_key', 'apiKey', 'bearer', 'password', 'a2a_token']) {
      if (config[k] != null && config[k] !== '') {
        return { status: 400, body: { error: 'a2a_secrets_plaintext_forbidden' } };
      }
    }
    if (
      typeof config.a2a_secrets_ref === 'string' &&
      config.a2a_secrets_ref &&
      !/^(k8s:secret\/|secret:\/\/)/i.test(config.a2a_secrets_ref.trim())
    ) {
      return { status: 400, body: { error: 'a2a_secrets_plaintext_forbidden' } };
    }
  }
  let egressHosts = null;
  if (!isUser) {
    const endpoint = streamableHttp ? config.mcp_endpoint : a2a ? config.a2a_endpoint : null;
    const endpointHost = endpoint ? egressHostOfUrl(endpoint) : null;
    try {
      const hosts = normalizeEgressHosts(body.egress_hosts == null ? [] : body.egress_hosts);
      const all = endpointHost ? normalizeEgressHosts([...hosts, endpointHost]) : hosts;
      if (all.length) egressHosts = all;
    } catch (err) {
      if (!err.code) throw err;
      return { status: 400, body: { error: err.code, detail: err.detail } };
    }
  }
  if (body.kind === 'agent' && principalId && (isUser || !config.owner_principal_id)) {
    config.owner_principal_id = String(principalId);
  }
  if (body.kind === 'agent' && !config.visibility) {
    config.visibility = 'private';
  }

  let entrypoint = body.entrypoint || null;
  let functionName = body.function || null;
  let bundle_uri = body.bundle_uri;
  let checksum = body.checksum;
  let sigUri = null;
  if (runtime === 'custom') {
    const fnErr = assertCustomFunction(body.kind, functionName);
    if (fnErr) return { status: 400, body: { error: fnErr } };
    entrypoint = null;
    functionName = String(functionName);
    bundle_uri = customBundleUri(functionName);
    checksum = customChecksum(functionName);
  } else if (createAgent) {
    functionName = null;
    entrypoint = PLATFORM_CREATE_AGENT;
    bundle_uri = createAgentBundleUri(body.kind, body.name, body.version);
    checksum = createAgentChecksum(body.kind, body.name, body.version);
  } else if (streamableHttp) {
    functionName = null;
    entrypoint = PLATFORM_STREAMABLE_HTTP;
    bundle_uri = streamableHttpBundleUri(body.name, body.version);
    checksum = streamableHttpChecksum(body.name, body.version);
  } else if (a2a) {
    functionName = null;
    entrypoint = PLATFORM_A2A;
    bundle_uri = a2aBundleUri(body.name, body.version);
    checksum = a2aChecksum(body.name, body.version);
  } else {
    functionName = null;
    if (!String(checksum).startsWith('sha256:')) {
      return { status: 400, body: { error: 'checksum_sha256_required' } };
    }
    if (!isIssuedBundleUri(bundle_uri, tenantId, body)) {
      return { status: 400, body: { error: 'bundle_uri_invalid' } };
    }
    sigUri = UNSIGNED_BUNDLE_MARK;
  }

  try {
    const row = await withTenantTx(client, tenantId, async (c) => {
      if (inheritFrom !== null) await lockLineage(c, tenantId, String(body.name));
      // Bundle identity (bundle-identity.md §2): same name = same lineage, checked in the INSERT TX.
      const prior = await c.query(
        `SELECT config, status FROM source_meta
          WHERE tenant_id = $1::uuid AND kind = $2 AND name = $3`,
        [tenantId, body.kind, body.name]
      );
      const identityErr = checkBundleIdentity({
        kind: body.kind,
        owner: config.owner_principal_id,
        prior: prior.rows || [],
      });
      if (identityErr) return { __http: identityErr };
      if (inheritFrom !== null) {
        const inherited = await inheritedConfig(c, tenantId, {
          fromId: inheritFrom,
          principalId: String(principalId),
          name: body.name,
          runtime,
          icon: config.icon,
          prior: prior.rows,
        });
        if (inherited.error) return { __http: inherited.error };
        config = inherited.config;
      }
      const id = body.id || crypto.randomUUID();
      const ephemeral = body.ephemeral === true;
      const ins = await c.query(
        `INSERT INTO source_meta
           (id, tenant_id, kind, name, version, entrypoint, function, bundle_uri, checksum, sig_uri, config, runtime, status, ephemeral, inputs, secret_refs, egress_hosts)
         VALUES ($1,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,'pending',$13,$14::jsonb,$15::jsonb,$16::jsonb)
         RETURNING id, tenant_id, kind, name, version, entrypoint, function, bundle_uri, checksum, sig_uri, config, runtime, status, ephemeral, inputs, secret_refs, egress_hosts, created_at`,
        [
          id,
          tenantId,
          body.kind,
          body.name,
          body.version,
          entrypoint,
          functionName,
          bundle_uri,
          checksum,
          sigUri,
          JSON.stringify(config),
          runtime,
          ephemeral,
          inputs == null ? null : JSON.stringify(inputs),
          secretRefs == null ? null : JSON.stringify(secretRefs),
          egressHosts == null ? null : JSON.stringify(egressHosts),
        ]
      );
      if (inheritFrom !== null) await inheritVersionState(c, tenantId, inheritFrom, id);
      await insertAudit(c, {
        tenantId,
        actor,
        action: 'source.create',
        resource_type: 'source_meta',
        resource_id: id,
        reason: body.reason || null,
        detail: egressHosts && { egress_hosts: egressHosts },
      });
      return ins.rows[0];
    });
    if (row && row.__http) return row.__http;
    return { status: 201, body: { source: row } };
  } catch (err) {
    if (isUniqueViolation(err)) {
      return { status: 409, body: { error: 'version_exists' } };
    }
    throw err;
  }
}

async function changeAgentVersion(client, tenantId, actor, body, principalId) {
  if (!['nodejs', 'python'].includes(body.runtime || 'nodejs')) return { status: 400, body: { error: 'runtime_invalid' } };
  if (!body.name) return { status: 400, body: { error: 'name_required' } };
  const deferRetire = String(tenantId) === String(platformTenantIdFromEnv());
  const out = await agentVersions.changeAgent(client, tenantId, actor, body, principalId, {
    marker: (name, version) => ({
      bundle_uri: createAgentBundleUri('agent', name, version),
      checksum: createAgentChecksum('agent', name, version),
    }),
    audit: insertAudit,
    candidatesSql: RETIRE_AGENT_CANDIDATES_SQL,
    deferRetire,
  });
  if (deferRetire && out.status === 201 && out.body.kept) {
    const kept = [];
    for (const id of out.body.kept) {
      const r = await retireSource(client, tenantId, actor, id, { reason: `agent_${body.inherit_change.action}` }, { allowForce: false })
        .catch(() => ({ status: 500 }));
      if (r.status !== 200 && r.body?.error !== 'status_not_active') kept.push(id);
    }
    out.body.kept = kept;
  }
  return out;
}

async function loadTenantSourceList(client, tenantId, includeEphemeral, principalId, enforce) {
  return withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      includeEphemeral
        ? `SELECT id, tenant_id, kind, name, version, runtime, status, ephemeral, created_at, config
             FROM source_meta WHERE tenant_id = $1::uuid
             ORDER BY kind, name, created_at DESC`
        : `SELECT id, tenant_id, kind, name, version, runtime, status, ephemeral, created_at, config
             FROM source_meta WHERE tenant_id = $1::uuid AND ephemeral = false
             ORDER BY kind, name, created_at DESC`,
      [tenantId]
    );
    let list = (res.rows || []).filter((r) => !isEditDraft(r));
    const ids = list.map((r) => r.id).filter(Boolean);
    const aclBySourceId = {};
    if (ids.length > 0) {
      const aclRes = await c.query(
        `SELECT source_meta_id::text AS source_meta_id, resource_kind, visibility,
                owner_principal, group_id::text AS group_id, principal_id
           FROM control_source_acl
          WHERE source_meta_id = ANY($1::uuid[])`,
        [ids]
      );
      for (const row of aclRes.rows || []) {
        const key = row.source_meta_id;
        if (!aclBySourceId[key]) aclBySourceId[key] = [];
        aclBySourceId[key].push(row);
      }
    }
    if (enforce && principalId) {
      const memRes = await c.query(
        `SELECT group_id::text AS group_id FROM control_group_members WHERE principal_id = $1`,
        [principalId]
      );
      const groups = new Set((memRes.rows || []).map((r) => r.group_id).filter(Boolean));
      list = filterSourcesForPrincipal(list, principalId, groups, aclBySourceId, true);
    }
    return { list, aclBySourceId };
  });
}

async function listSources(client, tenantId, query = {}, principalId = null) {
  const includeEphemeral =
    query.ephemeral === 'true' ||
    query.ephemeral === '1' ||
    query.ephemeral === true;
  const enforce = enforceFromEnv();
  const platformId = platformTenantIdFromEnv();
  const { list: ownList } = await loadTenantSourceList(
    client,
    tenantId,
    includeEphemeral,
    principalId,
    enforce
  );
  const ownMarked = ownList.map((r) => {
    const s = summarizeSourceForList(r);
    return { ...s, catalog: 'tenant' };
  });

  if (String(tenantId) === String(platformId)) {
    return { status: 200, body: { sources: ownMarked } };
  }

  const { list: platList, aclBySourceId: platAcl } = await loadTenantSourceList(
    client,
    platformId,
    false,
    null,
    false
  );
  const platGlobal = platList.filter((r) =>
    isPlatformCatalogRow(r, platAcl[r.id] || [])
  );
  const keys = new Set(ownMarked.map((r) => `${r.kind}|${r.name}|${r.version}`));
  const merged = [...ownMarked];
  for (const r of platGlobal) {
    const k = `${r.kind}|${r.name}|${r.version}`;
    if (keys.has(k)) continue;
    const s = summarizeSourceForList(r);
    merged.push({ ...s, catalog: 'platform' });
  }
  return { status: 200, body: { sources: merged } };
}

function stripConfigForList(row) {
  return summarizeSourceForList(row);
}

async function getSource(client, tenantId, sourceId) {
  if (!UUID_RE.test(sourceId)) return { status: 404, body: { error: 'source_not_found' } };
  const row = await withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `SELECT id, tenant_id, kind, name, version, entrypoint, function, bundle_uri,
              checksum, config, runtime, status, ephemeral, inputs, secret_refs, egress_hosts, created_at
         FROM source_meta
        WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      [tenantId, sourceId]
    );
    return res.rows && res.rows[0];
  });
  if (!row) return { status: 404, body: { error: 'source_not_found' } };
  for (const k of ['config', 'inputs', 'secret_refs', 'egress_hosts']) {
    if (row[k] && typeof row[k] === 'string') {
      try {
        row[k] = JSON.parse(row[k]);
      } catch {
        row[k] = k === 'config' ? {} : null;
      }
    }
  }
  if (row.inputs === undefined) row.inputs = null;
  if (row.secret_refs === undefined) row.secret_refs = null;
  if (row.egress_hosts === undefined) row.egress_hosts = null;
  return { status: 200, body: { source: row } };
}

/** Replaces the external addresses of one version. An operator permission, not bundle content (egress-registration.md). */
async function putSourceEgress(client, tenantId, actor, sourceId, body) {
  if (!UUID_RE.test(sourceId)) return { status: 404, body: { error: 'source_not_found' } };
  let hosts;
  try {
    hosts = normalizeEgressHosts(body.egress_hosts);
  } catch (err) {
    if (!err.code) throw err;
    return { status: 400, body: { error: err.code, detail: err.detail } };
  }
  return withTenantTx(client, tenantId, async (c) => {
    const cur = await c.query(
      `SELECT egress_hosts FROM source_meta WHERE tenant_id = $1::uuid AND id = $2::uuid FOR UPDATE`,
      [tenantId, sourceId]
    );
    if (!cur.rows || !cur.rows[0]) return { status: 404, body: { error: 'source_not_found' } };
    await c.query(
      `UPDATE source_meta SET egress_hosts = $3::jsonb WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      [tenantId, sourceId, hosts.length ? JSON.stringify(hosts) : null]
    );
    await insertAudit(c, {
      tenantId,
      actor,
      action: 'source.egress',
      resource_type: 'source_meta',
      resource_id: sourceId,
      reason: body.reason || null,
      detail: { before: cur.rows[0].egress_hosts || [], after: hosts },
    });
    return { status: 200, body: { source_id: sourceId, egress_hosts: hosts } };
  });
}

async function listSourceVersions(client, tenantId, kind, name) {
  const rows = await withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `SELECT id, tenant_id, kind, name, version, entrypoint, function, bundle_uri, checksum, runtime, status, created_at
         FROM source_meta
        WHERE tenant_id = $1::uuid AND kind = $2 AND name = $3
        ORDER BY created_at DESC`,
      [tenantId, kind, name]
    );
    return res.rows;
  });
  return { status: 200, body: { sources: rows } };
}

const BUNDLE_DOWNLOAD_MAX_BYTES = 8 * 1024 * 1024;

async function downloadSourceBundle(client, objectStore, tenantId, actor, sourceId) {
  const row = await withTenantTx(client, tenantId, async (c) => {
    const cur = await c.query(
      `SELECT id, kind, name, version, runtime, bundle_uri, checksum, status
         FROM source_meta
        WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      [tenantId, sourceId]
    );
    return cur.rows && cur.rows[0];
  });
  // Read outside the transaction: a slow object store must not hold a database connection.
  if (!row) return { status: 404, body: { error: 'source_not_found' } };
  if (row.runtime === 'custom' || !String(row.bundle_uri || '').startsWith('s3://')) {
    return { status: 400, body: { error: 'bundle_not_downloadable' } };
  }

  let buf;
  try {
    buf = await objectStore.getObject(row.bundle_uri, { tenantId });
  } catch (err) {
    const code = err && err.message;
    if (
      code === 'object_store_unconfigured' ||
      code === 'bundle_uri_tenant_mismatch' ||
      code === 'bundle_missing'
    ) {
      return { status: 422, body: { error: code } };
    }
    throw err;
  }
  if (!buf) {
    return { status: 422, body: { error: 'bundle_missing' } };
  }
  if (buf.length > BUNDLE_DOWNLOAD_MAX_BYTES) {
    return { status: 413, body: { error: 'bundle_too_large', max_bytes: BUNDLE_DOWNLOAD_MAX_BYTES } };
  }

  await withTenantTx(client, tenantId, (c) =>
    insertAudit(c, {
      tenantId,
      actor,
      action: 'source.bundle.download',
      resource_type: 'source_meta',
      resource_id: row.id,
      reason: null,
    })
  );

  return {
    status: 200,
    body: {
      source_id: row.id,
      kind: row.kind,
      name: row.name,
      version: row.version,
      checksum: row.checksum,
      filename: `${row.kind}-${row.name}-${row.version}.zip`,
      byte_length: buf.length,
      content_base64: Buffer.from(buf).toString('base64'),
    },
  };
}

/** Scan at registration, so the warnings are there before anyone activates. Never changes the outcome. */
async function withRegistrationScan(deps, tenantId, created) {
  const row = created.status === 201 && created.body.source;
  if (!row || !bundleScans.isScannable(row)) return created;
  const { result } = await bundleScans.scanTarget(deps, tenantId, row);
  await bundleScans.saveQuietly(deps.client, tenantId, row.id, result);
  const scan = bundleScans.summaryOf(bundleScans.viewOf(result, row.egress_hosts, deps.rules));
  return { status: 201, body: { ...created.body, scan } };
}

/**
 * Scan, then activate the same bytes. The scan runs outside the activation transaction, and with every
 * rule on 'warn' neither a finding nor a failed scan stops the activation (bundle-static-scan.md).
 */
async function activateWithScan(deps, tenantId, actor, sourceId) {
  const { client, objectStore } = deps;
  const row = await bundleScans.loadTarget(client, tenantId, sourceId);
  if (!row || row.status !== 'pending' || !bundleScans.isScannable(row)) {
    return activateSource(client, objectStore, tenantId, actor, sourceId);
  }
  const { buf, result } = await bundleScans.scanTarget(deps, tenantId, row);
  // Unreadable or changed bytes: activation reports that error itself.
  if (!buf || result.error === 'checksum_mismatch') {
    return activateSource(client, objectStore, tenantId, actor, sourceId);
  }
  const view = bundleScans.viewOf(result, row.egress_hosts, deps.rules);
  await bundleScans.saveQuietly(client, tenantId, sourceId, result);
  const refused = bundleScans.refusal(view, deps.rules);
  if (refused) return refused;
  const same = { getObject: async () => buf };
  const out = await activateSource(client, same, tenantId, actor, sourceId, bundleScans.auditDetail(view));
  if (out.status === 200) out.body.scan = bundleScans.summaryOf(view);
  return out;
}

async function activateSource(client, objectStore, tenantId, actor, sourceId, auditDetail = null) {
  return withTenantTx(client, tenantId, async (c) => {
    const cur = await c.query(
      `SELECT id, status, bundle_uri, checksum, runtime, entrypoint, function, kind, name, version,
              config, inputs, secret_refs
         FROM source_meta
        WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      [tenantId, sourceId]
    );
    const row = cur.rows && cur.rows[0];
    if (!row) return { status: 404, body: { error: 'source_not_found' } };
    if (row.status !== 'pending') {
      return { status: 409, body: { error: 'status_not_pending' } };
    }
    const stale = await agentVersions.checkReplacementActivation(c, tenantId, row);
    if (stale) return stale;
    const missingAdmin = adminValueMissing(
      jsonField(row.inputs, null),
      jsonField(row.config, {}),
      jsonField(row.secret_refs, null)
    );
    if (missingAdmin.length) {
      return { status: 422, body: { error: 'inputs_admin_value_missing', inputs: missingAdmin } };
    }

    if (row.runtime === 'custom') {
      const expectUri = customBundleUri(row.function);
      const expectSum = customChecksum(row.function);
      if (row.bundle_uri !== expectUri || row.checksum !== expectSum) {
        return { status: 422, body: { error: 'custom_marker_mismatch' } };
      }
    } else if (isPlatformCreateAgent(row.entrypoint)) {
      const expectUri = createAgentBundleUri(row.kind, row.name, row.version);
      const expectSum = createAgentChecksum(row.kind, row.name, row.version);
      if (row.bundle_uri !== expectUri || row.checksum !== expectSum) {
        return { status: 422, body: { error: 'createAgent_marker_mismatch' } };
      }
    } else if (isPlatformStreamableHttp(row.entrypoint)) {
      const expectUri = streamableHttpBundleUri(row.name, row.version);
      const expectSum = streamableHttpChecksum(row.name, row.version);
      if (row.bundle_uri !== expectUri || row.checksum !== expectSum) {
        return { status: 422, body: { error: 'streamableHttp_marker_mismatch' } };
      }
    } else if (isPlatformA2a(row.entrypoint)) {
      if (row.bundle_uri !== a2aBundleUri(row.name, row.version) || row.checksum !== a2aChecksum(row.name, row.version)) {
        return { status: 422, body: { error: 'a2a_marker_mismatch' } };
      }
    } else {
      let buf;
      try {
        buf = await objectStore.getObject(row.bundle_uri, { tenantId });
      } catch (err) {
        const code = err && err.message;
        if (
          code === 'object_store_unconfigured' ||
          code === 'bundle_uri_tenant_mismatch' ||
          code === 'bundle_missing'
        ) {
          return { status: 422, body: { error: code } };
        }
        throw err;
      }
      if (!buf) {
        return { status: 422, body: { error: 'bundle_missing' } };
      }
      const digest = 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex');
      if (digest !== row.checksum) {
        return {
          status: 422,
          body: { error: 'checksum_mismatch', expected: row.checksum, actual: digest },
        };
      }
    }

    const upd = await c.query(
      `UPDATE source_meta SET status = 'active'
        WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'pending'
        RETURNING id, status`,
      [tenantId, sourceId]
    );
    if (!upd.rows || !upd.rows[0]) {
      return { status: 409, body: { error: 'status_not_pending' } };
    }
    await insertAudit(c, {
      tenantId,
      actor,
      action: 'source.activate',
      resource_type: 'source_meta',
      resource_id: sourceId,
      reason: null,
      detail: auditDetail,
    });
    return { status: 200, body: { source: { id: sourceId, status: 'active' } } };
  });
}

const RETIRE_AGENT_CANDIDATES_SQL = `SELECT id, tenant_id, name, version, config, status, ephemeral
       FROM source_meta
      WHERE tenant_id = $1::uuid AND kind = 'agent' AND status = 'active' AND ephemeral = false`;

/**
 * Agents in other tenants that pin a platform-catalog row (bundle-identity.md §6).
 * A tenant holding its own row of the same kind/name/version resolves to that row → skipped.
 * One tenant GUC per transaction (RLS), so this runs outside the retire transaction.
 */
async function platformRetireDependents(client, platformId, target) {
  const tenants = await client.query(
    `SELECT id::text AS id, display_name FROM tenant_meta ORDER BY display_name, id`
  );
  const out = [];
  for (const t of tenants.rows || []) {
    if (String(t.id) === String(platformId)) continue;
    const deps = await withTenantTx(client, t.id, async (c) => {
      const shadow = await c.query(
        `SELECT 1 AS shadow FROM source_meta
          WHERE tenant_id = $1::uuid AND kind = $2 AND name = $3 AND version = $4 LIMIT 1`,
        [t.id, target.kind, target.name, target.version]
      );
      if ((shadow.rows || []).length > 0) return [];
      const agents = await c.query(RETIRE_AGENT_CANDIDATES_SQL, [t.id]);
      return findRetireDependents({ target, agents: agents.rows || [] });
    });
    out.push(...deps);
  }
  return out;
}

async function retireSource(client, tenantId, actor, sourceId, body, opts = {}) {
  const reason = body && body.reason;
  if (!reason || !String(reason).trim()) {
    return { status: 400, body: { error: 'reason_required' } };
  }
  const force = body.force === true && opts.allowForce !== false;
  const found = await withTenantTx(client, tenantId, async (c) => {
    const cur = await c.query(
      `SELECT id, kind, name, version, status FROM source_meta
        WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      [tenantId, sourceId]
    );
    const row = cur.rows && cur.rows[0];
    if (!row) return { error: { status: 404, body: { error: 'source_not_found' } } };
    if (row.status !== 'active') {
      return { error: { status: 409, body: { error: 'status_not_active' } } };
    }
    const target = { kind: row.kind, name: row.name, version: String(row.version) };
    const agents = await c.query(RETIRE_AGENT_CANDIDATES_SQL, [tenantId]);
    return { target, dependents: findRetireDependents({ target, agents: agents.rows || [], selfId: row.id }) };
  });
  if (found.error) return found.error;
  const dependents = [...found.dependents];
  const platformId = platformTenantIdFromEnv();
  if (String(tenantId) === String(platformId)) {
    dependents.push(...(await platformRetireDependents(client, platformId, found.target)));
  }
  const blocked = retireBlocked({ dependents, force });
  if (blocked) return blocked;

  const auditReason = dependents.length
    ? `${String(reason)} [force: in use by ${dependents.map((d) => `${d.name}@${d.version}`).join(', ')}]`
    : String(reason);
  return withTenantTx(client, tenantId, async (c) => {
    const upd = await c.query(
      `UPDATE source_meta SET status = 'retired'
        WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'active'
        RETURNING id`,
      [tenantId, sourceId]
    );
    if ((upd.rows || []).length === 0) {
      return { status: 409, body: { error: 'status_not_active' } };
    }
    await insertAudit(c, {
      tenantId,
      actor,
      action: 'source.retire',
      resource_type: 'source_meta',
      resource_id: sourceId,
      reason: auditReason,
    });
    return { status: 200, body: { source: { id: sourceId, status: 'retired' } } };
  });
}

/** Publish: ephemeral true → false only (gallery visibility). */
async function publishSource(client, tenantId, actor, sourceId) {
  return withTenantTx(client, tenantId, async (c) => {
    const cur = await c.query(
      `SELECT id, status, ephemeral FROM source_meta
        WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      [tenantId, sourceId]
    );
    const row = cur.rows && cur.rows[0];
    if (!row) return { status: 404, body: { error: 'source_not_found' } };
    if (row.status !== 'active') {
      return { status: 409, body: { error: 'status_not_active' } };
    }
    if (row.ephemeral !== true && row.ephemeral !== 't') {
      return { status: 200, body: { source: { id: sourceId, ephemeral: false } } };
    }
    await c.query(
      `UPDATE source_meta SET ephemeral = false
        WHERE tenant_id = $1::uuid AND id = $2::uuid AND ephemeral = true`,
      [tenantId, sourceId]
    );
    await insertAudit(c, {
      tenantId,
      actor,
      action: 'source.publish',
      resource_type: 'source_meta',
      resource_id: sourceId,
      reason: null,
    });
    return { status: 200, body: { source: { id: sourceId, ephemeral: false } } };
  });
}

/** Retire ephemeral sources older than maxAgeDays (default 7). */
async function gcEphemeralSources(client, tenantId, actor, body) {
  const maxAgeDays = Number(body.max_age_days != null ? body.max_age_days : 7);
  if (!Number.isFinite(maxAgeDays) || maxAgeDays < 1) {
    return { status: 400, body: { error: 'max_age_days_invalid' } };
  }
  return withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `UPDATE source_meta SET status = 'retired'
         WHERE tenant_id = $1::uuid
           AND ephemeral = true
           AND status = 'active'
           AND created_at < now() - ($2::int * interval '1 day')
         RETURNING id`,
      [tenantId, Math.floor(maxAgeDays)]
    );
    const ids = (res.rows || []).map((r) => r.id);
    for (const id of ids) {
      await insertAudit(c, {
        tenantId,
        actor,
        action: 'source.ephemeral.gc',
        resource_type: 'source_meta',
        resource_id: id,
        reason: `ephemeral_ttl_${Math.floor(maxAgeDays)}d`,
      });
    }
    return { status: 200, body: { retired: ids, count: ids.length } };
  });
}

const OVERLAY_VISIBILITIES = new Set(['private', 'group', 'tenant']);

function formatOverlayRow(ov, itemRows) {
  const config = {};
  const secret_refs = {};
  const items = [];
  for (const it of itemRows || []) {
    if (it.user_secret_id != null) {
      items.push({
        key: it.key,
        user_secret_id: String(it.user_secret_id),
        updated_at: it.updated_at,
      });
    } else if (it.secret_ref != null) {
      secret_refs[it.key] = String(it.secret_ref);
      items.push({
        key: it.key,
        secret_ref: String(it.secret_ref),
        updated_at: it.updated_at,
      });
    } else {
      const val = jsonField(it.value, it.value);
      config[it.key] = val;
      items.push({
        key: it.key,
        value: val,
        updated_at: it.updated_at,
      });
    }
  }
  return {
    id: ov.id,
    principal_id: ov.principal_id,
    visibility: ov.visibility || 'private',
    owner_principal: ov.owner_principal || null,
    group_id: ov.group_id || null,
    items,
    config,
    secret_refs,
    updated_at: ov.updated_at,
  };
}

/** `principalId` set → only that person's own settings. */
async function listOverlays(client, tenantId, sourceId, principalId = null) {
  const rows = await withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `SELECT id::text AS id, principal_id, visibility, owner_principal,
              group_id::text AS group_id, updated_at
         FROM user_meta
        WHERE tenant_id = $1::uuid AND source_meta_id = $2::uuid
        ORDER BY principal_id`,
      [tenantId, sourceId]
    );
    const ovs = (res.rows || []).filter((o) => !principalId || o.principal_id === principalId);
    if (!ovs.length) return [];
    const ids = ovs.map((o) => o.id);
    const itemsRes = await c.query(
      `SELECT overlay_id::text AS overlay_id, key, value,
              user_secret_id::text AS user_secret_id, secret_ref, updated_at
         FROM user_meta_items
        WHERE tenant_id = $1::uuid AND overlay_id = ANY($2::uuid[])
        ORDER BY key`,
      [tenantId, ids]
    );
    const byOverlay = new Map();
    for (const it of itemsRes.rows || []) {
      if (!byOverlay.has(it.overlay_id)) byOverlay.set(it.overlay_id, []);
      byOverlay.get(it.overlay_id).push(it);
    }
    return ovs.map((ov) => formatOverlayRow(ov, byOverlay.get(ov.id) || []));
  });
  return { status: 200, body: { overlays: rows } };
}

async function upsertOverlay(
  client,
  tenantId,
  actor,
  sourceId,
  principalId,
  body,
  inputSecretsStore = null
) {
  if (body.secrets != null || body.secret_value != null) {
    return { status: 400, body: { error: 'plaintext_secrets_forbidden' } };
  }
  if (body.secrets_ref != null && String(body.secrets_ref).trim() !== '') {
    return { status: 400, body: { error: 'legacy_secrets_ref_removed' } };
  }

  let visibility = null;
  let groupId = null;
  if (body.visibility != null) {
    visibility = String(body.visibility);
    if (!OVERLAY_VISIBILITIES.has(visibility)) {
      return { status: 400, body: { error: 'visibility_invalid' } };
    }
    if (visibility === 'group') {
      if (!UUID_RE.test(String(body.group_id || ''))) {
        return { status: 400, body: { error: 'group_id_required' } };
      }
      groupId = String(body.group_id);
    }
  }
  const ownerPrincipal =
    body.owner_principal != null && String(body.owner_principal).trim()
      ? String(body.owner_principal).trim()
      : null;

  const hasConfig = body.config !== undefined;
  const config =
    hasConfig && body.config && typeof body.config === 'object' && !Array.isArray(body.config)
      ? body.config
      : {};
  const hasSecretRefs = body.secret_refs !== undefined;
  const secretRefs =
    hasSecretRefs &&
    body.secret_refs &&
    typeof body.secret_refs === 'object' &&
    !Array.isArray(body.secret_refs)
      ? body.secret_refs
      : {};
  const hasItems =
    body.items != null && typeof body.items === 'object' && !Array.isArray(body.items);

  if (
    rejectPlatformKeysInConfig(config) ||
    rejectPlatformKeysInConfig(secretRefs) ||
    (hasItems && rejectPlatformKeysInConfig(body.items))
  ) {
    return { status: 400, body: { error: 'runtime_in_config_forbidden' } };
  }

  const sharedRefsToCheck = { ...secretRefs };
  if (hasItems) {
    for (const [k, entry] of Object.entries(body.items)) {
      if (entry === null) continue;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return { status: 400, body: { error: 'overlay_item_invalid', key: k } };
      }
      const count =
        (Object.prototype.hasOwnProperty.call(entry, 'value') && entry.value !== undefined ? 1 : 0) +
        (entry.user_secret_id != null ? 1 : 0) +
        (entry.secret_ref != null ? 1 : 0);
      if (count !== 1) {
        return { status: 400, body: { error: 'overlay_item_invalid', key: k } };
      }
      if (entry.secret_ref != null) {
        sharedRefsToCheck[k] = String(entry.secret_ref);
      }
    }
  }

  if (Object.keys(sharedRefsToCheck).length > 0 && inputSecretsStore) {
    const refErr = await inputsAdmin.verifySharedRefs(
      inputSecretsStore,
      tenantId,
      sharedRefsToCheck
    );
    if (refErr) return refErr;
  }

  const row = await withTenantTx(client, tenantId, async (c) => {
    const src = await c.query(
      `SELECT id FROM source_meta WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      [tenantId, sourceId]
    );
    if (!src.rows || !src.rows[0]) {
      const err = new Error('source_not_found');
      err.code = 'SOURCE_NOT_FOUND';
      throw err;
    }

    const upsert = await c.query(
      `INSERT INTO user_meta (tenant_id, source_meta_id, principal_id, visibility, owner_principal, group_id)
       VALUES ($1::uuid, $2::uuid, $3, COALESCE($4, 'private'), COALESCE($5, $3), $6::uuid)
       ON CONFLICT (source_meta_id, principal_id)
       DO UPDATE SET visibility = COALESCE($4, user_meta.visibility),
                     owner_principal = COALESCE($5, user_meta.owner_principal),
                     group_id = CASE WHEN $4 IS NULL THEN user_meta.group_id
                                     WHEN $4 = 'group' THEN $6::uuid
                                     ELSE NULL END,
                     updated_at = now()
       RETURNING id::text AS id, principal_id, visibility, owner_principal,
                 group_id::text AS group_id, updated_at`,
      [tenantId, sourceId, principalId, visibility, ownerPrincipal, groupId]
    );
    const ov = upsert.rows[0];

    const upsertItem = async (key, valueJson, userSecretId, secretRef) => {
      await c.query(
        `INSERT INTO user_meta_items (tenant_id, overlay_id, key, value, user_secret_id, secret_ref)
         VALUES ($1::uuid, $2::uuid, $3, $4::jsonb, $5::uuid, $6)
         ON CONFLICT (overlay_id, key)
         DO UPDATE SET value = EXCLUDED.value,
                       user_secret_id = EXCLUDED.user_secret_id,
                       secret_ref = EXCLUDED.secret_ref,
                       updated_at = now()`,
        [tenantId, ov.id, key, valueJson, userSecretId, secretRef]
      );
    };

    if (hasConfig) {
      await c.query(
        `DELETE FROM user_meta_items
          WHERE tenant_id = $1::uuid AND overlay_id = $2::uuid AND value IS NOT NULL`,
        [tenantId, ov.id]
      );
      for (const [k, v] of Object.entries(config)) {
        await upsertItem(k, JSON.stringify(v), null, null);
      }
    }

    if (hasSecretRefs) {
      await c.query(
        `DELETE FROM user_meta_items
          WHERE tenant_id = $1::uuid AND overlay_id = $2::uuid AND secret_ref IS NOT NULL`,
        [tenantId, ov.id]
      );
      for (const [k, ref] of Object.entries(secretRefs)) {
        if (ref != null && String(ref).trim() !== '') {
          await upsertItem(k, null, null, String(ref));
        }
      }
    }

    if (hasItems) {
      for (const [k, entry] of Object.entries(body.items)) {
        if (entry === null) {
          await c.query(
            `DELETE FROM user_meta_items
              WHERE tenant_id = $1::uuid AND overlay_id = $2::uuid AND key = $3`,
            [tenantId, ov.id, k]
          );
          continue;
        }
        if (entry.user_secret_id != null) {
          await upsertItem(k, null, String(entry.user_secret_id), null);
        } else if (entry.secret_ref != null) {
          await upsertItem(k, null, null, String(entry.secret_ref));
        } else {
          await upsertItem(k, JSON.stringify(entry.value), null, null);
        }
      }
    }

    const itemsRes = await c.query(
      `SELECT key, value, user_secret_id::text AS user_secret_id, secret_ref, updated_at
         FROM user_meta_items
        WHERE tenant_id = $1::uuid AND overlay_id = $2::uuid
        ORDER BY key`,
      [tenantId, ov.id]
    );

    await insertAudit(c, {
      tenantId,
      actor,
      action: 'overlay.upsert',
      resource_type: 'user_meta',
      resource_id: `${sourceId}:${principalId}`,
      reason: body.reason || null,
    });
    return formatOverlayRow(ov, itemsRes.rows || []);
  }).catch((err) => {
    if (err.code === 'SOURCE_NOT_FOUND') {
      return { __http: { status: 404, body: { error: 'source_not_found' } } };
    }
    throw err;
  });
  if (row && row.__http) return row.__http;
  return { status: 200, body: { overlay: row } };
}

async function deleteOverlay(client, tenantId, actor, sourceId, principalId, body) {
  const reason = body && body.reason;
  if (!reason || !String(reason).trim()) {
    return { status: 400, body: { error: 'reason_required' } };
  }
  return withTenantTx(client, tenantId, async (c) => {
    const del = await c.query(
      `DELETE FROM user_meta
        WHERE tenant_id = $1::uuid AND source_meta_id = $2::uuid AND principal_id = $3
        RETURNING id`,
      [tenantId, sourceId, principalId]
    );
    if (!del.rows || !del.rows[0]) {
      return { status: 404, body: { error: 'overlay_not_found' } };
    }
    await insertAudit(c, {
      tenantId,
      actor,
      action: 'overlay.delete',
      resource_type: 'user_meta',
      resource_id: `${sourceId}:${principalId}`,
      reason: String(reason),
    });
    return { status: 200, body: { deleted: true } };
  });
}


function jsonField(v, fallback) {
  if (v == null) return fallback;
  if (typeof v === 'string') {
    try {
      return JSON.parse(v);
    } catch {
      return fallback;
    }
  }
  return v;
}

/** Admin shared input secret in ns aura-mcp-secrets (labels scope=shared + tenant). */
async function upsertSharedSecret(store, client, tenantId, actor, name, body) {
  if (!store) return { status: 501, body: { error: 'secrets_store_unavailable' } };
  try {
    const denied = await inputsAdmin.assertSharedWritable(store, tenantId, name);
    if (denied) return denied;
    const item = await store.upsert({
      name,
      data: body.data || {},
      merge: body.merge !== false,
      labels: inputsAdmin.sharedLabels(tenantId),
    });
    await withTenantTx(client, tenantId, async (c) => {
      await insertAudit(c, {
        tenantId,
        actor,
        action: 'secret.upsert',
        resource_type: 'k8s_secret',
        resource_id: `${store.namespace}/${item.name}`,
        reason: body.reason || null,
      });
    });
    return { status: 200, body: { secret: item } };
  } catch (err) {
    const code = err && err.code;
    if (code === 'INVALID_SECRET_NAME') return { status: 400, body: { error: 'invalid_secret_name' } };
    if (code === 'INVALID_SECRET_KEY') return { status: 400, body: { error: 'invalid_secret_key' } };
    if (code === 'DATA_REQUIRED') return { status: 400, body: { error: 'data_required' } };
    if (code === 'VALUE_REQUIRED') return { status: 400, body: { error: 'value_required' } };
    return { status: 502, body: { error: 'secrets_upsert_failed', detail: String(err.message || err) } };
  }
}

async function listSecrets(secretsStore) {
  if (!secretsStore) {
    return { status: 501, body: { error: 'secrets_store_unavailable' } };
  }
  try {
    const items = await secretsStore.list();
    return { status: 200, body: { items } };
  } catch (err) {
    const code = err && err.code;
    if (code === 'SECRETS_STORE_UNAVAILABLE') {
      return { status: 501, body: { error: 'secrets_store_unavailable' } };
    }
    return { status: 502, body: { error: 'secrets_list_failed', detail: String(err.message || err) } };
  }
}

async function upsertSecret(secretsStore, client, tenantId, actor, name, body) {
  if (!secretsStore) {
    return { status: 501, body: { error: 'secrets_store_unavailable' } };
  }
  try {
    const item = await secretsStore.upsert({
      name,
      data: body.data || {},
      merge: body.merge !== false,
    });
    await withTenantTx(client, tenantId, async (c) => {
      await insertAudit(c, {
        tenantId,
        actor,
        action: 'secret.upsert',
        resource_type: 'k8s_secret',
        resource_id: item.name,
        reason: body.reason || null,
      });
    });
    return { status: 200, body: { secret: item } };
  } catch (err) {
    const code = err && err.code;
    if (code === 'INVALID_SECRET_NAME') {
      return { status: 400, body: { error: 'invalid_secret_name' } };
    }
    if (code === 'INVALID_SECRET_KEY') {
      return { status: 400, body: { error: 'invalid_secret_key' } };
    }
    if (code === 'DATA_REQUIRED' || code === 'VALUE_REQUIRED') {
      return { status: 400, body: { error: code === 'VALUE_REQUIRED' ? 'value_required' : 'data_required' } };
    }
    if (code === 'SECRETS_STORE_UNAVAILABLE') {
      return { status: 501, body: { error: 'secrets_store_unavailable' } };
    }
    return { status: 502, body: { error: 'secrets_upsert_failed', detail: String(err.message || err) } };
  }
}

async function listAudit(client, tenantId, query) {
  let limit = Number(query.limit || 50);
  if (!Number.isFinite(limit) || limit < 1) limit = 50;
  if (limit > 200) limit = 200;
  const cursor = query.cursor ? String(query.cursor) : null;
  const action = query.action ? String(query.action).trim() : null;
  const actionFilter = action || null;

  const rows = await withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `SELECT id::text AS id, actor, action, resource_type, resource_id, reason, detail, at
         FROM control_audit
        WHERE tenant_id = $1::uuid
          AND ($2::text IS NULL OR at < (SELECT at FROM control_audit WHERE id = $2::uuid AND tenant_id = $1::uuid))
          AND ($4::text IS NULL OR action = $4 OR action LIKE $4 || '.%')
        ORDER BY at DESC, id DESC
        LIMIT $3`,
      [tenantId, cursor, limit, actionFilter]
    );
    return res.rows;
  });
  const next_cursor =
    rows.length === limit && rows[rows.length - 1] ? rows[rows.length - 1].id : null;
  return { status: 200, body: { items: rows, next_cursor } };
}

async function insertAudit(c, { tenantId, actor, action, resource_type, resource_id, reason, detail = null }) {
  await c.query(
    `INSERT INTO control_audit (tenant_id, actor, action, resource_type, resource_id, reason, detail)
     VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::jsonb)`,
    [tenantId, actor, action, resource_type, resource_id, reason, detail && JSON.stringify(detail)]
  );
}

function isUniqueViolation(err) {
  return err && (err.code === '23505' || /unique|duplicate/i.test(String(err.message || '')));
}

module.exports = {
  createAdminHandlers,
  CONTENT_IMMUTABLE,
  UUID_RE,
  BUNDLE_DOWNLOAD_MAX_BYTES,
  customBundleUri,
  customChecksum,
  assertCustomFunction,
  PLATFORM_CREATE_AGENT,
  PLATFORM_STREAMABLE_HTTP,
  isPlatformCreateAgent,
  isPlatformStreamableHttp,
  usesStreamableHttpConfig,
  createAgentBundleUri,
  createAgentChecksum,
  streamableHttpBundleUri,
  streamableHttpChecksum,
  PLATFORM_A2A,
  isPlatformA2a,
  a2aBundleUri,
  a2aChecksum,
};
