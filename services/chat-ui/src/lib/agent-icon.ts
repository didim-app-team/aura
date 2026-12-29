/** Display-only agent icons (`config.icon` = file stem) — deploy/docs/chat-ui.md. */
export const AGENT_ICONS = [
  { id: 'default', label: '기본' },
  { id: 'calendar', label: '일정' },
  { id: 'chart', label: '차트' },
  { id: 'docu', label: '문서' },
  { id: 'edit', label: '편집' },
  { id: 'email', label: '메일' },
  { id: 'file', label: '파일' },
  { id: 'folder', label: '폴더' },
  { id: 'hr', label: '인사' },
  { id: 'news', label: '뉴스' },
  { id: 'presentaion', label: '발표' },
  { id: 'report', label: '보고서' },
  { id: 'search', label: '검색' },
] as const;

export type AgentIcon = (typeof AGENT_ICONS)[number]['id'];

const urls = import.meta.glob<string>('../assets/icons/agent/card/*.svg', {
  eager: true,
  import: 'default',
});

export function isAgentIcon(v: unknown): v is AgentIcon {
  return AGENT_ICONS.some((i) => i.id === v);
}

export function normalizeAgentIcon(v: unknown): AgentIcon {
  return isAgentIcon(v) ? v : 'default';
}

export function agentIconUrl(v: unknown): string {
  return urls[`../assets/icons/agent/card/${normalizeAgentIcon(v)}.svg`];
}

/** List rows carry `icon` top-level; a single source carries it in `config`. */
export function agentIcon(src: { icon?: string; config?: Record<string, unknown> }): AgentIcon {
  return normalizeAgentIcon(src.config?.icon ?? src.icon);
}
