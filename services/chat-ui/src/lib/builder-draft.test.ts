import { describe, expect, it } from 'vitest';
import {
  applyOverlayReport,
  builderCloseAction,
  builderSaveState,
  canResumeDraft,
  draftFingerprint,
  draftToolRefs,
  resolveDraftSelection,
  restoreDraft,
  retireSupersededDraft,
  unlistedToolRefs,
} from './builder-draft';
import { createCreateAgentSource, type AgentSource, type McpToolRef } from './sources';

const empty = { goal: '', instructions: '', temperature: 1, tools: [], visibility: 'private' };
const emptyFp = draftFingerprint(empty, {}, []);
const filledFp = draftFingerprint({ ...empty, goal: 'g', instructions: 'i' }, {}, []);

describe('builderCloseAction', () => {
  const base = { blocked: false, name: '', appliedFp: null, formFp: emptyFp };

  it('closes an untouched new builder', () => {
    expect(builderCloseAction(base)).toBe('close');
    expect(builderCloseAction({ ...base, name: '  ' })).toBe('close');
  });

  it('warns about input before the first save', () => {
    expect(builderCloseAction({ ...base, name: '도우미' })).toBe('confirm-unsaved');
    expect(builderCloseAction({ ...base, formFp: filledFp })).toBe('confirm-unsaved');
  });

  it('tells where a saved draft lives', () => {
    expect(builderCloseAction({ ...base, name: 'a', appliedFp: filledFp, formFp: filledFp })).toBe(
      'confirm-saved',
    );
  });

  it('warns about changes after a save', () => {
    expect(builderCloseAction({ ...base, name: 'a', appliedFp: filledFp, formFp: emptyFp })).toBe(
      'confirm-changes',
    );
  });

  it('blocks while saving or testing', () => {
    expect(builderCloseAction({ ...base, blocked: true })).toBe('blocked');
  });
});

describe('builderSaveState', () => {
  it('reports each state', () => {
    expect(builderSaveState({ saving: false, appliedFp: null, formFp: filledFp })).toBe('unsaved');
    expect(builderSaveState({ saving: true, appliedFp: null, formFp: filledFp })).toBe('saving');
    expect(builderSaveState({ saving: false, appliedFp: filledFp, formFp: filledFp })).toBe('saved');
    expect(builderSaveState({ saving: false, appliedFp: filledFp, formFp: emptyFp })).toBe('changed');
  });
});

const refs: McpToolRef[] = [
  { server: 'notion', version: '1', overlay_id: 'ov-1', approval_required: ['send'] },
  { server: 'weather', version: '2' },
  { server: 'gone', version: '0.9', overlay_id: 'ov-9', approval_required: '*' },
];
const options = [
  { id: 'n-1', name: 'notion', version: '1' },
  { id: 'w-2', name: 'weather', version: '2' },
  { id: 's-1', name: 'slack', version: '1' },
];
const draft: AgentSource = {
  id: 'd-1',
  name: 'agent-1234abcd',
  version: '0.0.1-x',
  status: 'active',
  kind: 'agent',
  ephemeral: true,
  entrypoint: 'aura:createAgent',
  runtime: 'nodejs',
  ownerPrincipalId: 'me',
  visibility: 'group',
  config: {
    display_name: '회의록 도우미',
    goal: '회의 정리',
    system_prompt: '회의 정리\n\n짧게 쓴다.',
    temperature: 0.3,
    visibility: 'group',
    tools: refs,
    owner_principal_id: 'me',
    model: 'm-1',
    icon: 'chart',
    sub_agents: [{ name: 'helper', version: '1' }],
  },
};
const withConfig = (patch: Record<string, unknown>): AgentSource => ({
  ...draft,
  config: { ...draft.config, ...patch },
});

