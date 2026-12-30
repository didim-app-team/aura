'use strict';

/**
 * Editing a published Chat agent: saved draft, redeploy, history, restore
 * (chat-self-service.md «게시 후 수정 · 이력 · 복원»).
 */

const crypto = require('crypto');
const { withTenantTx } = require('./tenant-tx');
const { findRetireDependents } = require('./retire-dependents');
const ss = require('./self-service');

const DRAFT_TTL_DAYS = 7;
const DAY_MS = 86400000;
const SERVER_KEYS = ['replaces', 'restored_from', 'edit_of', 'edit_seq', 'edit_discarded'];
const CONTENT_KEYS = ['display_name', 'goal', 'system_prompt', 'icon', 'chat_starter'];
const FIELDS = ['display_name', 'goal', 'instructions', 'icon', 'chat_starter'];
const ACTIONS = ['save', 'discard', 'deploy', 'restore'];

const http = (status, error) => ({ status, body: { error } });
const str = (v) => (typeof v === 'string' ? v : '');
const configOf = (row) => ss.parseConfig(row.config) || {};

const INTRO_MAX = 300;
const QUESTIONS_MAX = 4;
const QUESTION_MAX = 100;
// Control characters other than tab and line breaks, and lone surrogates (jsonb refuses some).
const BAD_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

function starterText(v, max) {
  if (v == null) return '';
  if (typeof v !== 'string' || BAD_TEXT.test(v)) return null;
  const t = v.trim();
  return t.length > max ? null : t;
}

/** `config.chat_starter` → { value } ({} = none) or { error } (chat-self-service.md «시작 문구 저장»). */
function parseChatStarter(raw) {
  const bad = { error: http(400, 'chat_starter_invalid') };
  if (raw == null) return { value: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) return bad;
  const intro = starterText(raw.intro, INTRO_MAX);
  const list = raw.questions == null ? [] : raw.questions;
  if (intro === null || !Array.isArray(list) || list.length > QUESTIONS_MAX) return bad;
  const texts = list.map((q) => (typeof q === 'string' ? starterText(q, QUESTION_MAX) : null));
  if (texts.includes(null)) return bad;
  const questions = texts.filter(Boolean);
  return { value: { ...(intro ? { intro } : {}), ...(questions.length ? { questions } : {}) } };
}

const storedStarter = (config) => parseChatStarter(config.chat_starter).value || {};
const starterView = (config) => ({ intro: '', questions: [], ...storedStarter(config) });

/** What the form shows; same reading as chat-ui `formFromAgentConfig`. */
function contentOf(row) {
  const c = configOf(row);
  const goal = str(c.goal);
  const prompt = str(c.system_prompt);
  const prefix = goal ? `${goal}\n\n` : '';
  const instructions = prefix && prompt.startsWith(prefix) ? prompt.slice(prefix.length) : prompt === goal ? '' : prompt;
  return {
    display_name: str(c.display_name).trim() || row.name,
    goal,
    instructions,
    icon: ss.AGENT_ICONS.has(c.icon) ? c.icon : 'default',
    chat_starter: starterView(c),
  };
}

/** Only the allowed fields of `inherit_change` survive. */
function parseChange(raw) {
  if (!raw || typeof raw !== 'object' || !ACTIONS.includes(raw.action)) return { error: http(400, 'inherit_invalid') };
  const change = { action: raw.action };
  if (raw.action === 'restore') {
    if (!ss.SOURCE_ID_RE.test(str(raw.restore_from))) return { error: http(400, 'inherit_invalid') };
    change.restoreFrom = raw.restore_from.toLowerCase();
  }
  if (raw.action === 'save' || raw.action === 'deploy') {
    for (const k of ['display_name', 'goal', 'instructions']) {
      change[k] = str(raw[k]).trim();
      if (!change[k]) return { error: http(400, `${k}_required`) };
    }
    if (raw.icon != null) {
      if (!ss.AGENT_ICONS.has(raw.icon)) return { error: http(400, 'icon_invalid') };
      change.icon = raw.icon;
    }
    // Absent keeps the stored text; null or empty clears it.
    if (raw.chat_starter !== undefined) {
      const { value, error } = parseChatStarter(raw.chat_starter);
      if (error) return { error };
      change.chat_starter = value;
    }
  }
  return { change };
}

function editedConfig(base, config, change) {
  const now = contentOf(base);
  const next = { ...config };
  if (change.display_name !== now.display_name) next.display_name = change.display_name;
  if (change.goal !== now.goal.trim() || change.instructions !== now.instructions.trim()) {
    next.goal = change.goal;
    next.system_prompt = `${change.goal}\n\n${change.instructions}`;
  }
  if (change.icon && change.icon !== now.icon) next.icon = change.icon;
  if (change.chat_starter) {
    if (Object.keys(change.chat_starter).length) next.chat_starter = change.chat_starter;
    else delete next.chat_starter;
  }
  return next;
}

