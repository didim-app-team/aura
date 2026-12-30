"""pytest — agent_checkpoints Pooler store (Python parity)."""

from __future__ import annotations

import pytest

from checkpoints import create_checkpoint_store


@pytest.mark.asyncio
async def test_a2a_session_load_filters_principal():
    log: list[tuple[str, tuple]] = []

    async def query(text, params=None):
        params = tuple(params or ())
        log.append((text, params))
        if "set_config" in text:
            assert "true" in text
            return []
        if "INSERT INTO agent_checkpoints" in text:
            return [{"id": "id-1", "seq": 1}]
        if "FROM agent_checkpoints" in text and "session_id" in text:
            assert "principal_id" in text
            assert "created_at >= now() - interval '14 days'" in text
            assert params[1] == "p1"
            return [
                {
                    "state": {
                        "agent": "remote",
                        "a2a": {
                            "task_id": "task-s",
                            "context_id": "ctx-s",
                            "state": "TASK_STATE_INPUT_REQUIRED",
                        },
                    }
                }
            ]
        return []

    store = create_checkpoint_store(query)
    got = await store.load_latest_a2a_by_session(
        "11111111-1111-1111-1111-111111111111", "s1", "remote", "p1"
    )
    assert got == {
        "task_id": "task-s",
        "context_id": "ctx-s",
        "state": "TASK_STATE_INPUT_REQUIRED",
    }
    missing = await store.load_latest_a2a_by_session(
        "11111111-1111-1111-1111-111111111111", "s1", "remote"
    )
    assert missing is None
    assert any("set_config" in t for t, _ in log)


@pytest.mark.asyncio
async def test_write_rejects_plaintext_secrets():
    async def query(text, params=None):
        if "set_config" in text:
            return []
        return [{"id": "id-1", "seq": 1}]

    store = create_checkpoint_store(query)
    with pytest.raises(ValueError, match="secrets_plaintext_forbidden"):
        await store.write(
            {
                "tenant_id": "11111111-1111-1111-1111-111111111111",
                "run_id": "run-1",
                "principal_id": "p1",
                "seq": 1,
                "kind": "final",
                "state": {"secrets": {"k": "v"}},
            }
        )
