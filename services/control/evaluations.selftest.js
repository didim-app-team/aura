'use strict';

const assert = require('assert');
const { createAdminHandlers } = require('./admin-http');

const TENANT = '11111111-1111-4111-8111-111111111111';

function handlers(extra = {}) {
  const jobs = [];
  const experiments = [];
  const phoenix = {
    async listDatasets() {
      return [{ id: 'ds1', name: 'qa', example_count: 2 }];
    },
    async listExperiments(datasetId) {
      return experiments.filter((e) => e.dataset_id === datasetId);
    },
    async createExperiment(datasetId, body) {
      const row = { id: 'exp1', dataset_id: datasetId, ...body, example_count: 2, successful_run_count: 0, failed_run_count: 0, missing_run_count: 2 };
      experiments.push(row);
      return row;
    },
    async getExperiment(id) {
      return experiments.find((e) => e.id === id) || null;
    },
  };
  const h = createAdminHandlers({
    client: { query: async () => ({ rows: [] }) },
    authenticate: () => ({ ok: true, actor: 'ops', role: 'ops' }),
    phoenix,
    createEvalJob: async (job) => {
      jobs.push(job);
      return { name: job.metadata.name };
    },
    listEvalJobs: async () => jobs.map((j) => ({
      name: j.metadata.name,
      experiment_id: j.metadata.labels['aura.experiment'],
      tenant_id: j.metadata.labels['aura.tenant'],
      status: 'running',
    })),
    mintEvalToken: () => 'eval-token',
    hmacSecret: 'secret',
    ...extra,
  });
  return { h, jobs, experiments };
}

(async () => {
  const { h, jobs } = handlers();
  const headers = { 'x-aura-tenant-id': TENANT };
  let r = await h.dispatch({ method: 'GET', path: '/v1/evaluations/datasets', authorization: 'Bearer ops', headers });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.datasets[0].id, 'ds1');

  r = await h.dispatch({ method: 'GET', path: '/v1/evaluations/metrics', authorization: 'Bearer ops', headers });
  const metricNames = r.body.metrics.map((m) => m.name);
  assert.ok(metricNames.includes('AnswerRelevancyMetric'));
  assert.ok(metricNames.includes('GEval'));
  assert.ok(metricNames.includes('ExactMatchMetric'));
  assert.ok(metricNames.includes('KnowledgeRetentionMetric'));
  assert.ok(metricNames.includes('MCPUseMetric'));
  assert.ok(r.body.metrics.every((m) => typeof m.description === 'string' && m.description.trim().length > 0));
  assert.match(
    r.body.metrics.find((m) => m.name === 'AnswerRelevancyMetric').description,
    /relevant/i
  );

  r = await h.dispatch({
    method: 'POST',
    path: '/v1/evaluations',
    authorization: 'Bearer ops',
    headers,
    body: { dataset_id: 'ds1', agent: 'demo', version: '1', name: 'nightly', metrics: ['AnswerRelevancyMetric'] },
  });
  assert.strictEqual(r.status, 202);
  assert.strictEqual(r.body.experiment_id, 'exp1');
  assert.strictEqual(jobs.length, 1);
  const env = Object.fromEntries(jobs[0].spec.template.spec.containers[0].env.map((e) => [e.name, e.value]));
  const spec = JSON.parse(env.AURA_EVAL_SPEC);
  assert.strictEqual(spec.experiment_id, 'exp1');
  assert.strictEqual(spec.tenant_id, TENANT);
  assert.strictEqual(env.AURA_EVAL_TOKEN, 'eval-token');
  assert.strictEqual(jobs[0].metadata.namespace, 'aura');
  assert.strictEqual(jobs[0].spec.template.spec.serviceAccountName, 'aura-eval-job');
  const projected = jobs[0].spec.template.spec.volumes[0].projected.sources[0].serviceAccountToken;
  assert.strictEqual(projected.audience, 'aura-gateway');

  r = await h.dispatch({ method: 'GET', path: '/v1/evaluations', authorization: 'Bearer ops', headers });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.experiments[0].id, 'exp1');
  assert.strictEqual(r.body.experiments[0].missing_run_count, 2);
  assert.strictEqual(r.body.experiments[0].job_status, 'running');

  r = await h.dispatch({
    method: 'POST',
    path: '/v1/evaluations',
    authorization: 'Bearer ops',
    headers,
    body: { dataset_id: 'ds1', agent: 'demo', version: '1', metrics: [] },
  });
  assert.strictEqual(r.status, 400);

  console.log('evaluations.selftest: PASS');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