function restoredConfig(config, target) {
  const old = configOf(target);
  const next = { ...config, restored_from: String(target.id) };
  for (const k of CONTENT_KEYS) {
    if (k in old) next[k] = old[k];
    else delete next[k];
  }
  return next;
}

/** Deployed versions behind `head`, oldest first. */
async function ancestors(c, tenantId, head, rows, owner) {
  const out = [];
  for (const id of new Set(ss.replacedIds(configOf(head)))) {
    const row = rows.find((r) => String(r.id) === id);
    if (!row || row === head || !ss.wasDeployed(row)) continue;
    if ((await ss.resolveOwner(c, tenantId, id)) === owner) out.push(row);
  }
  return out;
}

function lastDraft(rows, baseId) {
  let last = null;
  for (const r of rows) {
    const c = configOf(r);
    if (c.edit_of === baseId && (!last || Number(c.edit_seq) > Number(configOf(last).edit_seq))) last = r;
  }
  return last;
}

function draftView(rows, baseId, now = Date.now()) {
  const row = lastDraft(rows, baseId);
  if (!row || configOf(row).edit_discarded) return null;
  const saved = new Date(row.created_at).getTime();
  const expires = saved + DRAFT_TTL_DAYS * DAY_MS;
  if (!(expires > now)) return null;
  return {
    id: String(row.id),
    saved_at: new Date(saved).toISOString(),
    expires_at: new Date(expires).toISOString(),
    ...contentOf(row),
    // Drafts saved before this field existed follow their base.
    ...('chat_starter' in configOf(row) ? {} : { chat_starter: starterView(configOf(rows.find((r) => String(r.id) === baseId) || {})) }),
  };
}

/**
 * `deps`: { marker(name, version) → {bundle_uri, checksum}, audit(c, entry), candidatesSql,
 *           deferRetire } — deferRetire leaves old versions to the caller.
 */
async function changeAgent(client, tenantId, actor, body, principalId, deps) {
  const bad = ss.checkInheritRequest(body, principalId);
  if (bad) return bad;
  const { change, error } = parseChange(body.inherit_change);
  if (error) return error;
  const owner = String(principalId);
  const baseId = body.inherit_from.toLowerCase();
  const reason = `agent_${change.action}`;

  return withTenantTx(client, tenantId, async (c) => {
    const audit = (action, id) =>
      deps.audit(c, { tenantId, actor, action, resource_type: 'source_meta', resource_id: id, reason });
    await ss.lockLineage(c, tenantId, String(body.name));
    const rows = await ss.lineageRows(c, tenantId, String(body.name));
    const inherited = await ss.inheritedConfig(c, tenantId, {
      fromId: baseId, principalId: owner, name: body.name, runtime: body.runtime || 'nodejs', icon: undefined, prior: rows,
    });
    if (inherited.error) return inherited.error;
    const base = rows.find((r) => String(r.id) === baseId);
    const current = { ...inherited.config };
    if ('icon' in configOf(base)) current.icon = configOf(base).icon;
    else delete current.icon;

    const drafting = change.action === 'save' || change.action === 'discard';
    let config;
    if (drafting) {
      const prev = lastDraft(rows, baseId);
      config = {
        owner_principal_id: owner, visibility: 'private', edit_of: baseId,
        edit_seq: prev ? Number(configOf(prev).edit_seq) + 1 : 1,
      };
      if (change.action === 'discard') config.edit_discarded = true;
      else {
        Object.assign(config, {
          display_name: change.display_name, goal: change.goal,
          system_prompt: `${change.goal}\n\n${change.instructions}`, icon: change.icon || contentOf(base).icon,
          chat_starter: change.chat_starter || storedStarter(current),
        });
      }
    } else if (change.action === 'restore') {
      const target = (await ancestors(c, tenantId, base, rows, owner)).find((r) => String(r.id) === change.restoreFrom);
      if (!target) return http(409, 'restore_invalid');
      config = restoredConfig(current, target);
    } else {
      config = editedConfig(base, current, change);
    }

    const id = crypto.randomUUID();
    const version = `0.0.1-${Date.now().toString(36)}-${id.slice(0, 6)}`;
    const { bundle_uri, checksum } = deps.marker(base.name, version);
    const ins = await c.query(
      `INSERT INTO source_meta
         (id, tenant_id, kind, name, version, entrypoint, function, bundle_uri, checksum, sig_uri, config, runtime, status, ephemeral, inputs, secret_refs, egress_hosts)
       VALUES ($1,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,'pending',$13,$14::jsonb,$15::jsonb,$16::jsonb)
       RETURNING id, tenant_id, kind, name, version, entrypoint, function, bundle_uri, checksum, sig_uri, config, runtime, status, ephemeral, inputs, secret_refs, egress_hosts, created_at`,
      [id, tenantId, 'agent', base.name, version, 'aura:createAgent', null, bundle_uri, checksum, null,
        JSON.stringify(config), base.runtime, drafting, null, null, null]
    );
    const source = ins.rows[0];
    await audit('source.create', id);
    if (drafting) return { status: 201, body: { source } };

    await ss.inheritVersionState(c, tenantId, baseId, id);
    await c.query(
      `UPDATE source_meta SET status = 'active'
        WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'pending'
        RETURNING id, status`,
      [tenantId, id]
    );
    await audit('source.activate', id);

    const kept = [];
    const old = (await ancestors(c, tenantId, source, rows, owner)).filter((r) => r.status === 'active');
    const agents = old.length && !deps.deferRetire ? (await c.query(deps.candidatesSql, [tenantId])).rows || [] : [];
    for (const r of old) {
      const target = { kind: 'agent', name: r.name, version: String(r.version) };
      if (deps.deferRetire || findRetireDependents({ target, agents, selfId: r.id }).length) {
        kept.push(String(r.id));
        continue;
      }
      const upd = await c.query(
        `UPDATE source_meta SET status = 'retired'
          WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'active'
          RETURNING id`,
        [tenantId, String(r.id)]
      );
      if ((upd.rows || []).length) await audit('source.retire', String(r.id));
    }
    return { status: 201, body: { source: { ...source, status: 'active' }, kept } };
  });
}

