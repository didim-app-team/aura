'use strict';

/**
 * One transaction = one connection. Runs against a stand-in pool; with AURA_TEST_PG_URL set it also runs
 * against that PostgreSQL (a throwaway one: deploy/scripts/smoke-control-tenant-tx.sh).
 */

const assert = require('assert');
const { EventEmitter } = require('events');
const { withTenantTx } = require('./tenant-tx');
const { buildPool } = require('./admin-entrypoint');

const tenant = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const pause = () => new Promise((r) => setTimeout(r, Math.random() * 2));

/** pg.Pool in the parts that matter: any free connection per query(), a queue when all are taken. */
class StandInPool extends EventEmitter {
  constructor(max) {
    super();
    this.max = max;
    this.free = [];
    this.waiting = [];
    this.all = [];
    this.destroyed = 0;
  }

  get totalCount() {
    return this.all.length;
  }

  async connect() {
    let c = this.free.shift();
    if (!c && this.all.length < this.max) {
      c = this.open();
      this.all.push(c);
    }
    if (!c) c = await new Promise((r) => this.waiting.push(r));
    let released = false;
    c.release = (err) => {
      assert.ok(!released, 'released twice');
      released = true;
      if (err) {
        this.destroyed += 1;
        this.all = this.all.filter((x) => x !== c);
        if (this.waiting.length) {
          const fresh = this.open();
          this.all.push(fresh);
          this.waiting.shift()(fresh);
        }
      } else if (this.waiting.length) this.waiting.shift()(c);
      else this.free.push(c);
    };
    return c;
  }

  open() {
    const c = new EventEmitter();
    Object.assign(c, { inTx: false, tenant: '', log: [], connect() {} });
    c.query = async (text, params) => {
      await pause();
      c.log.push(text);
      if (c.fail && c.fail.test(text)) throw new Error(`failed: ${text}`);
      if (text === 'BEGIN') c.inTx = true;
      else if (/set_config/.test(text)) c.tenant = c.inTx ? params[0] : '';
      else if (/^(COMMIT|ROLLBACK)$/.test(text)) Object.assign(c, { inTx: false, tenant: '' });
      else if (/current_setting/.test(text)) return { rows: [{ tenant: c.tenant, conn: this.all.indexOf(c) }] };
      return { rows: [] };
    };
    return c;
  }

  async query(text, params) {
    const c = await this.connect();
    try {
      return await c.query(text, params);
    } finally {
      c.release();
    }
  }
}

const ASK = `SELECT current_setting('app.tenant_id', true) AS tenant, pg_backend_pid() AS conn`;

/** Every transaction keeps its connection and setting from BEGIN to the end; every seventh one fails. */
async function oneConnectionEach(pool, requests) {
  const bad = [];
  await Promise.all(
    Array.from({ length: requests }, async (_, i) => {
      const boom = new Error('boom');
      const run = withTenantTx(pool, tenant(i), async (c) => {
        const seen = [];
        for (let k = 0; k < 3; k += 1) {
          seen.push((await c.query(ASK)).rows[0]);
          await pause();
        }
        if (seen.some((r) => r.tenant !== tenant(i) || r.conn !== seen[0].conn)) bad.push(i);
        if (i % 7 === 0) throw boom;
        return i;
      });
      if (i % 7 === 0) await assert.rejects(run, boom);
      else assert.strictEqual(await run, i);
    })
  );
  assert.strictEqual(bad.length, 0, `${bad.length} of ${requests} transactions did not keep one connection`);
  assert.ok(!(await pool.query(ASK)).rows[0].tenant, 'no tenant is left on a returned connection');
}

async function standIn() {
  const pool = new StandInPool(10);
  await oneConnectionEach(pool, 100);
  assert.deepStrictEqual([pool.free.length, pool.destroyed], [10, 0], 'every connection came back');

  // A connection whose ROLLBACK failed is in an unknown state: it is closed, not reused.
  const one = new StandInPool(1);
  one.open = ((open) => () => Object.assign(open.call(one), { fail: /ROLLBACK/ }))(one.open);
  const boom = new Error('boom');
  await assert.rejects(withTenantTx(one, tenant(1), async () => { throw boom; }), boom, 'the first error is the one reported');
  assert.deepStrictEqual([one.destroyed, one.free.length], [1, 0]);

  // A connection lost while it is checked out emits 'error'. Without a listener that ends the process.
  const lost = new StandInPool(1);
  await withTenantTx(lost, tenant(1), async (c) => {
    c.emit('error', new Error('connection lost'));
  });
  assert.strictEqual(lost.destroyed, 1);
  const again = new StandInPool(1);
  for (let i = 0; i < 20; i += 1) await withTenantTx(again, tenant(i), async () => {});
  assert.strictEqual(again.free[0].listenerCount('error'), 0, 'listeners do not pile up');

  // A connection the caller already holds is used as it is and stays with the caller.
  const held = await again.connect();
  held.log.length = 0;
  await withTenantTx(held, tenant(1), async (c) => assert.strictEqual(c, held));
  assert.deepStrictEqual([held.log[0], held.log.at(-1), again.free.length], ['BEGIN', 'COMMIT', 0]);
  held.release();
  await assert.rejects(withTenantTx(again, '', async () => {}), /tenant_id_required/);
}

/** The settings the service runs with: waiting has an end, and a lost idle connection is not fatal. */
async function servicePool() {
  process.env.AURA_DATABASE_PASSWORD = process.env.AURA_DATABASE_PASSWORD || 'x';
  const pool = buildPool();
  assert.ok(pool.options.connectionTimeoutMillis > 0 && pool.options.connectionTimeoutMillis <= 15_000);
  const log = console.error;
  console.error = () => {};
  pool.emit('error', new Error('idle connection lost'));
  console.error = log;
  await pool.end();
}

async function realPostgres(connectionString) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString, max: 10, connectionTimeoutMillis: 10_000 });
  pool.on('error', () => {});
  await oneConnectionEach(pool, 300);
  assert.deepStrictEqual([pool.waitingCount, pool.idleCount], [0, pool.totalCount], 'every connection came back');

  // The server closes the connection in the middle of a transaction.
  await assert.rejects(
    withTenantTx(pool, tenant(1), async (c) => c.query('SELECT pg_terminate_backend(pg_backend_pid())'))
  );
  await new Promise((r) => setTimeout(r, 50));
  await oneConnectionEach(pool, 50);
  assert.strictEqual(pool.idleCount, pool.totalCount);

  // All connections busy for too long: an error, not an endless wait.
  const small = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 200 });
  const slow = withTenantTx(small, tenant(1), (c) => c.query('SELECT pg_sleep(0.6)'));
  await pause();
  await assert.rejects(withTenantTx(small, tenant(2), async () => {}), /timeout/);
  await slow;
  await withTenantTx(small, tenant(3), async () => {});
  await Promise.all([pool.end(), small.end()]);
}

(async () => {
  await standIn();
  await servicePool();
  if (process.env.AURA_TEST_PG_URL) await realPostgres(process.env.AURA_TEST_PG_URL);
  console.log(`tenant-tx.selftest: PASS${process.env.AURA_TEST_PG_URL ? ' (with PostgreSQL)' : ''}`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