describe('canResumeDraft', () => {
  it('accepts my active builder draft', () => {
    expect(canResumeDraft(draft, 'me')).toBe(true);
    expect(canResumeDraft(withConfig({ tools: undefined }), 'me')).toBe(true);
  });

  it('rejects other owners, published rows and other formats', () => {
    expect(canResumeDraft(draft, 'you')).toBe(false);
    expect(canResumeDraft(draft, '')).toBe(false);
    expect(canResumeDraft({ ...draft, ephemeral: false }, 'me')).toBe(false);
    expect(canResumeDraft({ ...draft, status: 'retired' }, 'me')).toBe(false);
    expect(canResumeDraft({ ...draft, entrypoint: 'main:run' }, 'me')).toBe(false);
    expect(canResumeDraft({ ...draft, runtime: 'python' }, 'me')).toBe(false);
    expect(canResumeDraft({ ...draft, hasBundleExtras: true }, 'me')).toBe(false);
    expect(canResumeDraft({ ...draft, visibility: 'global' }, 'me')).toBe(false);
    expect(canResumeDraft(withConfig({ tools: ['notion'] }), 'me')).toBe(false);
    expect(
      canResumeDraft(withConfig({ tools: [{ server: 'notion', version: '1', name: 'send' }] }), 'me'),
    ).toBe(false);
  });
});

