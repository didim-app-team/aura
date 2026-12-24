"""A NATS outage longer than the client's default patience, on a real nats-server (NATS_SERVER_BIN).
Attempts are 10ms apart instead of 2s, so the default 60 attempts would be used up within the outage."""

import asyncio
import importlib.util
import json
import os
import socket
import subprocess
import time
from pathlib import Path

import nats
import nats_tls
import pytest

BIN = os.environ.get("NATS_SERVER_BIN")
if not BIN and not os.environ.get("CI"):
    pytest.skip("NATS_SERVER_BIN not set", allow_module_level=True)
SERVICES = Path(__file__).resolve().parent.parent


class Server:
    def __init__(self):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        self.url = f"nats://127.0.0.1:{self.port}"
        self.process = None

    async def up(self):
        self.process = subprocess.Popen([BIN, "-a", "127.0.0.1", "-p", str(self.port)], stderr=subprocess.DEVNULL)
        for _ in range(100):
            try:
                socket.create_connection(("127.0.0.1", self.port), 1).close()
                return
            except OSError:
                await asyncio.sleep(0.05)
        raise AssertionError("nats-server did not start")

    def down(self):
        if self.process:
            self.process.kill()
            self.process.wait()


def load(service):
    spec = importlib.util.spec_from_file_location(f"{service}_nats_deps", SERVICES / f"{service}-invoke/python/nats_deps.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


async def refused(call, seconds):
    start = time.monotonic()
    with pytest.raises(Exception, match="^nats_unavailable$"):
        await call
    assert time.monotonic() - start < seconds


@pytest.mark.parametrize("service", ["agent", "mcp"])
def test_outage(service, monkeypatch):
    real = nats.connect

    async def quiet(_err):
        pass

    monkeypatch.setattr(nats, "connect", lambda url, **o: real(url, reconnect_time_wait=0.01, error_cb=quiet, **o))
    monkeypatch.setattr(nats_tls, "WAIT_S", 2.0, raising=False)
    server, module, seen = Server(), load(service), []
    monkeypatch.setenv("NATS_URL", server.url)

    if service == "agent":
        async def request(n):
            return await (await module.get_nats_deps())["mcp_tool"]({"n": n})

        async def connection():
            return (await module.get_nats_deps())["nc"]
    else:
        async def request(n):
            return await (await module.get_resolve())({"n": n})

        async def connection():
            await module.get_resolve()
            return module._nc

    async def answer(msg):
        seen.append(json.loads(msg.data)["n"])
        await msg.respond(b'{"ok": true}')

    async def scenario():
        await refused(request("early"), 3)  # NATS is not there yet; a failed connect is not kept
        await server.up()
        other = await real(server.url, max_reconnect_attempts=-1, reconnect_time_wait=0.01, error_cb=quiet)
        await other.subscribe("aura.rpc.>", cb=answer)
        await other.flush()
        assert await request(1) == {"ok": True}

        # A short outage is waited out.
        server.down()
        await asyncio.sleep(0.1)
        waited = asyncio.create_task(request(2))
        await asyncio.sleep(0.1)
        await server.up()
        assert await waited == {"ok": True}

        # A long one: a clear error in time, and nothing of it is sent after all once NATS is back.
        server.down()
        await asyncio.sleep(0.1)
        held = await connection()
        await refused(request("late"), 3)
        await refused(request("late"), 0.1)  # no second wait in the same outage
        await server.up()
        await asyncio.sleep(0.5)
        assert await request(3) == {"ok": True}
        assert await connection() is held

        # Closed for good: the next call has a new connection.
        await held.close()
        assert await request(4) == {"ok": True}
        assert seen == [1, 2, 3, 4]
        await (await connection()).close()
        await other.close()

    try:
        asyncio.run(scenario())
    finally:
        server.down()