/** Before activating a replacement made the step-by-step way. */
async function checkReplacementActivation(c, tenantId, row) {
  if (ss.isEditDraft(row)) return http(409, 'edit_draft');
  const replaced = ss.replacedIds(configOf(row));
  if (row.kind !== 'agent' || row.entrypoint !== 'aura:createAgent' || !replaced.length) return null;
  await ss.lockLineage(c, tenantId, row.name);
  const rows = await ss.lineageRows(c, tenantId, row.name);
  return ss.isSuperseded(rows, replaced[replaced.length - 1]) ? http(409, 'inherit_superseded') : null;
}

async function deployTimes(c, tenantId, ids) {
  const res = await c.query(
    `SELECT resource_id, action, at FROM control_audit
      WHERE tenant_id = $1::uuid AND resource_type = 'source_meta' AND resource_id = ANY($2::text[])
        AND action IN ('source.publish', 'source.activate')`,
    [tenantId, ids]
  );
  const times = {};
  for (const r of res.rows || []) {
    if (r.action === 'source.publish' || !times[r.resource_id]) times[r.resource_id] = r.at;
  }
  return times;
}

/** `versions` of GET /v1/sources/:id?include=versions. */
async function agentVersions(client, tenantId, principalId, sourceId) {
  const no = (reason) => ({ editable: false, reason });
  return withTenantTx(client, tenantId, async (c) => {
    const found = await c.query(
      `SELECT id::text AS id, kind, name FROM source_meta WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      [tenantId, sourceId]
    );
    const hit = found.rows && found.rows[0];
    if (!hit || hit.kind !== 'agent') return no('unsupported_kind');
    const id = String(hit.id);
    const owner = await ss.resolveOwner(c, tenantId, id);
    if (!owner) return no('no_owner');
    if (!principalId || owner !== String(principalId)) return no('not_owner');
    const rows = await ss.lineageRows(c, tenantId, hit.name);
    const head = rows.find((r) => String(r.id) === id);
    if (ss.wasDeployed(head) && ss.isSuperseded(rows, id)) return no('superseded');
    if (head.entrypoint !== 'aura:createAgent' || head.runtime === 'custom') return no('unsupported_kind');
    if (head.status !== 'active' || head.ephemeral === true) return no('not_published');
    const { reason, visibility } = await ss.replaceability(c, tenantId, head);
    if (reason) return no(reason);

    const chain = [...(await ancestors(c, tenantId, head, rows, owner)), head];
    const ids = chain.map((r) => String(r.id));
    const times = await deployTimes(c, tenantId, ids);
    let prev = null;
    const history = chain.map((r, i) => {
      const content = contentOf(r);
      const from = configOf(r).restored_from;
      const entry = {
        id: ids[i],
        version: r.version,
        revision: i + 1,
        deployed_at: new Date(times[ids[i]] || r.created_at).toISOString(),
        current: r === head,
        changed: prev ? FIELDS.filter((k) => JSON.stringify(prev[k]) !== JSON.stringify(content[k])) : [],
        restored_from: ids.includes(from) ? from : null,
        ...content,
      };
      prev = content;
      return entry;
    });
    return {
      editable: true,
      shared: visibility !== 'private',
      draft_ttl_days: DRAFT_TTL_DAYS,
      draft: draftView(rows, id),
      history: history.reverse(),
    };
  });
}

module.exports = { SERVER_KEYS, changeAgent, checkReplacementActivation, agentVersions, draftView, contentOf, parseChatStarter };
