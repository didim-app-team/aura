/**
 * Aura MCP bundle — Notion (nodejs). Entrypoint: main:factory
 *
 * Ported from the agent-builder notion server (OpenAPI→MCP proxy): same public tool names
 * (`API-<operationId>`) and input schemas, but the tool table is pre-generated (lib/tools.js)
 * instead of parsing the OpenAPI spec at runtime, the token comes from an Aura bundle input
 * (per-user secret) instead of the agent-builder PG, and Notion is called with fetch (no deps).
 */
'use strict';

const { TOOL_TABLE: GENERATED_TOOLS } = require('./lib/tools');
const { applySchemaOverrides } = require('./lib/schema-overrides');
const { createExecutor } = require('./lib/notion-api');

const DEFAULT_NOTION_VERSION = '2022-06-28';

const TOOL_TABLE = applySchemaOverrides(GENERATED_TOOLS);
const TOOLS = TOOL_TABLE.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
const BY_NAME = new Map(TOOL_TABLE.map((t) => [t.name, t]));

function str(v) {
  return v == null ? '' : String(v).trim();
}

/**
 * @param {object} cfg — notion_version (+ tests only: fetchImpl)
 * @param {object|null} secrets — { notion_api_key } selected by mcp-invoke
 */
function factory(cfg, secrets) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const s = secrets && typeof secrets === 'object' && !Array.isArray(secrets) ? secrets : {};
  const token = str(s.notion_api_key);
  const execute = token
    ? createExecutor({
        token,
        notionVersion: str(c.notion_version) || DEFAULT_NOTION_VERSION,
        fetchImpl: c.fetchImpl || globalThis.fetch,
      })
    : null;

  return {
    async listTools() {
      return { ok: true, tools: TOOLS };
    },
    async runTool(ctx) {
      const tool = ctx && ctx.tool;
      // mcp-invoke passes ctx.arguments; ctx.input kept for scaffold-style callers.
      const args = (ctx && (ctx.arguments || ctx.input)) || {};
      const op = typeof tool === 'string' ? BY_NAME.get(tool) : undefined;
      if (!op) return { ok: false, error: 'unknown_tool', tool: tool || null };
      if (!execute) return { ok: false, error: 'secrets_unresolved', missing: ['notion_api_key'] };
      return execute(op, args);
    },
  };
}

module.exports = { factory, TOOLS };
