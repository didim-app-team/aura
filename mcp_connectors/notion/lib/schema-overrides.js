'use strict';

/**
 * Hand-written fixes on top of the generated lib/tools.js (which stays untouched so it can be
 * regenerated). The Notion OpenAPI spec describes some shapes only in prose; models then guess —
 * e.g. `filter: {"object": "page"}` instead of `{"property": "object", "value": "page"}`.
 * Here those shapes get a literal example and a property outline — guidance, never a gate:
 * the agent runtime (LangChain) validates tool input against inputSchema *before* the call and
 * only tells the model "did not match expected schema" (no detail, no tool frame), so `required`
 * · `enum` · `additionalProperties: false` turn a fixable mistake into a silent failure the model
 * retries until the recursion limit. lib/notion-api.js repairs the common wrong shapes instead.
 *
 * OVERRIDES[toolName][property] is shallow-merged into inputSchema.properties[property]
 * (nested `properties` merged per key).
 */

/**
 * Page title / rich text / block bodies — shape for the model to copy, never a gate.
 * The agent runtime (LangChain) validates tool input against inputSchema before the call and only
 * says "did not match expected schema" (no detail, no tool frame), so a strict schema turns a
 * fixable Notion 400 into a silent failure. Hence no `required` / `enum` / `additionalProperties: false`
 * below; lib/notion-api.js repairs the common wrong shapes (normalizeBody) and anything else gets
 * Notion's own detailed 400. Seen live (gemma, 2026-12-18): `[{"type":"text","content":…}]`,
 * `{"text":{"type":"text",…}}`, `{"paragraph":{"type":"paragraph",…}}`.
 */
const RICH_TEXT_ITEM = {
  type: 'object',
  description: 'One rich text run: {"text": {"content": "..."}}. "type" sits next to "text", never inside it.',
  properties: {
    type: { type: 'string', description: 'Always "text"' },
    text: {
      type: 'object',
      properties: {
        content: { type: 'string' },
        link: { type: ['object', 'null'], description: '{"url": "https://..."} or omit' },
      },
    },
    annotations: {
      type: 'object',
      description: 'Optional, e.g. {"bold": true, "code": false, "color": "default"}',
    },
  },
};

const RICH_TEXT = { type: 'array', items: RICH_TEXT_ITEM };

const TITLE_VALUE = {
  type: 'object',
  description: 'Title property value: {"title": [{"text": {"content": "페이지 제목"}}]}',
  properties: { title: RICH_TEXT },
};

function textBody(extra = {}) {
  return {
    type: 'object',
    properties: { rich_text: RICH_TEXT, color: { type: 'string' }, ...extra },
  };
}

const BLOCK_BODIES = {
  paragraph: textBody(),
  heading_1: textBody(),
  heading_2: textBody(),
  heading_3: textBody(),
  bulleted_list_item: textBody(),
  numbered_list_item: textBody(),
  quote: textBody(),
  to_do: textBody({ checked: { type: 'boolean' } }),
  code: textBody({ language: { type: 'string', description: 'e.g. "javascript", "python", "plain text"' } }),
  divider: { type: 'object', properties: {} },
};

const BLOCK = {
  type: 'object',
  description:
    'One block: {"type": "<t>", "<t>": {"rich_text": [...]}} where <t> is the block type. "type" sits next to the body, never inside it. divider: {"type": "divider", "divider": {}}.',
  properties: {
    object: { type: 'string', description: 'Always "block" (optional)' },
    type: { type: 'string', description: `One of: ${Object.keys(BLOCK_BODIES).join(', ')}` },
    ...BLOCK_BODIES,
  },
};

const ID_DESC = 'Notion ID: dashed UUID or the 32 hex characters at the end of the page URL.';

const BLOCK_CHILDREN_DESC =
  'Page body as an array of blocks, e.g. [{"type": "paragraph", "paragraph": {"rich_text": [{"text": {"content": "본문"}}]}}]. ' +
  'Block types: ' + Object.keys(BLOCK_BODIES).join(', ') + '. ' +
  'Common mistakes Notion rejects: never put "type" inside the block body ({"paragraph": {"type": ...}}) or inside "text" ({"text": {"type": ...}}); ' +
  'text always goes in {"text": {"content": "..."}}, not "content" or "plain_text" on the run itself.';

