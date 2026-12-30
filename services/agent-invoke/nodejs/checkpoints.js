'use strict';

/**
 * agent_checkpoints Pooler writer/resume (M3.5 · Zero Direct Write exception).
 * Only table: agent_checkpoints. set_config(..., true) only.
 */

const fs = require('fs');

const ALLOWED_KINDS = new Set(['turn', 'tool', 'final', 'interrupt']);
const FISSION_DSN_FILE = '/secrets/default/aura-agent-pg/AURA_DATABASE_URL';

function resolveCheckpointDsn(env, readFile) {
  const e = env || process.env;
  if (e && e.AURA_DATABASE_URL && String(e.AURA_DATABASE_URL).trim()) {
    return String(e.AURA_DATABASE_URL).trim();
  }
  const reader =
    typeof readFile === 'function'
      ? readFile
      : (p) => {
          try {
            return fs.readFileSync(p, 'utf8');
          } catch (_) {
            return '';
          }
        };
  return String(reader(FISSION_DSN_FILE) || '').trim();
}

/**
 * @param {object} opts
 * @param {Function} opts.query — async (text, params) => { rows }
 * @param {Function} [opts.withTransaction] — async (fn(query) => result)
 */
function createCheckpointStore(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const query = o.query;
  if (typeof query !== 'function') {
    const err = new Error('query_required');
    err.code = 'query_required';
    throw err;
  }
  const withTransaction = typeof o.withTransaction === 'function' ? o.withTransaction : null;

  async function withTenant(tenantId, fn) {
    if (!tenantId || typeof tenantId !== 'string') {
      const err = new Error('tenant_id_required');
      throw err;
    }
    const run = async (q) => {
      await q("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      return fn(q);
    };
    if (withTransaction) return withTransaction(run);
    return run(query);
  }

  return {
    /**
     * Append checkpoint row.
     */
    async write(row) {
      const r = row && typeof row === 'object' ? row : {};
      if (!ALLOWED_KINDS.has(r.kind)) {
        const err = new Error('kind_invalid');
        err.code = 'kind_invalid';
        throw err;
      }
      if (r.state && r.state.secrets) {
        const err = new Error('secrets_plaintext_forbidden');
        throw err;
      }
      return withTenant(r.tenant_id, async (q) => {
        const res = await q(
          `INSERT INTO agent_checkpoints
            (tenant_id, run_id, session_id, principal_id, seq, parent_id, kind, state, content_ref)
           VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
           RETURNING id, seq`,
          [
            r.tenant_id,
            r.run_id,
            r.session_id || '',
            r.principal_id,
            r.seq,
            r.parent_id || null,
            r.kind,
            JSON.stringify(r.state || {}),
            r.content_ref || null,
          ],
        );
        return res && res.rows && res.rows[0];
      });
    },

    /**
     * Load latest checkpoint for run (resume).
     */
    async loadLatest(tenantId, runId) {
      return withTenant(tenantId, async (q) => {
        const res = await q(
          `SELECT id, run_id, session_id, seq, kind, state, content_ref, parent_id
             FROM agent_checkpoints
            WHERE run_id = $1
            ORDER BY seq DESC
            LIMIT 1`,
          [runId],
        );
        return res && res.rows && res.rows[0] ? res.rows[0] : null;
      });
    },

    /**
     * Latest A2A continuity snapshot for a chat session + agent + principal.
     */
    async loadLatestA2aBySession(tenantId, sessionId, agent, principalId) {
      if (!sessionId || !principalId) return null;
      return withTenant(tenantId, async (q) => {
        const res = await q(
          `SELECT state
             FROM agent_checkpoints
            WHERE session_id = $1
              AND principal_id = $2
              AND kind = 'final'
              AND created_at >= now() - interval '14 days'
            ORDER BY created_at DESC
            LIMIT 20`,
          [sessionId, principalId],
        );
        const rows = (res && res.rows) || [];
        for (const row of rows) {
          let state = row && row.state;
          if (typeof state === 'string') {
            try {
              state = JSON.parse(state);
            } catch (_) {
              state = null;
            }
          }
          if (!state || typeof state !== 'object') continue;
          if (agent && state.agent && state.agent !== agent) continue;
          if (state.a2a && typeof state.a2a === 'object') return state.a2a;
        }
        return null;
      });
    },
  };
}

/**
 * Build pg Pool query adapter. Lazy-require('pg') so handler shell stays clean.
 * Transaction pooling needs BEGIN…COMMIT on one client so set_config(..., true) sticks.
 * @param {{ connectionString: string }} opts
 * @param {Function} [PoolClass] tests only
 */
function createPoolerQuery(opts, PoolClass) {
  const o = opts || {};
  if (!o.connectionString) {
    const err = new Error('connection_string_required');
    throw err;
  }
  // eslint-disable-next-line import/no-extraneous-dependencies, global-require
  const Pool = PoolClass || require('pg').Pool;
  const pool = new Pool({ connectionString: o.connectionString });
  return {
    pool,
    async query(text, params) {
      return pool.query(text, params);
    },
    async withTransaction(fn) {
      const client = await pool.connect();
      let broken;
      const onError = (err) => {
        broken = err;
      };
      client.on('error', onError);
      try {
        await client.query('BEGIN');
        const out = await fn((text, params) => client.query(text, params));
        await client.query('COMMIT');
        return out;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          broken = rollbackErr; // may still be inside the transaction: do not reuse it
        }
        throw err;
      } finally {
        client.removeListener('error', onError);
        client.release(broken);
      }
    },
  };
}

module.exports = {
  ALLOWED_KINDS,
  FISSION_DSN_FILE,
  createCheckpointStore,
  createPoolerQuery,
  resolveCheckpointDsn,
};
