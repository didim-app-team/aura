#!/usr/bin/env bash
# Lab/local live A2A smoke: real HTTP (not fake transport).
# Covers Agent Card discovery · contextId continuity · INPUT_REQUIRED resume · Authorization.
# Does not deploy. Optional A2A_LIVE_URL hits an external agent (card + one turn).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NODE_CLIENT="$ROOT/services/agent-invoke/nodejs/a2a-client.js"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$NODE_CLIENT" ]] || fail "missing $NODE_CLIENT"
command -v node >/dev/null || fail "node required"

node - "$NODE_CLIENT" <<'JS'
'use strict';
const http = require('http');
const { a2aRunTurn, wellKnownCardUrl } = require(process.argv[2]);

const TOKEN = 'lab-a2a-token';
const seen = { auth: [], messages: [] };
let contextSeq = 0;
let taskSeq = 0;
const tasks = new Map();

function sse(events) {
  return events
    .map((result) => `data: ${JSON.stringify({ jsonrpc: '2.0', id: 'x', result })}\n\n`)
    .join('');
}

const srv = http.createServer((req, res) => {
  const url = req.url || '';
  if (req.method === 'GET' && url.startsWith('/.well-known/agent-card.json')) {
    const port = srv.address().port;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        name: 'lab-a2a',
        description: 'smoke',
        version: '1',
        capabilities: { streaming: true },
        defaultInputModes: ['text/plain'],
        defaultOutputModes: ['text/plain'],
        skills: [],
        supportedInterfaces: [
          {
            url: `http://127.0.0.1:${port}/a2a`,
            protocolBinding: 'JSONRPC',
            protocolVersion: '1.0',
          },
        ],
      }),
    );
    return;
  }
  if (req.method !== 'POST' || url !== '/a2a') {
    res.writeHead(404);
    res.end();
    return;
  }
  const auth = req.headers.authorization || '';
  seen.auth.push(auth);
  if (auth !== `Bearer ${TOKEN}`) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'unauthorized' } }));
    return;
  }
  let raw = '';
  req.on('data', (c) => {
    raw += c;
  });
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    const msg = (body.params && body.params.message) || {};
    seen.messages.push(msg);
    const text = ((msg.parts || [])[0] && msg.parts[0].text) || '';
    let taskId = msg.taskId;
    let contextId = msg.contextId;
    if (!contextId) {
      contextSeq += 1;
      contextId = `ctx-${contextSeq}`;
    }
    if (!taskId) {
      taskSeq += 1;
      taskId = `task-${taskSeq}`;
      tasks.set(taskId, { contextId, state: 'TASK_STATE_WORKING' });
    }
    const resume = Boolean(msg.taskId);
    const state = resume ? 'TASK_STATE_COMPLETED' : 'TASK_STATE_INPUT_REQUIRED';
    const answer = resume ? `booked ${text}` : 'Where to?';
    tasks.set(taskId, { contextId, state });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(
      sse([
        { task: { id: taskId, contextId, status: { state: 'TASK_STATE_WORKING' } } },
        {
          statusUpdate: {
            taskId,
            contextId,
            status: {
              state,
              message: { role: 'ROLE_AGENT', messageId: 'm', parts: [{ text: answer }] },
            },
          },
        },
      ]),
    );
  });
});

(async () => {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const cardUrl = wellKnownCardUrl(origin);
  try {
    const turn1 = await a2aRunTurn({
      run_id: 'smoke-1',
      agent: 'lab-a2a',
      stream: false,
      input: { text: 'book a flight' },
      cfg: {
        a2a_card_url: cardUrl,
        a2a_secrets_ref: 'k8s:secret/aura-a2a',
      },
      resolveSecrets: () => ({ token: TOKEN }),
    });
    if (turn1.a2a.state !== 'TASK_STATE_INPUT_REQUIRED') {
      throw new Error(`expected INPUT_REQUIRED got ${turn1.a2a.state}`);
    }
    if (!turn1.a2a.context_id || !turn1.a2a.task_id) {
      throw new Error('missing context/task from turn 1');
    }
    if (seen.messages[0].contextId) {
      throw new Error('client must not generate contextId on first turn');
    }

    const turn2 = await a2aRunTurn({
      run_id: 'smoke-2',
      agent: 'lab-a2a',
      stream: false,
      input: { text: 'Paris' },
      cfg: {
        a2a_endpoint: `${origin}/a2a`,
        a2a_secrets_ref: 'k8s:secret/aura-a2a',
      },
      a2aPrior: turn1.a2a,
      resolveSecrets: () => ({ token: TOKEN }),
    });
    if (turn2.a2a.state !== 'TASK_STATE_COMPLETED') {
      throw new Error(`expected COMPLETED got ${turn2.a2a.state}`);
    }
    const resume = seen.messages[1];
    if (resume.contextId !== turn1.a2a.context_id || resume.taskId !== turn1.a2a.task_id) {
      throw new Error('resume must send same contextId and taskId');
    }
    if (!seen.auth.every((h) => h === `Bearer ${TOKEN}`)) {
      throw new Error('Authorization header missing or wrong');
    }
    console.log(
      JSON.stringify({
        ok: true,
        card: cardUrl,
        turn1: turn1.a2a,
        turn2: turn2.a2a,
        answer: turn2.text,
      }),
    );
  } finally {
    srv.close();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
JS

ok "local live HTTP A2A smoke"

if [[ -n "${A2A_LIVE_URL:-}" ]]; then
  node - "$NODE_CLIENT" "$A2A_LIVE_URL" <<'JS'
'use strict';
const { a2aRunTurn, wellKnownCardUrl } = require(process.argv[2]);
const live = process.argv[3];
(async () => {
  const card = wellKnownCardUrl(live);
  const out = await a2aRunTurn({
    run_id: 'smoke-live',
    agent: 'live-a2a',
    stream: false,
    input: { text: process.env.A2A_LIVE_TEXT || 'ping' },
    cfg: { a2a_card_url: card, a2a_endpoint: live.endsWith('agent-card.json') ? undefined : live },
    resolveSecrets: process.env.A2A_LIVE_TOKEN
      ? () => ({ token: process.env.A2A_LIVE_TOKEN })
      : undefined,
  });
  console.log(JSON.stringify({ ok: true, live, text: out.text, a2a: out.a2a }));
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
JS
  ok "external A2A_LIVE_URL smoke"
fi

echo "smoke-a2a-live: PASS"
