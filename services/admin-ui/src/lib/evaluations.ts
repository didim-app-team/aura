/** Admin Evaluations helpers (agent-observability-phoenix.md §7). */

export type SourceRow = { id: string; kind: string; name: string; version: string; status: string };

export type ExperimentRow = {
  id?: string;
  name?: string;
  dataset_name?: string;
  example_count?: number;
  successful_run_count?: number;
  failed_run_count?: number;
  missing_run_count?: number;
  job_status?: string | null;
  metadata?: { agent?: string; version?: string };
};

export function activeAgents(sources: SourceRow[]): SourceRow[] {
  return sources.filter((s) => s.kind === 'agent' && s.status === 'active');
}

export function experimentProgress(exp: ExperimentRow): string {
  const total = Number(exp.example_count || 0);
  const done = Number(exp.successful_run_count || 0) + Number(exp.failed_run_count || 0);
  return `${done}/${total}`;
}

export function startPayload(input: {
  datasetId: string;
  agent: string;
  version: string;
  name: string;
  metrics: string[];
  customName?: string;
  customCriteria?: string;
  extraMetrics?: string;
}): {
  dataset_id: string;
  agent: string;
  version: string;
  name: string;
  metrics: Array<string | { type: string; name: string; criteria: string }>;
} {
  const metrics: Array<string | { type: string; name: string; criteria: string }> = [...input.metrics];
  for (const name of (input.extraMetrics || '').split(',')) {
    const metric = name.trim();
    if (metric && !metrics.includes(metric)) metrics.push(metric);
  }
  const customName = (input.customName || '').trim();
  const customCriteria = (input.customCriteria || '').trim();
  if (customName && customCriteria) {
    metrics.push({ type: 'GEval', name: customName, criteria: customCriteria });
  }
  return {
    dataset_id: input.datasetId,
    agent: input.agent,
    version: input.version,
    name: input.name,
    metrics,
  };
}
