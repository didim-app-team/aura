/** Tool approval policies (deploy/docs/hitl-approval.md §3.6). */

export type PolicyMode = 'auto' | 'required' | 'deny';
export type PolicyRisk = 'low' | 'medium' | 'high' | 'critical';

export type ToolPolicyRow = {
  id: string;
  server: string;
  version: string | null;
  tool: string;
  mode: PolicyMode;
  risk: PolicyRisk;
  timeout_s: number;
  reason?: string | null;
  scope: 'tenant' | 'platform';
  editable: boolean;
};

export type EffectivePolicy = { mode: PolicyMode; risk?: PolicyRisk; timeout_s?: number };

export type EffectivePolicies = {
  status: string;
  default?: EffectivePolicy;
  tools?: Record<string, EffectivePolicy>;
};

export type ListedTool = {
  name: string;
  description?: string | null;
  annotations?: Record<string, unknown> | null;
};

export const MODES: PolicyMode[] = ['auto', 'required', 'deny'];
export const RISKS: PolicyRisk[] = ['low', 'medium', 'high', 'critical'];

export function effectiveFor(policies: EffectivePolicies | undefined, tool: string): EffectivePolicy {
  return policies?.tools?.[tool] ?? policies?.tools?.['*'] ?? policies?.default ?? { mode: 'auto' };
}

/** The bundle author's own claims. Shown as hints only. */
export function annotationHints(tool: ListedTool): string[] {
  const a = tool.annotations || {};
  return [
    a.readOnlyHint === true ? 'read-only' : null,
    a.destructiveHint === true ? 'destructive' : null,
    a.openWorldHint === true ? 'external' : null,
  ].filter((h): h is string => h !== null);
}

/** `*` first, then every tool the server lists or a policy names (a policy may outlive its tool). */
export function policyToolNames(listed: ListedTool[], rows: ToolPolicyRow[]): string[] {
  const names = new Set([...listed.map((t) => t.name), ...rows.map((r) => r.tool)]);
  names.delete('*');
  return ['*', ...[...names].sort()];
}

/** The row an edit in this scope would overwrite. */
export function editableRow(
  rows: ToolPolicyRow[],
  tool: string,
  version: string | null,
): ToolPolicyRow | undefined {
  return rows.find((r) => r.editable && r.tool === tool && r.version === version);
}
