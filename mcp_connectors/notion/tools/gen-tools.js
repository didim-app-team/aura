#!/usr/bin/env node
/**
 * 개발용 1회성 생성기 — agent-builder notion 서버의 notion-openapi.json → lib/tools.js.
 * zip에 넣지 않는다(런타임은 생성된 lib/tools.js만 읽는다).
 *
 *   node tools/gen-tools.js <path/to/notion-openapi.json> > lib/tools.js
 *
 * 원본 parser.ts(OpenAPIToMCPConverter.convertOperationToMCPMethod)와 같은 규칙:
 * - 공개 이름 = `API-${operationId}` (64자 절단)
 * - description = "Notion | " + (summary || description)
 * - inputSchema.properties = path/query 파라미터(파라미터 description 우선) + JSON body 최상위 속성
 * - 스키마 키워드: type · format · description · enum · default · properties · required ·
 *   additionalProperties · items · oneOf/anyOf/allOf (원본이 버리는 maxItems·example 등은 버림)
 * 차이(압축): `additionalProperties: true`(기본값)는 생략, `$defs`(빈 값)·dangling `$ref` 없음(인라인 해석),
 * 원본 tools/list가 비워 보내던 `required`를 되살리고, `archived`·`in_trash`의 `default`는 뺀다.
 */
'use strict';

const fs = require('fs');

const METHODS = ['get', 'post', 'put', 'delete', 'patch'];
const DESTRUCTIVE_FLAGS = ['archived', 'in_trash'];

function main() {
  const specPath = process.argv[2];
  if (!specPath) {
    console.error('usage: node tools/gen-tools.js <notion-openapi.json>');
    process.exit(2);
  }
  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));

  function resolveRef(ref, seen) {
    if (!ref.startsWith('#/') || seen.has(ref)) return null;
    let cur = spec;
    for (const part of ref.slice(2).split('/')) {
      cur = cur && cur[part];
      if (!cur) return null;
    }
    seen.add(ref);
    return cur;
  }

  function convert(schema, seen) {
    if (!schema || typeof schema !== 'object') return {};
    if (schema.$ref) {
      const r = resolveRef(schema.$ref, new Set(seen));
      if (!r) throw new Error(`unresolved $ref ${schema.$ref}`);
      return convert(r, new Set([...seen, schema.$ref]));
    }
    const out = {};
    if (schema.type) out.type = schema.type;
    if (schema.format === 'binary') throw new Error('binary (file upload) schema not supported');
    if (schema.format) out.format = schema.format;
    if (schema.description) out.description = schema.description;
    if (schema.enum) out.enum = schema.enum;
    if (schema.default !== undefined) out.default = schema.default;
    if (schema.type === 'object') {
      if (schema.properties) {
        out.properties = {};
        for (const [k, v] of Object.entries(schema.properties)) out.properties[k] = convert(v, seen);
      }
      if (schema.required) out.required = schema.required;
      if (schema.additionalProperties === false) out.additionalProperties = false;
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        out.additionalProperties = convert(schema.additionalProperties, seen);
      }
    }
    if (schema.type === 'array' && schema.items) out.items = convert(schema.items, seen);
    for (const k of ['oneOf', 'anyOf', 'allOf']) {
      if (schema[k]) out[k] = schema[k].map((s) => convert(s, seen));
    }
    return out;
  }

  const tools = [];
  for (const [path, item] of Object.entries(spec.paths || {})) {
    for (const [method, op] of Object.entries(item || {})) {
      if (!METHODS.includes(method) || !op.operationId) continue;
      const inputSchema = { type: 'object', properties: {}, required: [] };
      const pathParams = [];
      const queryParams = [];
      for (let p of op.parameters || []) {
        if (p.$ref) p = resolveRef(p.$ref, new Set());
        if (!p || !p.schema) continue;
        const ps = convert(p.schema, new Set());
        if (p.description) ps.description = p.description;
        inputSchema.properties[p.name] = ps;
        if (p.required) inputSchema.required.push(p.name);
        if (p.in === 'path') pathParams.push(p.name);
        else if (p.in === 'query') queryParams.push(p.name);
      }
      const bodyParams = [];
      let body = op.requestBody;
      if (body && body.$ref) body = resolveRef(body.$ref, new Set());
      if (body && body.content) {
        if (body.content['multipart/form-data']) throw new Error(`${op.operationId}: multipart not supported`);
        const js = body.content['application/json'] && body.content['application/json'].schema;
        if (js) {
          const bs = convert(js, new Set());
          if (bs.type !== 'object' || !bs.properties) throw new Error(`${op.operationId}: non-object body`);
          for (const [k, v] of Object.entries(bs.properties)) {
            inputSchema.properties[k] = v;
            bodyParams.push(k);
          }
          if (bs.required) inputSchema.required.push(...bs.required);
        }
      }
      // 원본 스펙의 `archived: { default: true }`(update-a-block)는 모델이 기본값을 그대로 채워
      // 블록을 지우게 만든다 — 삭제 플래그에는 default를 노출하지 않는다.
      for (const k of DESTRUCTIVE_FLAGS) {
        if (inputSchema.properties[k]) delete inputSchema.properties[k].default;
      }
      if (!inputSchema.required.length) delete inputSchema.required;
      tools.push({
        name: `API-${op.operationId}`.slice(0, 64),
        description: `Notion | ${op.summary || op.description || ''}`,
        method: method.toUpperCase(),
        path,
        pathParams,
        queryParams,
        bodyParams,
        inputSchema,
      });
    }
  }

  const src = [
    "'use strict';",
    '',
    '/**',
    ' * GENERATED by tools/gen-tools.js from agent-builder notion scripts/notion-openapi.json — 손으로 고치지 말 것.',
    ` * ${tools.length} operations · 공개 이름 = \`API-<operationId>\` (원본과 동일).`,
    ' */',
    '',
    `const TOOL_TABLE = ${JSON.stringify(tools, null, 2)};`,
    '',
    'module.exports = { TOOL_TABLE };',
    '',
  ].join('\n');
  process.stdout.write(src);
}

main();
