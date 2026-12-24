'use strict';

const assert = require('assert');
const { turnTime, formatTurnTime, dateTable } = require('./turn-time');
const { composeSystemPrompt } = require('./run-turn-create-agent');
const { invokeOnce } = require('./handler');
const fixture = require('../testdata/turn_time.json');

const TENANT = '11111111-1111-1111-1111-111111111111';

async function main() {
  // Same cases as python test_turn_time.py.
  for (const c of fixture.cases) {
    const got = turnTime(
      { forwardedProps: { timezone: c.asked } },
      new Date(fixture.now),
      c.env ? { AURA_DEFAULT_TIMEZONE: c.env } : {},
    );
    assert.deepStrictEqual(got, { now: fixture.now, timezone: c.timezone }, JSON.stringify(c));
    if (c.text) assert.strictEqual(formatTurnTime(got.now, got.timezone), c.text);
  }
  assert.strictEqual(turnTime({}, undefined, {}).timezone, 'Asia/Seoul');

  for (const c of fixture.tables) {
    const rows = dateTable(c.now, c.timezone).split('\n');
    assert.strictEqual(rows.length, 5 + 4 * 7);
    assert.deepStrictEqual([5, 12, 19, 26].map((i) => rows[i].split(':')[0]), fixture.week_order);
    for (const line of c.lines) assert.ok(rows.includes(line), `${c.why}: ${line}`);
  }

  // Last block, after memory.
  const p = composeSystemPrompt('x', ['a'], { notes: 'old note' }, { now: fixture.now, timezone: 'Asia/Seoul' });
  assert.ok(p.includes('old note\n\n[Current time]\n2026-12-25 (Friday) 00:42, Asia/Seoul (UTC+09:00)\n어제: 2026-12-24\n오늘: 2026-12-25\n'));
  assert.ok(p.includes('\n지난주 일요일: 2026-12-20\nUse this for'));
  assert.ok(p.endsWith('Never guess the date.'));

  // Handler → system prompt, for the agent and its sub-agent alike.
  const prompts = [];
  const task = {
    run_id: 'run-time',
    agent: 'root',
    version: '1',
    stream: false,
    input: { text: 'hi' },
    forwardedProps: { timezone: 'America/New_York' },
    principal: { id: 'u', tenant_id: TENANT },
  };
  const createAgent = (args) => ({
    async invoke() {
      prompts.push(args.systemPrompt);
      const sub = args.tools.find((t) => t.name === 'subagent_child');
      if (sub) await sub.invoke({ text: 'go' });
      return { content: 'ok' };
    },
  });
  await invokeOnce(task, {
    llmGatewayBaseUrl: null,
    resolve: async (req) => ({
      type: 'control.resolve.done',
      cfg: req.name === 'root' ? { tools: [], sub_agents: [{ name: 'child', version: '1' }] } : { tools: [] },
    }),
    recall: async () => ({ items: [] }),
    createAgent,
  });
  assert.strictEqual(prompts.length, 2);
  const blocks = prompts.map((s) => s.slice(s.indexOf('[Current time]')));
  assert.match(blocks[0], /^\[Current time\]\n\d{4}-\d\d-\d\d \(\w+day\) \d\d:\d\d, America\/New_York \(UTC-0[45]:00\)\n/);
  assert.strictEqual(blocks[1], blocks[0]);

  // A bundle's own runTurn gets the values and decides for itself.
  let ctx;
  await invokeOnce(task, {
    llmGatewayBaseUrl: null,
    resolve: async () => ({ type: 'control.resolve.done', cfg: {} }),
    recall: async () => ({ items: [] }),
    runTurn: async (c) => {
      ctx = c;
      return { text: 'ok' };
    },
  });
  assert.strictEqual(ctx.timezone, 'America/New_York');
  assert.ok(Math.abs(Date.now() - Date.parse(ctx.now)) < 60_000);

  console.log('turn-time.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