function fakeFetch(routes: Record<string, { status?: number; body?: unknown }>) {
  const calls: { key: string; body?: any }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`;
    calls.push({ key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const r = routes[key] ?? { status: 404 };
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const wire = {
  id: 'd-1',
  name: draft.name,
  version: draft.version,
  status: 'active',
  kind: 'agent',
  ephemeral: true,
  entrypoint: 'aura:createAgent',
  runtime: 'nodejs',
  inputs: null,
  secret_refs: null,
  egress_hosts: null,
  config: draft.config,
};
const card: AgentSource = { ...draft, entrypoint: undefined, config: {} };
const opts = { tenantId: 't', principalId: 'me' };

describe('resolveDraftSelection', () => {
  it('opens chat without a lookup for published agents and other owners', async () => {
    const f = fakeFetch({});
    expect(await resolveDraftSelection({ ...opts, fetchImpl: f.fetchImpl, agent: { ...card, ephemeral: false } })).toEqual({ kind: 'chat' });
    expect(await resolveDraftSelection({ ...opts, principalId: 'you', fetchImpl: f.fetchImpl, agent: card })).toEqual({ kind: 'chat' });
    expect(f.calls).toHaveLength(0);
  });

  it('resumes with the full detail', async () => {
    const f = fakeFetch({ 'GET /v1/sources/d-1': { body: { source: wire } } });
    const r = await resolveDraftSelection({ ...opts, fetchImpl: f.fetchImpl, agent: card });
    expect(r.kind).toBe('resume');
    expect(r.kind === 'resume' && r.draft.config).toEqual(draft.config);
  });

  it('falls back to chat for other formats', async () => {
    for (const source of [
      { ...wire, entrypoint: 'main:run' },
      { ...wire, inputs: [{ name: 'x' }] },
    ]) {
      const f = fakeFetch({ 'GET /v1/sources/d-1': { body: { source } } });
      expect(await resolveDraftSelection({ ...opts, fetchImpl: f.fetchImpl, agent: card })).toEqual({ kind: 'chat' });
    }
  });

  it('reports a failed lookup', async () => {
    const f = fakeFetch({ 'GET /v1/sources/d-1': { status: 500 } });
    expect(await resolveDraftSelection({ ...opts, fetchImpl: f.fetchImpl, agent: card })).toEqual({ kind: 'error' });
  });
});

describe('restoreDraft', () => {
  const r = restoreDraft(draft);

  it('restores every builder field', () => {
    expect(r.name).toBe('회의록 도우미');
    expect(r.icon).toBe('chart');
    expect(r.form).toEqual({
      goal: '회의 정리',
      instructions: '짧게 쓴다.',
      temperature: 0.3,
      tools: ['notion@1', 'weather@2', 'gone@0.9'],
      visibility: 'group',
      icon: 'chart',
      approvals: { 'notion@1': ['send'], 'gone@0.9': ['*'] },
    });
  });

  it('counts an icon change', () => {
    const formFp = draftFingerprint({ ...r.form, icon: 'email' }, {}, r.refs);
    expect(builderCloseAction({ blocked: false, name: r.name, appliedFp: r.fingerprint, formFp })).toBe('confirm-changes');
    const fresh = draftFingerprint({ ...empty, icon: 'email' }, {}, []);
    expect(builderCloseAction({ blocked: false, name: '', appliedFp: null, formFp: fresh })).toBe('confirm-unsaved');
    expect(draftFingerprint({ ...empty, icon: 'default' }, {}, [])).toBe(emptyFp);
    expect(canResumeDraft(withConfig({ icon: 'custom' }), 'me')).toBe(false);
  });

  it('stays clean when the panels load their overlays', () => {
    let o = applyOverlayReport({}, r.refs, 'notion@1', 'ov-1', false);
    o = applyOverlayReport(o, r.refs, 'weather@2', 'ov-2', false);
    o = applyOverlayReport(o, r.refs, 'notion@1', null, false);
    expect(draftFingerprint(r.form, o, r.refs)).toBe(r.fingerprint);
    // The stored link stays; a missing one is attached on the next save.
    expect(draftToolRefs(options, r.form.tools, o, r.form.approvals ?? {}, r.refs)).toEqual([
      refs[0],
      { ...refs[1], overlay_id: 'ov-2' },
      refs[2],
    ]);
  });

  it('keeps a stored overlay that differs from the loaded one', () => {
    const o = applyOverlayReport({}, r.refs, 'notion@1', 'ov-other', false);
    expect(draftFingerprint(r.form, o, r.refs)).toBe(r.fingerprint);
    expect(draftToolRefs(options, ['notion@1'], o, {}, r.refs)[0].overlay_id).toBe('ov-1');
  });

  it('counts an overlay the user just saved', () => {
    const same = applyOverlayReport({}, r.refs, 'notion@1', 'ov-1', true);
    expect(draftFingerprint(r.form, same, r.refs)).toBe(r.fingerprint);
    const o = applyOverlayReport({}, r.refs, 'weather@2', 'ov-2', true);
    expect(draftFingerprint(r.form, o, r.refs)).not.toBe(r.fingerprint);
  });

  it('keeps stored refs before the MCP list arrives and lists missing ones', () => {
    expect(draftToolRefs([], r.form.tools, {}, r.form.approvals ?? {}, r.refs)).toEqual(refs);
    expect(unlistedToolRefs(options, r.form.tools, r.refs)).toEqual([refs[2]]);
    expect(unlistedToolRefs(options, ['notion@1'], r.refs)).toEqual([]);
  });

  it('carries config keys the form does not edit into the next version', async () => {
    const f = fakeFetch({ 'POST /v1/sources': { status: 201, body: { source: wire } } });
    await createCreateAgentSource({
      ...opts,
      fetchImpl: f.fetchImpl,
      body: {
        name: draft.name,
        version: 'v2',
        displayName: r.name,
        icon: r.icon,
        goal: '새 목표',
        systemPrompt: '새 지시',
        temperature: 1,
        tools: [],
        visibility: 'private',
        baseConfig: r.baseConfig,
      },
    });
    expect(f.calls[0].body.config).toEqual({
      owner_principal_id: 'me',
      model: 'm-1',
      icon: 'chart',
      sub_agents: [{ name: 'helper', version: '1' }],
      display_name: '회의록 도우미',
      goal: '새 목표',
      system_prompt: '새 목표\n\n새 지시',
      temperature: 1,
      tools: [],
      visibility: 'private',
    });
  });
});

describe('overlays of a new builder', () => {
  const form = { ...empty, tools: ['slack@1'] };
  it('attaches the loaded overlay and ignores deselected tools', () => {
    const o = applyOverlayReport({}, [], 'slack@1', 'ov-s', false);
    expect(draftFingerprint(form, o, [])).not.toBe(draftFingerprint(form, {}, []));
    expect(draftToolRefs(options, form.tools, o, {}, [])).toEqual([
      { server: 'slack', version: '1', overlay_id: 'ov-s' },
    ]);
    expect(draftFingerprint({ ...empty, approvals: { 'slack@1': ['*'] } }, o, [])).toBe(emptyFp);
  });
});

describe('retireSupersededDraft', () => {
  it('retires the previous version while it is still a draft', async () => {
    const f = fakeFetch({
      'GET /v1/sources/d-1': { body: { source: wire } },
      'POST /v1/sources/d-1/retire': { body: {} },
    });
    expect(await retireSupersededDraft({ ...opts, fetchImpl: f.fetchImpl, sourceId: 'd-1' })).toBe(true);
    expect(f.calls.map((c) => c.key)).toEqual(['GET /v1/sources/d-1', 'POST /v1/sources/d-1/retire']);
  });

  it('leaves a version that was published elsewhere', async () => {
    const f = fakeFetch({ 'GET /v1/sources/d-1': { body: { source: { ...wire, ephemeral: false } } } });
    expect(await retireSupersededDraft({ ...opts, fetchImpl: f.fetchImpl, sourceId: 'd-1' })).toBe(false);
    expect(f.calls).toHaveLength(1);
  });
});