const PAGE_PROPERTIES_DESC =
  'Page properties by name. Under a page parent the only key is "title": {"title": {"title": [{"text": {"content": "페이지 제목"}}]}} ' +
  '(note: "title" twice — property name, then its value). Under a database/data source parent use the database\'s own property names ' +
  '(its title property may be "Name" or "이름": {"이름": {"title": [{"text": {"content": "..."}}]}}); other types: ' +
  '{"rich_text": [{"text": {"content": "..."}}]}, {"number": 1}, {"select": {"name": "A"}}, {"multi_select": [{"name": "A"}]}, ' +
  '{"date": {"start": "2026-12-08"}}, {"checkbox": true}, {"url": "https://..."}, {"status": {"name": "Done"}}.';

const OVERRIDES = {
  'API-post-page': {
    parent: {
      description:
        'Where to create the page: exactly one of {"page_id": "<id>"}, {"database_id": "<id>"} or {"data_source_id": "<id>"}. ' +
        'Use page_id for a normal page; database_id/data_source_id only for a database row. ' + ID_DESC,
      oneOf: undefined,
      type: ['object', 'string'],
      properties: Object.fromEntries(
        ['page_id', 'database_id', 'data_source_id'].map((k) => [k, { type: 'string', description: ID_DESC }]),
      ),
    },
    properties: { description: PAGE_PROPERTIES_DESC, properties: { title: TITLE_VALUE } },
    children: { description: BLOCK_CHILDREN_DESC, items: BLOCK },
  },
  'API-patch-page': {
    properties: {
      description: 'Property values to update, keyed by property name; unlisted properties are unchanged. ' +
        'Same value format as API-post-page, e.g. rename: {"title": {"title": [{"text": {"content": "새 제목"}}]}}.',
      properties: { title: TITLE_VALUE },
    },
  },
  'API-patch-block-children': {
    children: { description: BLOCK_CHILDREN_DESC.replace('Page body', 'Blocks to append'), items: BLOCK },
  },
  'API-post-search': {
    filter: {
      type: ['object', 'string'],
      description:
        'Limit results to only pages or only databases. Exactly {"property": "object", "value": "page"} or {"property": "object", "value": "database"}. Omit to search both.',
      properties: {
        // Wrong types reach the executor (it repairs {"property": {"object": "page"}}).
        property: { type: ['string', 'object'], description: 'Always "object"' },
        value: { type: ['string', 'object'], description: '"page" or "database"' },
      },
    },
    sort: {
      description:
        'Order of results, e.g. {"direction": "descending", "timestamp": "last_edited_time"}. Omit for most recently edited first.',
      properties: {
        direction: { type: 'string', description: '"ascending" or "descending"' },
        timestamp: { type: 'string', description: 'Always "last_edited_time"' },
      },
    },
  },
};

function mergeProp(base, patch) {
  const out = { ...base, ...patch };
  if (base && base.properties && patch.properties) {
    out.properties = { ...base.properties };
    for (const [k, v] of Object.entries(patch.properties)) {
      out.properties[k] = { ...(base.properties[k] || {}), ...v };
    }
  }
  return out;
}

/**
 * Drop `format: "uuid"` everywhere: the runtime enforces it before the call, but Notion also takes
 * the 32-hex form models copy from page URLs (and lib/notion-api.js extracts IDs from links).
 */
function stripUuidFormat(schema) {
  if (Array.isArray(schema)) return schema.map(stripUuidFormat);
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'format' && v === 'uuid') continue;
    out[k] = stripUuidFormat(v);
  }
  return out;
}

/** TOOL_TABLE → copy with OVERRIDES applied. Throws if an override names a missing tool/property. */
function applySchemaOverrides(table, overrides = OVERRIDES) {
  const byName = new Map(table.map((t) => [t.name, t]));
  for (const [name, props] of Object.entries(overrides)) {
    const t = byName.get(name);
    if (!t) throw new Error(`schema override: unknown tool ${name}`);
    for (const k of Object.keys(props)) {
      if (!t.inputSchema.properties[k]) throw new Error(`schema override: ${name} has no ${k}`);
    }
  }
  return table.map((t0) => {
    const t = { ...t0, inputSchema: stripUuidFormat(t0.inputSchema) };
    const props = overrides[t.name];
    if (!props) return t;
    const properties = { ...t.inputSchema.properties };
    for (const [k, patch] of Object.entries(props)) properties[k] = mergeProp(properties[k], patch);
    return { ...t, inputSchema: { ...t.inputSchema, properties } };
  });
}

module.exports = { OVERRIDES, applySchemaOverrides };
