'use strict';

/**
 * MCP 도구 정의 — 원본 DidimRAG MCP 래퍼(jar)와 같은 이름 · 필수 인자(`keywords`).
 * 원본은 저장소 목록을 연결 헤더(`vectorStoreList`)로 에이전트마다 받았다. Aura는 에이전트에 값을 두지 않으므로
 * 관리자 허용 목록(`allowed_stores`)을 enum으로 노출하고 모델이 `stores`로 고른다(생략=허용 목록 전체).
 */

const TOOL_NAME = 'search_additional_document';

/** @param {{ name: string, label: string }[]} stores */
function buildTools(stores) {
  const properties = {
    keywords: { type: 'string', description: 'Important keywords for RAG search' },
  };
  if (stores.length) {
    const lines = stores.map((s) => (s.label ? `${s.name}: ${s.label}` : s.name));
    properties.stores = {
      type: 'array',
      items: { type: 'string', enum: stores.map((s) => s.name) },
      description: `Vector stores to search. Omit to search all of them.\n${lines.join('\n')}`,
    };
  }
  return [
    {
      name: TOOL_NAME,
      description: 'RAG tool that retrieves additional information(document) to answer user queries',
      inputSchema: { type: 'object', properties, required: ['keywords'] },
    },
  ];
}

module.exports = { TOOL_NAME, buildTools };
