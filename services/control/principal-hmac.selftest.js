'use strict';

const assert = require('assert');
const crypto = require('crypto');
const {
  verifyHmacPrincipal,
  isChatUserPath,
  mintHmacTokenForTest,
} = require('./principal-hmac');
const { createAdminHandlers } = require('./admin-http');

function b64url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function mint(secret, claims) {
  const body = b64url(JSON.stringify(claims));
  const sig = crypto.createHmac('sha256', secret).update(body, 'utf8').digest('hex');
  return `${body}.${sig}`;
}

async function main() {
  const secret = 'aura-dev-hmac-change-me';
  const tok = mint(secret, {
    tenant_id: '11111111-1111-4111-8111-111111111111',
    principal_id: 'acl-admin-smoke',
    exp: Math.floor(Date.now() / 1000) + 3600,
  });

  const ok = verifyHmacPrincipal(`Bearer ${tok}`, secret);
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.tenant_id, '11111111-1111-4111-8111-111111111111');
  assert.strictEqual(ok.principal_id, 'acl-admin-smoke');

  assert.strictEqual(verifyHmacPrincipal(`Bearer ${tok}`, 'wrong').ok, false);
  assert.strictEqual(verifyHmacPrincipal(null, secret).ok, false);
  assert.strictEqual(
    verifyHmacPrincipal(
      `Bearer ${mint(secret, { tenant_id: 't', principal_id: 'p', exp: 1 })}`,
      secret
    ).ok,
    false
  );

  const helperTok = mintHmacTokenForTest(secret, 't1', 'u1', Math.floor(Date.now() / 1000) + 60);
  assert.strictEqual(verifyHmacPrincipal(`Bearer ${helperTok}`, secret).ok, true);

  assert.strictEqual(isChatUserPath('GET', '/v1/sources'), true);
  assert.strictEqual(isChatUserPath('GET', '/v1/me'), true);
  assert.strictEqual(isChatUserPath('POST', '/v1/me/secrets'), true);
  assert.strictEqual(isChatUserPath('DELETE', '/v1/me/secrets/abc'), true);
  assert.strictEqual(isChatUserPath('PUT', '/v1/me/inputs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), true);
  assert.strictEqual(isChatUserPath('GET', '/v1/me/inputs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), true);
  assert.strictEqual(isChatUserPath('PUT', '/v1/me/inputs/mcp/notion'), false);
  assert.strictEqual(isChatUserPath('GET', '/v1/me/inputs/check'), true);
  assert.strictEqual(isChatUserPath('PUT', '/v1/me/inputs/tenant/x'), false);
  assert.strictEqual(isChatUserPath('PUT', '/v1/secrets/x'), false);
  assert.strictEqual(isChatUserPath('GET', '/v1/principals'), false);
  assert.strictEqual(isChatUserPath('GET', '/v1/tenants'), false);
  assert.strictEqual(isChatUserPath('GET', '/v1/sources/abc/acl'), false);
  assert.strictEqual(isChatUserPath('PUT', '/v1/sources/abc/visibility'), true);

  // Dual auth via createAdminHandlers: ops bearer OR HMAC user JWT on chat paths
  const client = {
    async query(sql) {
      if (/FROM source_meta/i.test(sql) && /SELECT/i.test(sql)) {
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
  const opsToken = 'ops-dev-token';
  const { dispatch } = createAdminHandlers({
    client,
    authenticate: (authorization) => {
      const raw = authorization || '';
      if (raw === `Bearer ${opsToken}` || raw === opsToken) {
        return { ok: true, actor: 'ops', role: 'ops' };
      }
      const v = verifyHmacPrincipal(authorization, secret);
      if (!v.ok) return { ok: false, error: 'unauthorized' };
      return {
        ok: true,
        actor: v.principal_id,
        role: 'user',
        tenant_id: v.tenant_id,
        principal_id: v.principal_id,
      };
    },
  });

  const sourcesUser = await dispatch({
    method: 'GET',
    path: '/v1/sources?ephemeral=true',
    authorization: `Bearer ${tok}`,
    headers: {
      // forged headers must be overridden by JWT claims
      'x-aura-tenant-id': '00000000-0000-4000-8000-000000000000',
      'x-aura-principal-id': 'forged',
    },
    query: { ephemeral: 'true' },
  });
  assert.strictEqual(sourcesUser.status, 200, JSON.stringify(sourcesUser.body));

  const denyAcl = await dispatch({
    method: 'GET',
    path: '/v1/principals',
    authorization: `Bearer ${tok}`,
    headers: {},
  });
  assert.strictEqual(denyAcl.status, 403);

  const opsOk = await dispatch({
    method: 'GET',
    path: '/v1/tenants',
    authorization: `Bearer ${opsToken}`,
  });
  assert.strictEqual(opsOk.status, 200);

  console.log('principal-hmac.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
