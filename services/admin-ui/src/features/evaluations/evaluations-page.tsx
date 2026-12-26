import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAdminApi } from '@/hooks/use-admin-api';
import { formatApiError } from '@/lib/errors';
import {
  activeAgents,
  experimentProgress,
  startPayload,
  type ExperimentRow,
  type SourceRow,
} from '@/lib/evaluations';
import { useSession } from '@/stores/session';
import { useToast } from '@/stores/toast';

type DatasetRow = { id: string; name?: string; example_count?: number };
type MetricRow = { name: string; description: string };

const selectClass = 'h-9 rounded-md border border-neutral-300 bg-white px-2 text-sm';

export function EvaluationsPage() {
  const api = useAdminApi();
  const tenantId = useSession((s) => s.tenantId);
  const pushToast = useToast((s) => s.push);
  const qc = useQueryClient();
  const [datasetId, setDatasetId] = useState('');
  const [sourceId, setSourceId] = useState('');
  const [name, setName] = useState('');
  const [metrics, setMetrics] = useState<string[]>(['AnswerRelevancyMetric']);
  const [customName, setCustomName] = useState('');
  const [customCriteria, setCustomCriteria] = useState('');
  const [extraMetrics, setExtraMetrics] = useState('');

  const datasets = useQuery({
    queryKey: ['eval-datasets', tenantId],
    enabled: !!tenantId,
    queryFn: async () => {
      const r = await api.get<{ datasets: DatasetRow[] }>('/v1/evaluations/datasets');
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.datasets || [];
    },
  });
  const catalog = useQuery({
    queryKey: ['eval-metrics', tenantId],
    enabled: !!tenantId,
    queryFn: async () => {
      const r = await api.get<{ metrics: MetricRow[] }>('/v1/evaluations/metrics');
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.metrics || [];
    },
  });
  const sources = useQuery({
    queryKey: ['sources', tenantId],
    enabled: !!tenantId,
    queryFn: async () => {
      const r = await api.get<{ sources: SourceRow[] }>('/v1/sources');
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.sources || [];
    },
  });
  const experiments = useQuery({
    queryKey: ['eval-experiments', tenantId],
    enabled: !!tenantId,
    refetchInterval: 4000,
    queryFn: async () => {
      const r = await api.get<{ experiments: ExperimentRow[] }>('/v1/evaluations');
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.experiments || [];
    },
  });

  const agents = useMemo(() => activeAgents(sources.data || []), [sources.data]);
  const agent = agents.find((s) => s.id === sourceId);

  const start = useMutation({
    mutationFn: async () => {
      if (!agent) throw new Error('Select an agent');
      const body = startPayload({
        datasetId,
        agent: agent.name,
        version: agent.version,
        name: name.trim() || `${agent.name}-${agent.version}`,
        metrics,
        customName,
        customCriteria,
        extraMetrics,
      });
      if (!body.dataset_id || body.metrics.length === 0) throw new Error('Dataset and metrics are required');
      const r = await api.post('/v1/evaluations', body);
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body;
    },
    onSuccess: () => {
      pushToast('Evaluation started', 'success');
      void qc.invalidateQueries({ queryKey: ['eval-experiments', tenantId] });
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  if (!tenantId) {
    return <p className="text-sm text-neutral-600">Select a tenant first.</p>;
  }

  function toggleMetric(metric: string) {
    setMetrics((cur) => (cur.includes(metric) ? cur.filter((m) => m !== metric) : [...cur, metric]));
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Experiments</CardTitle>
        </CardHeader>
        <CardContent>
          {experiments.isError && (
            <p className="text-sm text-red-600">{formatApiError(experiments.error)}</p>
          )}
          <div className="overflow-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b">
                  <th className="py-2">name</th>
                  <th>dataset</th>
                  <th>agent</th>
                  <th>progress</th>
                  <th>job</th>
                </tr>
              </thead>
              <tbody>
                {(experiments.data || []).map((exp) => (
                  <tr key={exp.id} className="border-b border-neutral-100">
                    <td className="py-2">{exp.name || exp.id}</td>
                    <td>{exp.dataset_name || '—'}</td>
                    <td>
                      {exp.metadata?.agent || '—'}
                      {exp.metadata?.version ? ` @ ${exp.metadata.version}` : ''}
                    </td>
                    <td>{experimentProgress(exp)}</td>
                    <td>{exp.job_status || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Start evaluation</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-neutral-600">
            Run the selected agent against a Phoenix dataset. Scores stay on the experiment. Datasets
            are shared across tenants; the agent runs in the current tenant.
          </p>
          {(datasets.isError || catalog.isError || sources.isError) && (
            <p className="text-sm text-red-600">
              {formatApiError(datasets.error || catalog.error || sources.error)}
            </p>
          )}
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label htmlFor="eval-dataset">Dataset</Label>
              <select
                id="eval-dataset"
                className={selectClass}
                value={datasetId}
                onChange={(e) => setDatasetId(e.target.value)}
              >
                <option value="">(select dataset)</option>
                {(datasets.data || []).map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name || d.id} ({d.example_count ?? 0})
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="eval-agent">Agent</Label>
              <select
                id="eval-agent"
                className={selectClass}
                value={sourceId}
                onChange={(e) => setSourceId(e.target.value)}
              >
                <option value="">(select agent)</option>
                {agents.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} @ {s.version}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="eval-name">Name</Label>
              <Input id="eval-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="nightly" />
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-1 lg:grid-cols-2">
            {(catalog.data || []).map((metric) => (
              <label key={metric.name} className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={metrics.includes(metric.name)}
                  onChange={() => toggleMetric(metric.name)}
                />
                <span>
                  <span className="block">{metric.name}</span>
                  <span className="block text-xs text-neutral-500">{metric.description}</span>
                </span>
              </label>
            ))}
          </div>
          <div className="space-y-1">
            <Label htmlFor="eval-extra-metrics">Additional metric names</Label>
            <Input
              id="eval-extra-metrics"
              value={extraMetrics}
              onChange={(e) => setExtraMetrics(e.target.value)}
              placeholder="CustomMetric, OtherMetric"
            />
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label htmlFor="eval-custom-name">Custom GEval name</Label>
              <Input
                id="eval-custom-name"
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
              />
            </div>
            <div className="min-w-64 flex-1 space-y-1">
              <Label htmlFor="eval-custom-criteria">Custom GEval criteria</Label>
              <Input
                id="eval-custom-criteria"
                value={customCriteria}
                onChange={(e) => setCustomCriteria(e.target.value)}
              />
            </div>
            <Button type="button" onClick={() => start.mutate()} disabled={start.isPending}>
              Start
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
