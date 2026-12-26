'use strict';

/**
 * Admin Evaluations (agent-observability-phoenix.md §7).
 * Datasets are Phoenix-global. Experiments are filtered by metadata.tenant_id.
 */

const crypto = require('crypto');

const EVAL_PRINCIPAL = 'aura-eval';
const METRICS = [
  'ExactMatchMetric',
  'PatternMatchMetric',
  'GEval',
  'JevEval',
  'ArenaGEval',
  'AgentJudge',
  'ConversationalGEval',
  'ConversationalJevEval',
  'DAGMetric',
  'ConversationalDAGMetric',
  'AnswerRelevancyMetric',
  'FaithfulnessMetric',
  'ContextualRecallMetric',
  'ContextualRelevancyMetric',
  'ContextualPrecisionMetric',
  'MCPTaskCompletionMetric',
  'MultiTurnMCPUseMetric',
  'MCPUseMetric',
  'HallucinationMetric',
  'BiasMetric',
  'ToxicityMetric',
  'SummarizationMetric',
  'PIILeakageMetric',
  'NonAdviceMetric',
  'MisuseMetric',
  'RoleViolationMetric',
  'ToolPermissionMetric',
  'RoleAdherenceMetric',
  'ToolCorrectnessMetric',
  'JsonCorrectnessMetric',
  'PromptAlignmentMetric',
  'TaskCompletionMetric',
  'ArgumentCorrectnessMetric',
  'KnowledgeRetentionMetric',
  'TopicAdherenceMetric',
  'StepEfficiencyMetric',
  'PlanAdherenceMetric',
  'PlanQualityMetric',
  'ToolUseMetric',
  'ConversationToolCorrectnessMetric',
  'GoalAccuracyMetric',
  'AgentLoopDetectionMetric',
  'TurnRelevancyMetric',
  'ConversationCompletenessMetric',
  'TurnFaithfulnessMetric',
  'TurnContextualPrecisionMetric',
  'TurnContextualRecallMetric',
  'TurnContextualRelevancyMetric',
  'TranscriptionAccuracyMetric',
  'AudioGlitchMetric',
  'TextToImageMetric',
  'ImageEditingMetric',
  'ImageCoherenceMetric',
  'ImageHelpfulnessMetric',
  'ImageReferenceMetric',
  'VoiceNaturalnessMetric',
  'TurnTakingNaturalnessMetric',
  'SpeechIntelligibilityMetric',
  'VoiceConsistencyMetric',
  'AgentResponsivenessMetric',
  'AudioIntegrityMetric',
  'VoiceReliabilityMetric',
  'AudioDropoutMetric',
  'AudioClippingMetric',
  'AudioLoopMetric',
  'AbruptCutoffMetric',
  'HeldToneMetric',
  'DeadStreamMetric',
  'EchoMetric',
  'BackgroundNoiseMetric',
  'LoudnessMetric',
  'VolumeVarianceMetric',
  'PitchVariationMetric',
  'AbruptPitchJumpMetric',
  'PitchConsistencyMetric',
  'LoudnessConsistencyMetric',
  'SpeakingRateMetric',
  'PausesMetric',
  'ResponseLatencyMetric',
  'ResponseDelayConsistencyMetric',
  'TimeToFirstResponseMetric',
  'AgentInterruptionMetric',
  'UserInterruptionMetric',
  'FailedResponseMetric',
  'RepromptMetric',
  'SilentReplyMetric',
  'UnexpectedCallEndMetric',
];

function jobName() {
  return `aura-eval-${crypto.randomBytes(4).toString('hex')}`;
}

