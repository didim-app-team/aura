'use strict';

/**
 * Hand-written fixes on top of the generated lib/tools.js (which stays untouched so it can be
 * regenerated). The Notion OpenAPI spec describes some constraints only in prose; models then
 * guess the shape — e.g. `filter: {"object": "page"}` instead of `{"property": "object",
 * "value": "page"}` → Notion 400 validation_error. Here those constraints become schema
 * (`required` · `enum` · `additionalProperties: false`) plus a literal example.
 *
 * OVERRIDES[toolName][property] is shallow-merged into inputSchema.properties[property]
 * (nested `properties` merged per key).
 */
const OVERRIDES = {
  'API-post-search': {
    filter: {
      description:
        'Limit results to only pages or only databases. Exactly {"property": "object", "value": "page"} or {"property": "object", "value": "database"}. Omit to search both.',
      required: ['property', 'value'],
      additionalProperties: false,
      properties: {
        property: { enum: ['object'] },
        value: { enum: ['page', 'database'] },
      },
    },
    sort: {
      description:
        'Order of results, e.g. {"direction": "descending", "timestamp": "last_edited_time"}. Omit for most recently edited first.',
      required: ['direction', 'timestamp'],
      additionalProperties: false,
      properties: {
        direction: { enum: ['ascending', 'descending'] },
        timestamp: { enum: ['last_edited_time'] },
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
  return table.map((t) => {
    const props = overrides[t.name];
    if (!props) return t;
    const properties = { ...t.inputSchema.properties };
    for (const [k, patch] of Object.entries(props)) properties[k] = mergeProp(properties[k], patch);
    return { ...t, inputSchema: { ...t.inputSchema, properties } };
  });
}

module.exports = { OVERRIDES, applySchemaOverrides };
