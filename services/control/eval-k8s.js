'use strict';

/**
 * In-cluster Job create/list for Evaluations. Tests inject createEvalJob/listEvalJobs.
 */

const fs = require('fs');
const https = require('https');

const TOKEN_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/token';
const CA_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt';

function inCluster() {
  return Boolean(process.env.KUBERNETES_SERVICE_HOST && fs.existsSync(TOKEN_PATH));
}

function k8sRequest(method, path, body) {
  const token = fs.readFileSync(TOKEN_PATH, 'utf8');
  const payload = body ? JSON.stringify(body) : null;
  const opts = {
    hostname: process.env.KUBERNETES_SERVICE_HOST,
    port: process.env.KUBERNETES_SERVICE_PORT || 443,
    path,
    method,
    ca: fs.readFileSync(CA_PATH),
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
    },
  };
  return new Promise((resolve, reject) => {
    const req = https.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const json = raw ? JSON.parse(raw) : {};
        if (res.statusCode >= 300) {
          reject(new Error(json.message || `k8s_${res.statusCode}`));
          return;
        }
        resolve(json);
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function jobStatus(job) {
  const s = job.status || {};
  if (s.succeeded) return 'succeeded';
  if (s.failed) return 'failed';
  if (s.active) return 'running';
  return 'pending';
}

function createEvalK8s() {
  if (!inCluster()) return { createEvalJob: null, listEvalJobs: null };
  return {
    async createEvalJob(job) {
      return k8sRequest('POST', '/apis/batch/v1/namespaces/aura/jobs', job);
    },
    async listEvalJobs(tenantId) {
      const q = encodeURIComponent(`aura.tenant=${tenantId}`);
      const out = await k8sRequest('GET', `/apis/batch/v1/namespaces/aura/jobs?labelSelector=${q}`);
      return (out.items || []).map((job) => ({
        name: job.metadata.name,
        experiment_id: (job.metadata.labels || {})['aura.experiment'] || null,
        tenant_id: tenantId,
        status: jobStatus(job),
      }));
    },
  };
}

module.exports = { createEvalK8s };
