"""The real checkpoint store of agent-invoke (Python) against DSN. argv: run id prefix."""
import asyncio, os, pathlib, sys

sys.dont_write_bytecode = True
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[3] / "services/agent-invoke/python"))
sys.path = [p for p in sys.path if pathlib.Path(p or ".").resolve() != pathlib.Path(__file__).resolve().parent]
from checkpoints import create_checkpoint_store, create_pooler_query  # noqa: E402

T, OTHER = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"


async def main():
    q = await create_pooler_query(os.environ["DSN"])
    store = create_checkpoint_store(q, q.with_transaction)
    row = {"tenant_id": T, "run_id": f"{sys.argv[1]}-1", "session_id": "s-py", "principal_id": "p1"}
    await store.write({**row, "seq": 1, "kind": "turn", "content_ref": f"tenants/{T}/refs/kept"})
    await store.write({**row, "seq": 2, "kind": "final", "state": {"agent": "a", "a2a": {"context_id": "c1"}}})
    assert (await store.load_latest(T, row["run_id"]))["kind"] == "final"
    assert await store.load_latest(OTHER, row["run_id"]) is None
    assert await store.load_latest_a2a_by_session(T, "s-py", "a", "p1") == {"context_id": "c1"}
    for change, want in (
        ({"content_ref": f"tenants/{T}/refs/gone"}, "content_ref_object_deleted"),
        ({"content_ref": f"tenants/{OTHER}/refs/x"}, "content_ref_tenant_mismatch"),
        ({"session_id": "s-erased"}, "session_erased"),
    ):
        try:
            await store.write({**row, "seq": 3, "kind": "turn", **change})
        except Exception as e:
            assert want in str(e), e
        else:
            raise AssertionError(f"{want}: accepted")


asyncio.run(main())
