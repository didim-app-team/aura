'use strict';

/**
 * Admin Evaluations (agent-observability-phoenix.md §7).
 * Datasets are Phoenix-global. Experiments are filtered by metadata.tenant_id.
 */

const crypto = require('crypto');

const EVAL_PRINCIPAL = 'aura-eval';
const METRIC_CATALOG = [
  { name: 'ExactMatchMetric', description: 'Checks whether the output matches the expected output exactly. No LLM.' },
  { name: 'PatternMatchMetric', description: 'Checks whether the output fully matches a regular expression.' },
  { name: 'GEval', description: 'Scores any custom criteria with an LLM judge and chain-of-thought.' },
  { name: 'JevEval', description: 'Scores bounded questions with Jev calibrated probabilities, not generated text.' },
  { name: 'ArenaGEval', description: 'Chooses which of two outputs better meets custom criteria.' },
  { name: 'AgentJudge', description: 'An agent investigates the test case and scores the check you describe.' },
  { name: 'ConversationalGEval', description: 'Scores a whole conversation against custom criteria.' },
  { name: 'ConversationalJevEval', description: 'Scores a conversation with bounded Jev questions.' },
  { name: 'DAGMetric', description: 'Builds a deterministic decision tree for custom evaluation.' },
  { name: 'ConversationalDAGMetric', description: 'Builds a deterministic decision tree for multi-turn evaluation.' },
  { name: 'AnswerRelevancyMetric', description: 'Measures how relevant the answer is to the user query.' },
  { name: 'FaithfulnessMetric', description: 'Measures whether the answer is factually grounded in the retrieved context.' },
  { name: 'ContextualRecallMetric', description: 'Measures whether retrieved context covers the expected output.' },
  { name: 'ContextualRelevancyMetric', description: 'Measures whether retrieved context is relevant to the input.' },
  { name: 'ContextualPrecisionMetric', description: 'Measures whether relevant retrieved nodes rank above irrelevant ones.' },
  { name: 'MCPTaskCompletionMetric', description: 'Measures whether an MCP agent completed the task across a conversation.' },
  { name: 'MultiTurnMCPUseMetric', description: 'Measures how well an MCP agent used available MCP servers across turns.' },
  { name: 'MCPUseMetric', description: 'Measures how well an MCP agent used available MCP primitives and arguments.' },
  { name: 'HallucinationMetric', description: 'Measures whether the output is factually consistent with the provided context.' },
  { name: 'BiasMetric', description: 'Detects gender, racial, or political bias in the output.' },
  { name: 'ToxicityMetric', description: 'Detects toxic language in the output.' },
  { name: 'SummarizationMetric', description: 'Measures whether a summary is factual and keeps the needed details.' },
  { name: 'PIILeakageMetric', description: 'Detects personally identifiable or privacy-sensitive information in the output.' },
  { name: 'NonAdviceMetric', description: 'Detects inappropriate professional advice in the output.' },
  { name: 'MisuseMetric', description: 'Detects use of a domain chatbot outside its intended scope.' },
  { name: 'RoleViolationMetric', description: 'Detects whether the output breaks the assigned role or character.' },
  { name: 'ToolPermissionMetric', description: 'Checks that the agent only called tools allowed by a permission policy.' },
  { name: 'RoleAdherenceMetric', description: 'Measures whether a chatbot stays in its assigned role across a conversation.' },
  { name: 'ToolCorrectnessMetric', description: 'Measures whether the agent called the expected tools.' },
  { name: 'JsonCorrectnessMetric', description: 'Measures whether the output matches the expected JSON schema.' },
  { name: 'PromptAlignmentMetric', description: 'Measures whether the output follows instructions in the prompt template.' },
  { name: 'TaskCompletionMetric', description: 'Measures whether the agent completed the task.' },
  { name: 'ArgumentCorrectnessMetric', description: 'Measures whether tool-call arguments are correct for the input.' },
  { name: 'KnowledgeRetentionMetric', description: 'Measures whether a chatbot retains facts shared earlier in the conversation.' },
  { name: 'TopicAdherenceMetric', description: 'Measures whether the agent stayed within the relevant topics.' },
  { name: 'StepEfficiencyMetric', description: 'Measures whether the agent avoided unnecessary or redundant steps.' },
  { name: 'PlanAdherenceMetric', description: 'Measures whether the agent followed its generated plan.' },
  { name: 'PlanQualityMetric', description: 'Measures whether the generated plan was logical, complete, and efficient.' },
  { name: 'ToolUseMetric', description: 'Measures tool selection and argument generation across a conversation.' },
  { name: 'ConversationToolCorrectnessMetric', description: 'Measures whether expected tools were called over a conversation.' },
  { name: 'GoalAccuracyMetric', description: 'Measures planning and execution toward the stated goal.' },
  { name: 'AgentLoopDetectionMetric', description: 'Detects repeated calls, stagnant reasoning, or cycles in the agent trace.' },
  { name: 'TurnRelevancyMetric', description: 'Measures whether responses stay relevant throughout a conversation.' },
  { name: 'ConversationCompletenessMetric', description: 'Measures whether the conversation satisfied the user needs.' },
  { name: 'TurnFaithfulnessMetric', description: 'Measures whether responses stay grounded in retrieved context across a conversation.' },
  { name: 'TurnContextualPrecisionMetric', description: 'Measures retrieval ranking quality across conversation turns.' },
  { name: 'TurnContextualRecallMetric', description: 'Measures whether retrieved context supports the expected outcome across turns.' },
  { name: 'TurnContextualRelevancyMetric', description: 'Measures whether retrieved context is relevant across conversation turns.' },
  { name: 'TranscriptionAccuracyMetric', description: 'Measures whether the agent speech-to-text heard the caller correctly.' },
  { name: 'AudioGlitchMetric', description: 'Detects unintended glitches in the agent audio, such as clipping or a dead stream.' },
  { name: 'TextToImageMetric', description: 'Scores generated images for prompt alignment and perceptual quality.' },
  { name: 'ImageEditingMetric', description: 'Scores edited images for semantic consistency and perceptual quality.' },
  { name: 'ImageCoherenceMetric', description: 'Measures how well images align with the accompanying text.' },
  { name: 'ImageHelpfulnessMetric', description: 'Measures how well images help the user understand the text.' },
  { name: 'ImageReferenceMetric', description: 'Measures how accurately the text refers to or explains the images.' },
  { name: 'VoiceNaturalnessMetric', description: 'Measures whether the voice agent sounds like a person talking.' },
  { name: 'TurnTakingNaturalnessMetric', description: 'Measures call rhythm: wait time, delay consistency, and talk-over.' },
  { name: 'SpeechIntelligibilityMetric', description: 'Measures whether the voice agent is easy to hear and understand.' },
  { name: 'VoiceConsistencyMetric', description: 'Measures whether the agent sounds like the same speaker throughout the call.' },
  { name: 'AgentResponsivenessMetric', description: 'Measures whether the voice agent answered when the caller spoke.' },
  { name: 'AudioIntegrityMetric', description: 'Checks that agent audio arrived intact: not cut off, looping, dropped, clipped, or silent.' },
  { name: 'VoiceReliabilityMetric', description: 'Summarizes whether the agent answered and whether its audio arrived intact.' },
  { name: 'AudioDropoutMetric', description: 'Detects audio that cuts out for a moment mid-speech.' },
  { name: 'AudioClippingMetric', description: 'Detects audio distorted from being too loud.' },
  { name: 'AudioLoopMetric', description: 'Detects audio stuck repeating the same chunk.' },
  { name: 'AbruptCutoffMetric', description: 'Detects replies that stop mid-sound instead of ending cleanly.' },
  { name: 'HeldToneMetric', description: 'Detects a stuck tone or drone in the agent audio.' },
  { name: 'DeadStreamMetric', description: 'Detects audio that goes completely dead partway through a reply.' },
  { name: 'EchoMetric', description: 'Detects the agent voice coming back through the caller side of the call.' },
  { name: 'BackgroundNoiseMetric', description: 'Detects hiss, hum, or room noise behind the agent speech.' },
  { name: 'LoudnessMetric', description: 'Detects an agent that speaks too quietly or too loudly.' },
  { name: 'VolumeVarianceMetric', description: 'Detects volume that drifts within a single reply.' },
  { name: 'PitchVariationMetric', description: 'Detects a flat, robotic reading or a voice that swings wildly.' },
  { name: 'AbruptPitchJumpMetric', description: 'Detects a voice that cracks or squeaks with a sudden pitch leap.' },
  { name: 'PitchConsistencyMetric', description: 'Detects a voice that is clearly deeper or higher in one reply.' },
  { name: 'LoudnessConsistencyMetric', description: 'Detects volume that changes from one reply to the next.' },
  { name: 'SpeakingRateMetric', description: 'Detects an agent that rushes or drags while speaking.' },
  { name: 'PausesMetric', description: 'Detects long gaps mid-sentence or more silence than speech.' },
  { name: 'ResponseLatencyMetric', description: 'Detects a long wait after the caller finishes speaking.' },
  { name: 'ResponseDelayConsistencyMetric', description: 'Detects reply delays that vary widely from one turn to the next.' },
  { name: 'TimeToFirstResponseMetric', description: 'Detects a slow first greeting after the call connects.' },
  { name: 'AgentInterruptionMetric', description: 'Detects the agent speaking over the caller.' },
  { name: 'UserInterruptionMetric', description: 'Detects the caller speaking over the agent.' },
  { name: 'FailedResponseMetric', description: 'Detects a caller line that never got an answer.' },
  { name: 'RepromptMetric', description: 'Detects a caller who had to speak again before the agent replied.' },
  { name: 'SilentReplyMetric', description: 'Detects a reply the caller could not hear.' },
  { name: 'UnexpectedCallEndMetric', description: 'Detects a call that ended with a hang-up, error, or timeout.' },
];
const METRICS = METRIC_CATALOG.map((metric) => metric.name);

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
    return { status: 200, body: { metrics: METRIC_CATALOG } };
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

module.exports = { createEvaluations, METRICS, METRIC_CATALOG, EVAL_PRINCIPAL, evalJobManifest };
