"""Stand-in for the Fission router (HITL_RUNTIME=python): tasks and tool calls go to the python handlers."""

import asyncio
import importlib.util
import json
import os
import sys
from pathlib import Path

import nats

ROOT = Path(__file__).resolve().parents[3]
SCHEMA = {"type": "object", "properties": {"to": {"type": "string"}}, "required": ["to"]}


def load(service: str):
    """agent and mcp both have a handler.py and a nats_deps.py: load each service with its own copies."""
    folder = str(ROOT / "services" / service / "python")
    sys.path.insert(0, folder)
    sys.modules.pop("nats_deps", None)
    spec = importlib.util.spec_from_file_location(service.replace("-", "_"), f"{folder}/handler.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    deps = importlib.import_module("nats_deps")
    sys.path.remove(folder)
    return module, deps, folder


async def main() -> None:
    mcp, mcp_deps, _ = load("mcp-invoke")
    agent, agent_deps, folder = load("agent-invoke")
    sys.path.insert(0, folder)  # the agent handler imports its siblings lazily
    nc = await nats.connect(os.environ["NATS_URL"])
    live = await agent_deps.get_nats_deps()
    resolve = await mcp_deps.get_resolve()

    async def run_tool(ctx):
        await nc.publish("e2e.ran", json.dumps(ctx["arguments"]).encode())
        return {"sent": ctx["arguments"]["to"]}

    async def list_tools(_ctx):
        return {"tools": [{"name": n, "inputSchema": SCHEMA} for n in ("send", "drop", "read")]}

    async def on_tool(msg):
        deps = {"resolve": resolve, "publish_event": mcp_deps.publish_event, "run_tool": run_tool, "list_tools": list_tools}
        out = await mcp.invoke_tool_once(json.loads(msg.data), deps)
        await msg.respond(json.dumps(out).encode())

    async def on_task(msg):
        await msg.ack()
        deps = {k: v for k, v in live.items() if k not in ("nc", "close")}
        await agent.invoke_once(json.loads(msg.data), {**deps, "create_agent": lambda _o: (lambda _p: {"content": "ok"})})

    async def ready(msg):
        await msg.respond(b"{}")

    # Calls overlap (a turn waits for its approval), so each message gets a task of its own.
    background = set()

    def spawn(fn):
        async def cb(msg):
            t = asyncio.create_task(fn(msg))
            background.add(t)
            t.add_done_callback(background.discard)

        return cb

    await nc.subscribe("aura.rpc.mcp.tool", cb=spawn(on_tool))
    pull = await nc.jetstream().pull_subscribe_bind("e2e", "AURA_TASKS")
    await nc.subscribe("e2e.ready", cb=ready)
    while True:
        try:
            for m in await pull.fetch(1, timeout=1):
                await spawn(on_task)(m)
        except nats.errors.TimeoutError:
            pass


asyncio.run(main())
