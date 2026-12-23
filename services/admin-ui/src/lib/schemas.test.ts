import { describe, expect, it } from 'vitest';
import {
  auditListSchema,
  createCustomSourceSchema,
  createPlatformA2aSchema,
  createPlatformCreateAgentSchema,
  createPlatformStreamableHttpSchema,
  createSourceSchema,
  overlaySchema,
  reasonSchema,
  sessionSchema,
  uuidSchema,
} from './schemas';

describe('schemas', () => {
  it('accepts session with bearer and baseUrl', () => {
    const parsed = sessionSchema.parse({
      bearer: 'ops-token',
      baseUrl: 'http://localhost:8080',
    });
    expect(parsed.bearer).toBe('ops-token');
  });

  it('validates tenant UUID', () => {
    expect(() => uuidSchema.parse('not-a-uuid')).toThrow();
    expect(
      uuidSchema.parse('11111111-1111-4111-8111-111111111111')
    ).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('rejects runtime key inside source config', () => {
    const result = createSourceSchema.safeParse({
      kind: 'agent',
      name: 'help',
      version: '1.0.0',
      entrypoint: 'mod:main',
      bundle_uri: 's3://aura-content/tenants/t/bundles/a',
      checksum: 'sha256:' + 'a'.repeat(64),
      config: { runtime: 'python' },
    });
    expect(result.success).toBe(false);
  });

  it('accepts custom Function registration without bundle fields', () => {
    const parsed = createCustomSourceSchema.parse({
      kind: 'agent',
      name: 'help',
      version: '1.0.0',
      function: 'aura-agent-invoke-help',
      runtime: 'custom',
    });
    expect(parsed.runtime).toBe('custom');
    expect(parsed.function).toBe('aura-agent-invoke-help');
  });

  it('accepts aura:createAgent without bundle_uri/checksum', () => {
    const parsed = createPlatformCreateAgentSchema.parse({
      kind: 'agent',
      name: 'research-agent',
      version: '1-nodejs',
      entrypoint: 'aura:createAgent',
      runtime: 'nodejs',
      config: { model: 'aura-default' },
    });
    expect(parsed.entrypoint).toBe('aura:createAgent');
    expect(parsed).not.toHaveProperty('bundle_uri');
  });

  it('rejects mcp for platform createAgent schema', () => {
    expect(
      createPlatformCreateAgentSchema.safeParse({
        kind: 'mcp',
        name: 'x',
        version: '1',
        entrypoint: 'aura:createAgent',
        runtime: 'nodejs',
      }).success
    ).toBe(false);
  });

  it('accepts aura:streamableHttp without bundle_uri/checksum', () => {
    const parsed = createPlatformStreamableHttpSchema.parse({
      kind: 'mcp',
      name: 'hydradb-rag',
      version: '1',
      entrypoint: 'aura:streamableHttp',
      runtime: 'nodejs',
      config: {
        transport: 'streamable_http',
        mcp_endpoint: 'http://hydradb-mcp.hydradb.svc.cluster.local/mcp',
      },
    });
    expect(parsed.entrypoint).toBe('aura:streamableHttp');
    expect(parsed).not.toHaveProperty('bundle_uri');
  });

  it('rejects streamableHttp without mcp_endpoint', () => {
    expect(
      createPlatformStreamableHttpSchema.safeParse({
        kind: 'mcp',
        name: 'x',
        version: '1',
        entrypoint: 'aura:streamableHttp',
        runtime: 'nodejs',
        config: { transport: 'streamable_http' },
      }).success
    ).toBe(false);
  });

  it('rejects agent for platform streamableHttp schema', () => {
    expect(
      createPlatformStreamableHttpSchema.safeParse({
        kind: 'agent',
        name: 'x',
        version: '1',
        entrypoint: 'aura:streamableHttp',
        runtime: 'nodejs',
        config: { mcp_endpoint: 'https://x/mcp' },
      }).success
    ).toBe(false);
  });

  it('accepts aura:a2a without bundle_uri/checksum when a2a_endpoint is set', () => {
    const parsed = createPlatformA2aSchema.parse({
      kind: 'agent',
      name: 'remote-a2a',
      version: '1',
      entrypoint: 'aura:a2a',
      runtime: 'nodejs',
      config: { a2a_endpoint: 'https://remote.example.com/a2a' },
    });
    expect(parsed.entrypoint).toBe('aura:a2a');
    expect(parsed).not.toHaveProperty('bundle_uri');
  });

  it('rejects aura:a2a without a2a_endpoint', () => {
    expect(
      createPlatformA2aSchema.safeParse({
        kind: 'agent',
        name: 'x',
        version: '1',
        entrypoint: 'aura:a2a',
        runtime: 'nodejs',
        config: {},
      }).success
    ).toBe(false);
  });

  it('rejects aura:a2a plaintext token in config', () => {
    expect(
      createPlatformA2aSchema.safeParse({
        kind: 'agent',
        name: 'x',
        version: '1',
        entrypoint: 'aura:a2a',
        runtime: 'nodejs',
        config: { a2a_endpoint: 'https://x/a2a', token: 'plain' },
      }).success
    ).toBe(false);
  });

  it('rejects mcp for platform a2a schema', () => {
    expect(
      createPlatformA2aSchema.safeParse({
        kind: 'mcp',
        name: 'x',
        version: '1',
        entrypoint: 'aura:a2a',
        runtime: 'nodejs',
        config: { a2a_endpoint: 'https://x/a2a' },
      }).success
    ).toBe(false);
  });

  it('rejects custom Function without allowlisted prefix', () => {
    expect(
      createCustomSourceSchema.safeParse({
        kind: 'agent',
        name: 'help',
        version: '1.0.0',
        function: 'my-fn',
        runtime: 'custom',
      }).success
    ).toBe(false);
  });

  it('rejects plaintext secrets on overlay', () => {
    const result = overlaySchema.safeParse({
      principal_id: 'user-1',
      config: {},
      visibility: 'tenant',
      secret_value: 'nope',
    });
    expect(result.success).toBe(false);
  });

  it('requires reason for retire/delete', () => {
    expect(reasonSchema.safeParse({ reason: '' }).success).toBe(false);
    expect(reasonSchema.safeParse({ reason: 'superseded' }).success).toBe(true);
  });

  it('parses audit list envelope', () => {
    const parsed = auditListSchema.parse({
      items: [
        {
          id: 'a1',
          actor: 'ops',
          action: 'source.activate',
          resource_type: 'source_meta',
          resource_id: 's1',
          reason: null,
          at: '2026-11-20T00:00:00.000Z',
        },
      ],
      next_cursor: null,
    });
    expect(parsed.items).toHaveLength(1);
  });
});
