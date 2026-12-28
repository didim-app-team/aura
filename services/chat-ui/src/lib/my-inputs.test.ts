import { describe, expect, it } from 'vitest';
import {
  checkMyInputs,
  createMySecret,
  deleteMySecret,
  getMyInputs,
  inputErrorFromResult,
  inputErrorText,
  inputStatus,
  listMySecrets,
  parseInputText,
  putMyInputs,
  secretUseLabels,
  updateMySecret,
  type EditableInput,
} from './my-inputs';

type Call = { url: string; method: string; body?: unknown; headers: Record<string, string> };

function recorder(responses: Array<[number, unknown]>) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const [status, body] = responses.shift() ?? [200, {}];
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { calls, opts: { tenantId: 't1', principalId: 'u1', fetchImpl } };
}

describe('my-inputs client', () => {
  it('lists, creates, rotates and deletes personal secrets', async () => {
    const r = recorder([
      [200, { items: [{ id: 's1', name: 'n', used_by: [] }] }],
      [201, { secret: { id: 's2', name: 'notion', used_by: [] } }],
      [200, { secret: { id: 's2', name: 'notion' } }],
      [409, { error: 'secret_in_use', used_by: [{ source_name: 'notion' }] }],
      [200, { deleted: true }],
    ]);
    expect((await listMySecrets(r.opts))[0].id).toBe('s1');
    expect((await createMySecret({ ...r.opts, name: 'notion', value: 'v' })).id).toBe('s2');
    await updateMySecret({ ...r.opts, id: 's2', value: '' , name: 'notion' });
    await expect(deleteMySecret({ ...r.opts, id: 's2' })).rejects.toMatchObject({ status: 409, message: 'secret_in_use' });
    await deleteMySecret({ ...r.opts, id: 's2', force: true });
    expect(r.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET /v1/me/secrets',
      'POST /v1/me/secrets',
      'PUT /v1/me/secrets/s2',
      'DELETE /v1/me/secrets/s2',
      'DELETE /v1/me/secrets/s2?force=true',
    ]);
    expect(r.calls[1].body).toEqual({ name: 'notion', value: 'v' });
    expect(r.calls[2].body).toEqual({ name: 'notion' }); // blank value = keep
    expect(r.calls[0].headers['x-aura-principal-id']).toBe('u1');
  });

  it('reads and writes bindings, checks agent', async () => {
    const item: EditableInput = { name: 'notion_token', type: 'string', secret: true, required: true, admin_value_set: false, binding: null };
    const r = recorder([
      [200, { overlay_id: null, items: [item] }],
      [200, { overlay_id: 'ov-1', items: [{ ...item, binding: { user_secret_id: 's1' } }] }],
      [200, { missing: [{ server: 'notion', input: 'notion_token', label: 'Notion 토큰' }] }],
    ]);
    expect(await getMyInputs({ ...r.opts, sourceId: 'src-1' })).toEqual({ overlayId: null, items: [item] });
    const after = await putMyInputs({ ...r.opts, sourceId: 'src-1', items: { notion_token: { user_secret_id: 's1' } } });
    expect(after.overlayId).toBe('ov-1');
    expect(after.items[0].binding).toEqual({ user_secret_id: 's1' });
    expect((await checkMyInputs({ ...r.opts, agent: 'helper', version: '0.1' }))[0].label).toBe('Notion 토큰');
    expect(r.calls.map((c) => c.url)).toEqual([
      '/v1/me/inputs/src-1',
      '/v1/me/inputs/src-1',
      '/v1/me/inputs/check?agent=helper&version=0.1',
    ]);
    expect(r.calls[1].body).toEqual({ items: { notion_token: { user_secret_id: 's1' } } });
  });
});

describe('input helpers', () => {
  it('groups secret uses by name across versions', () => {
    expect(
      secretUseLabels([
        { source_meta_id: 'a', kind: 'mcp', source_name: 'notion', key: 'token' },
        { source_meta_id: 'b', kind: 'mcp', source_name: 'notion', key: 'token' },
        { source_meta_id: 'c', kind: 'mcp', source_name: 'slack', key: 'token' },
      ]),
    ).toEqual(['notion · token', 'slack · token']);
  });

  const base: EditableInput = { name: 'a', type: 'string', admin_value_set: false, binding: null };
  it('status badge', () => {
    expect(inputStatus({ ...base, binding: { value: 'x' } })).toBe('mine');
    expect(inputStatus({ ...base, admin_value_set: true })).toBe('admin');
    expect(inputStatus({ ...base, required: true })).toBe('needed');
    expect(inputStatus(base)).toBe('empty');
  });
  it('parses typed text', () => {
    expect(parseInputText({ ...base, type: 'number', validate: { max: 10 } }, '3')).toEqual({ ok: true, value: 3 });
    expect(parseInputText({ ...base, type: 'number', validate: { max: 10 } }, '30').ok).toBe(false);
    expect(parseInputText({ ...base, type: 'url' }, 'javascript:x').ok).toBe(false);
    expect(parseInputText({ ...base, type: 'select', options: ['us'] }, 'us')).toEqual({ ok: true, value: 'us' });
    expect(parseInputText({ ...base, validate: { pattern: '^p-' } }, 'x').ok).toBe(false);
  });
  it('tool error text', () => {
    expect(inputErrorText('inputs_required', ['notion_token'])).toContain('notion_token');
    expect(inputErrorText('secrets_personal_unresolved')).toContain('시크릿 관리');
    expect(inputErrorText('other')).toBeNull();
    expect(inputErrorFromResult({ ok: false, error: 'inputs_required', inputs: ['k'] })).toContain('k');
    expect(inputErrorFromResult('{"error":"secrets_personal_unresolved","inputs":["t"]}')).toContain('t');
    expect(inputErrorFromResult('plain text')).toBeNull();
    // Only what the user can fix points to the settings menu.
    expect(inputErrorFromResult({ error: 'inputs_required' })).toContain('시크릿 관리');
    expect(inputErrorFromResult({ error: 'secrets_unresolved' })).toContain('관리자에게');
    expect(inputErrorFromResult({ error: 'secrets_unresolved' })).not.toContain('시크릿 관리');
  });
});
