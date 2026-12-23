/** Tool approvals (deploy/docs/hitl-approval.md): the card in the thread and the builder's toggles. */

export type ToolRisk = 'low' | 'medium' | 'high' | 'critical';
export type ToolMode = 'auto' | 'required' | 'deny';

/** What the platform asks a person to decide, from `CUSTOM hitl.request` with reason=tool_call. */
export type ToolApproval = {
  server: string;
  version: string;
  tool: string;
  risk: ToolRisk;
  agent: string;
  args: Record<string, unknown>;
  editable: boolean;
  /** epoch ms */
  expiresAt: number | null;
};

export type HitlStatus = 'pending' | 'approved' | 'edited' | 'rejected' | 'expired';

export const RISK_LABEL: Record<ToolRisk, string> = {
  low: '낮음',
  medium: '보통',
  high: '높음',
  critical: '매우 높음',
};

export const DECISION_LABEL: Record<Exclude<HitlStatus, 'pending'>, string> = {
  approved: '승인함',
  edited: '수정 후 승인함',
  rejected: '거부함',
  expired: '시간 초과로 실행 안 함',
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  v != null && typeof v === 'object' && !Array.isArray(v);

export function hitlStatus(v: unknown): HitlStatus {
  return v === 'approved' || v === 'edited' || v === 'rejected' || v === 'expired' ? v : 'pending';
}

/** null = the bundle's own `hitl.request`, which has no such shape. */
export function readToolApproval(value: Record<string, unknown>): ToolApproval | null {
  const m = value.metadata;
  if (value.reason !== 'tool_call' || !isObject(m)) return null;
  const expiresAt = Date.parse(String(value.expiresAt ?? ''));
  return {
    server: String(m.server ?? ''),
    version: String(m.version ?? ''),
    tool: String(m.tool ?? ''),
    // An unknown grade must not look harmless.
    risk: Object.hasOwn(RISK_LABEL, String(m.risk)) ? (m.risk as ToolRisk) : 'high',
    agent: String(m.agent ?? ''),
    args: isObject(m.args) ? m.args : {},
    editable: m.editable === true,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
  };
}

/** Edited arguments, or null when the text is not a JSON object. */
export function parseArgs(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

/** Message for a decision the Gateway refused; null = not about the decision (session, network). */
export function decisionError(err: unknown): string | null {
  const status = /control_failed:(\d+)/.exec(String(err instanceof Error ? err.message : err))?.[1];
  switch (status) {
    case '409':
      return '이미 처리되었거나 시간이 지난 요청입니다.';
    case '403':
      return '이 요청을 결정할 권한이 없습니다.';
    case '400':
      return '입력값을 확인해 주세요.';
    case '503':
      return '지금은 승인할 수 없습니다. 관리자에게 문의하세요.';
    default:
      return null;
  }
}

export type ToolWithMode = { name: string; description?: string; mode: ToolMode };

export type McpToolModes = {
  /** null = the MCP did not answer: only "every tool" can be chosen. */
  tools: ToolWithMode[] | null;
  /** Policy for tools without their own row. null = policies unknown. */
  fallback: ToolMode | null;
};

type Opts = {
  tenantId: string;
  principalId?: string;
  adminBearer?: string;
  sourcesBase?: string;
  fetchImpl?: typeof fetch;
};

function modeOf(v: unknown): ToolMode {
  const mode = isObject(v) ? v.mode : v;
  return mode === 'auto' || mode === 'required' ? mode : 'deny';
}

export async function loadMcpToolModes(opts: Opts, server: string, version: string): Promise<McpToolModes> {
  const base = (opts.sourcesBase ?? '/v1').replace(/\/$/, '');
  const qs = new URLSearchParams({ server, version });
  const get = async (path: string): Promise<Record<string, unknown> | null> => {
    try {
      const res = await (opts.fetchImpl ?? fetch)(`${base}/${path}?${qs}`, {
        headers: {
          'x-aura-tenant-id': opts.tenantId,
          ...(opts.principalId ? { 'x-aura-principal-id': opts.principalId } : {}),
          ...(opts.adminBearer ? { authorization: `Bearer ${opts.adminBearer}` } : {}),
        },
      });
      return res.ok ? ((await res.json()) as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const [listed, policies] = await Promise.all([get('mcp-tools'), get('tool-policies/effective')]);
  const effective = isObject(policies?.effective) ? policies.effective : null;
  const rows = effective && isObject(effective.tools) ? effective.tools : null;
  const fallback = rows ? modeOf(rows['*'] ?? effective?.default ?? 'auto') : null;
  const tools = Array.isArray(listed?.tools)
    ? listed.tools.filter(isObject).map((t) => {
        const name = String(t.name);
        return {
          name,
          ...(typeof t.description === 'string' && t.description ? { description: t.description } : {}),
          mode: rows && Object.hasOwn(rows, name) ? modeOf(rows[name]) : (fallback ?? 'auto'),
        };
      })
    : null;
  return { tools, fallback };
}
