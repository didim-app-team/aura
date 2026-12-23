'use strict';

/**
 * Take one connection out of the pool. A connection lost while it is out emits 'error', which would end
 * the process without a listener; it is closed on release instead of going back.
 *
 * @param {import('pg').Pool} pool
 * @returns {Promise<{ conn: import('pg').PoolClient, release: (broken?: Error) => void }>}
 */
async function takeConnection(pool) {
  const conn = await pool.connect();
  let lost;
  const onError = (err) => {
    lost = err;
  };
  conn.on('error', onError);
  return {
    conn,
    release(broken) {
      conn.removeListener('error', onError);
      conn.release(broken || lost);
    },
  };
}

/** pg.Pool, as opposed to a connection the caller already holds (and test clients). */
function isPool(client) {
  return typeof client.connect === 'function' && typeof client.totalCount === 'number';
}

/**
 * Transaction-local tenant GUC for Pooler (ARCHITECTURE §1 #4 · §2.1).
 * Always: SELECT set_config('app.tenant_id', $1, true) — never false / session SET.
 *
 * One transaction uses one connection: a pool lends one for the whole call. Inside `fn` use only the
 * client it is given, and do not start another withTenantTx there — that would wait for a second connection.
 *
 * @param {{ query: (text: string, params?: unknown[]) => Promise<unknown> }} client pool or connection
 * @param {string} tenantId
 * @param {(client: typeof client) => Promise<T>} fn
 * @returns {Promise<T>}
 * @template T
 */
async function withTenantTx(client, tenantId, fn) {
  if (!tenantId || typeof tenantId !== 'string') {
    throw new Error('tenant_id_required');
  }
  if (!isPool(client)) return runTx(client, tenantId, fn);
  const { conn, release } = await takeConnection(client);
  let broken;
  try {
    return await runTx(conn, tenantId, fn, (err) => {
      broken = err;
    });
  } finally {
    release(broken);
  }
}

async function runTx(conn, tenantId, fn, onBroken = () => {}) {
  try {
    await conn.query('BEGIN');
    await conn.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await fn(conn);
    await conn.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await conn.query('ROLLBACK');
    } catch (rollbackErr) {
      onBroken(rollbackErr); // may still be inside the transaction: do not reuse it
    }
    throw err;
  }
}

module.exports = { withTenantTx, takeConnection };