function evalJobManifest({ name, tenantId, spec, token, image }) {
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name,
      namespace: 'aura',
      labels: { 'app.kubernetes.io/name': 'aura-eval-job', 'aura.tenant': tenantId, 'aura.experiment': spec.experiment_id },
    },
    spec: {
      backoffLimit: 0,
      ttlSecondsAfterFinished: 86400,
      template: {
        metadata: { labels: { 'app.kubernetes.io/name': 'aura-eval-job', 'aura.tenant': tenantId } },
        spec: {
          restartPolicy: 'Never',
          serviceAccountName: 'aura-eval-job',
          imagePullSecrets: [{ name: 'ghcr-pull' }],
          volumes: [
            {
              name: 'aura-gateway-token',
              projected: {
                sources: [
                  {
                    serviceAccountToken: {
                      audience: 'aura-gateway',
                      expirationSeconds: 3600,
                      path: 'token',
                    },
                  },
                ],
              },
            },
          ],
          containers: [
            {
              name: 'eval',
              image: image || process.env.AURA_EVAL_JOB_IMAGE || 'aura/eval-job:local',
              volumeMounts: [
                { name: 'aura-gateway-token', mountPath: '/var/run/secrets/aura-gateway', readOnly: true },
              ],
              env: [
                { name: 'AURA_EVAL_SPEC', value: JSON.stringify(spec) },
                { name: 'AURA_EVAL_TOKEN', value: token },
                { name: 'AURA_EVAL_JOB_TOKEN_FILE', value: '/var/run/secrets/aura-gateway/token' },
                { name: 'AURA_TENANT_ID', value: tenantId },
                { name: 'AURA_GATEWAY_URL', value: process.env.AURA_GATEWAY_URL || 'http://aura-gateway.aura.svc.cluster.local:8080' },
                { name: 'AURA_LLM_GATEWAY_URL', value: process.env.AURA_LLM_GATEWAY_URL || 'http://aura-llm-gateway.aura.svc.cluster.local:8080' },
                { name: 'PHOENIX_ENDPOINT', value: process.env.PHOENIX_ENDPOINT || 'http://aura-phoenix.aura.svc.cluster.local:6006' },
                {
                  name: 'PHOENIX_ADMIN_PASSWORD',
                  valueFrom: { secretKeyRef: { name: 'aura-phoenix', key: 'PHOENIX_DEFAULT_ADMIN_INITIAL_PASSWORD' } },
                },
                { name: 'AURA_EVAL_MODEL', value: process.env.AURA_EVAL_MODEL || 'aura-auto' },
              ],
            },
          ],
        },
      },
    },
  };
}

function createEvaluations(opts = {}) {
  const phoenix = opts.phoenix;
  const createEvalJob = opts.createEvalJob;
  const listEvalJobs = opts.listEvalJobs;
  const mintEvalToken = opts.mintEvalToken;

  async function listDatasets() {
    if (!phoenix) return { status: 503, body: { error: 'phoenix_unavailable' } };
    return { status: 200, body: { datasets: await phoenix.listDatasets() } };
  }

  function listMetrics() {
    return { status: 200, body: { metrics: METRICS } };
  }

  async function listExperiments(tenantId) {
    if (!phoenix) return { status: 503, body: { error: 'phoenix_unavailable' } };
    const datasets = await phoenix.listDatasets();
    const jobs = listEvalJobs ? await listEvalJobs(tenantId) : [];
    const byExp = new Map(jobs.map((j) => [j.experiment_id, j]));
    const experiments = [];
    for (const ds of datasets) {
      for (const exp of await phoenix.listExperiments(ds.id)) {
        const meta = exp.metadata || {};
        if (meta.tenant_id !== tenantId) continue;
        const job = byExp.get(exp.id);
        experiments.push({
          ...exp,
          dataset_name: ds.name,
          job_name: job ? job.name : null,
          job_status: job ? job.status : null,
        });
      }
    }
    return { status: 200, body: { experiments } };
  }

  async function start(tenantId, body) {
    if (!phoenix || !createEvalJob || !mintEvalToken) {
      return { status: 503, body: { error: 'evaluations_unavailable' } };
    }
    const datasetId = String(body.dataset_id || '').trim();
    const agent = String(body.agent || '').trim();
    const version = String(body.version || '').trim();
    const metrics = Array.isArray(body.metrics) ? body.metrics : [];
    if (!datasetId || !agent || !version || metrics.length === 0) {
      return { status: 400, body: { error: 'evaluation_fields_required' } };
    }
    const name = String(body.name || `${agent}-${version}`).trim();
    const metadata = { tenant_id: tenantId, agent, version, metrics };
    const experiment = await phoenix.createExperiment(datasetId, { name, metadata });
    const spec = {
      dataset_id: datasetId,
      experiment_id: experiment.id,
      agent,
      version,
      name,
      tenant_id: tenantId,
      metrics,
    };
    const token = mintEvalToken(tenantId, EVAL_PRINCIPAL);
    if (!token) return { status: 503, body: { error: 'evaluations_unavailable' } };
    const job = evalJobManifest({ name: jobName(), tenantId, spec, token });
    await createEvalJob(job);
    return { status: 202, body: { experiment_id: experiment.id, job: job.metadata.name } };
  }

  return { listDatasets, listMetrics, listExperiments, start };
}

module.exports = { createEvaluations, METRICS, EVAL_PRINCIPAL, evalJobManifest };
