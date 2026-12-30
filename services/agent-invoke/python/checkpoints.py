"""agent_checkpoints Pooler writer/resume (Python parity · Zero Direct Write exception)."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Awaitable, Callable

ALLOWED_KINDS = {"turn", "tool", "final", "interrupt"}
FISSION_DSN_FILE = "/secrets/default/aura-agent-pg/AURA_DATABASE_URL"

Query = Callable[..., Awaitable[Any]]


def resolve_checkpoint_dsn(env: dict[str, str] | None = None, read_file: Callable[[str], str] | None = None) -> str:
    e = env if env is not None else os.environ
    raw = (e.get("AURA_DATABASE_URL") or "").strip()
    if raw:
        return raw
    reader = read_file
    if reader is None:
        def reader(path: str) -> str:
            try:
                return Path(path).read_text(encoding="utf8")
            except OSError:
                return ""
    return str(reader(FISSION_DSN_FILE) or "").strip()


def _rows(result: Any) -> list[Any]:
    if result is None:
        return []
    if isinstance(result, dict) and "rows" in result:
        return list(result.get("rows") or [])
    if isinstance(result, list):
        return result
    return []


def create_checkpoint_store(query: Query, with_transaction: Callable | None = None):
    if not callable(query):
        raise ValueError("query_required")

    async def with_tenant(tenant_id: str, fn):
        if not tenant_id or not isinstance(tenant_id, str):
            raise ValueError("tenant_id_required")

        async def run(q: Query):
            await q("SELECT set_config('app.tenant_id', %s, true)", [tenant_id])
            return await fn(q)

        if callable(with_transaction):
            return await with_transaction(run)
        return await run(query)

    class Store:
        async def write(self, row: dict[str, Any]):
            r = row if isinstance(row, dict) else {}
            if r.get("kind") not in ALLOWED_KINDS:
                raise ValueError("kind_invalid")
            state = r.get("state") if isinstance(r.get("state"), dict) else {}
            if state.get("secrets"):
                raise ValueError("secrets_plaintext_forbidden")

            async def body(q: Query):
                result = await q(
                    """INSERT INTO agent_checkpoints
                        (tenant_id, run_id, session_id, principal_id, seq, parent_id, kind, state, content_ref)
                       VALUES (%s::uuid, %s, %s, %s, %s, %s, %s, %s::jsonb, %s)
                       RETURNING id, seq""",
                    [
                        r.get("tenant_id"),
                        r.get("run_id"),
                        r.get("session_id") or "",
                        r.get("principal_id"),
                        r.get("seq"),
                        r.get("parent_id"),
                        r.get("kind"),
                        json.dumps(r.get("state") or {}),
                        r.get("content_ref"),
                    ],
                )
                rows = _rows(result)
                return rows[0] if rows else None

            return await with_tenant(str(r.get("tenant_id") or ""), body)

        async def load_latest(self, tenant_id: str, run_id: str):
            async def body(q: Query):
                result = await q(
                    """SELECT id, run_id, session_id, seq, kind, state, content_ref, parent_id
                         FROM agent_checkpoints
                        WHERE run_id = %s
                        ORDER BY seq DESC
                        LIMIT 1""",
                    [run_id],
                )
                rows = _rows(result)
                return rows[0] if rows else None

            return await with_tenant(tenant_id, body)

        async def load_latest_a2a_by_session(
            self, tenant_id: str, session_id: str, agent: str | None = None, principal_id: str | None = None
        ):
            if not session_id or not principal_id:
                return None

            async def body(q: Query):
                result = await q(
                    """SELECT state
                         FROM agent_checkpoints
                        WHERE session_id = %s
                          AND principal_id = %s
                          AND kind = 'final'
                          AND created_at >= now() - interval '14 days'
                        ORDER BY created_at DESC
                        LIMIT 20""",
                    [session_id, principal_id],
                )
                for row in _rows(result):
                    state = row.get("state") if isinstance(row, dict) else None
                    if isinstance(state, str):
                        try:
                            state = json.loads(state)
                        except json.JSONDecodeError:
                            state = None
                    if not isinstance(state, dict):
                        continue
                    if agent and state.get("agent") and state.get("agent") != agent:
                        continue
                    a2a = state.get("a2a")
                    if isinstance(a2a, dict):
                        return a2a
                return None

            return await with_tenant(tenant_id, body)

        loadLatest = load_latest
        loadLatestA2aBySession = load_latest_a2a_by_session

    return Store()


async def create_pooler_query(connection_string: str):
    if not connection_string:
        raise ValueError("connection_string_required")
    import psycopg
    from psycopg.rows import dict_row

    async def query(text: str, params=None):
        async with await psycopg.AsyncConnection.connect(connection_string, row_factory=dict_row) as conn:
            async with conn.cursor() as cur:
                await cur.execute(text, params or [])
                if cur.description:
                    return await cur.fetchall()
                return []

    async def with_transaction(fn):
        async with await psycopg.AsyncConnection.connect(connection_string, row_factory=dict_row) as conn:
            async with conn.transaction():
                async def q(text: str, params=None):
                    async with conn.cursor() as cur:
                        await cur.execute(text, params or [])
                        if cur.description:
                            return await cur.fetchall()
                        return []

                return await fn(q)

    query.with_transaction = with_transaction  # type: ignore[attr-defined]
    return query
