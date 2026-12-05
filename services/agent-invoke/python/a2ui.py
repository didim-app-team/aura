"""A2UI catalog validation + stream emit (edge payload type=a2ui)."""

from __future__ import annotations

from typing import Any

DEFAULT_A2UI_CATALOG = (
    "Text",
    "Button",
    "TextField",
    "Column",
    "Row",
    "Card",
    "Image",
)


def validate_a2ui_messages(
    messages: Any, catalog: tuple[str, ...] | list[str] = DEFAULT_A2UI_CATALOG
) -> dict[str, Any]:
    if not isinstance(messages, list):
        return {"ok": False, "error": "a2ui_messages_required", "rejected": []}
    allow = set(catalog)
    rejected: list[str] = []
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        comps: list[Any] = []
        cs = msg.get("createSurface")
        if isinstance(cs, dict) and isinstance(cs.get("components"), list):
            comps.extend(cs["components"])
        uc = msg.get("updateComponents")
        if isinstance(uc, dict) and isinstance(uc.get("components"), list):
            comps.extend(uc["components"])
        for c in comps:
            name = c.get("component") if isinstance(c, dict) else None
            if not name or name not in allow:
                rejected.append(str(name or "(missing)"))
    if rejected:
        return {"ok": False, "error": "a2ui_catalog_rejected", "rejected": rejected}
    return {"ok": True, "messages": messages}


async def emit_a2ui(ctx: dict[str, Any], messages: list[Any], catalog=DEFAULT_A2UI_CATALOG) -> dict[str, Any]:
    v = validate_a2ui_messages(messages, catalog)
    if not v.get("ok"):
        raise RuntimeError(v.get("error") or "a2ui_invalid")
    pub = ctx.get("publish_stream") or ctx.get("publishStream")
    run_id = ctx.get("run_id")
    if not callable(pub) or not run_id:
        raise RuntimeError("publish_stream_required")
    control = ctx.get("run_control") or ctx.get("runControl")
    if control is not None and hasattr(control, "raise_if_cancelled"):
        control.raise_if_cancelled()
    await pub(run_id, {"type": "a2ui", "messages": v["messages"]})
    return {"ok": True, "count": len(v["messages"])}


async def emit_a2ui_and_wait(
    ctx: dict[str, Any],
    messages: list[Any],
    *,
    wait: bool = False,
    surface_id: str | None = None,
    timeout_s: float = 120.0,
    catalog=DEFAULT_A2UI_CATALOG,
) -> dict[str, Any]:
    await emit_a2ui(ctx, messages, catalog)
    if not wait:
        return {"ok": True, "waited": False}
    control = ctx.get("run_control") or ctx.get("runControl")
    if control is None or not hasattr(control, "wait_a2ui_action"):
        raise RuntimeError("run_control_required")
    action = await control.wait_a2ui_action(surface_id, timeout_s=timeout_s)
    return {"ok": True, "waited": True, "action": action}
