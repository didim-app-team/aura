"""The time a turn starts at, in the user's time zone (agent-inject-contract «현재 시각»).

Clock = server; the zone name comes from the client (`forwardedProps.timezone`), so it is checked
before it may enter the system prompt. Node parity: turn-time.js.
"""

from __future__ import annotations

import os
import re
from datetime import date, datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

DEFAULT_TIMEZONE = "Asia/Seoul"
_ZONE = re.compile(r"[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+)*")
# Not strftime("%A"): that follows the process locale.
_WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")


def _valid_zone(zone: Any) -> bool:
    if not isinstance(zone, str) or len(zone) > 64 or not _ZONE.fullmatch(zone):
        return False
    try:
        ZoneInfo(zone)
        return True
    except (OSError, ValueError, KeyError):  # unknown name · a directory such as "Asia"
        return False


def turn_time(task: Any, now: datetime | None = None) -> dict[str, str]:
    """{"now": ISO 8601 UTC, "timezone": IANA name}"""
    props = task.get("forwardedProps") if isinstance(task, dict) else None
    asked = props.get("timezone") if isinstance(props, dict) else None
    zones = (asked, os.environ.get("AURA_DEFAULT_TIMEZONE"), DEFAULT_TIMEZONE)
    utc = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    return {
        "now": utc.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "timezone": next(z for z in zones if _valid_zone(z)),
    }


def format_turn_time(now: str, tz: str) -> str:
    """`2026-12-24 (Thursday) 15:42, Asia/Seoul (UTC+09:00)`"""
    t = datetime.fromisoformat(now.replace("Z", "+00:00")).astimezone(ZoneInfo(tz))
    offset = t.strftime("%z")
    return f"{t:%Y-%m-%d} ({_WEEKDAYS[t.weekday()]}) {t:%H:%M}, {tz} (UTC{offset[:3]}:{offset[3:5]})"


_DAYS = (("어제", -1), ("오늘", 0), ("내일", 1), ("모레", 2), ("글피", 3))
# Farthest first: in calendar order the model gave the week after next for "다음 주" (measured, same doc).
_WEEKS = (("다다음 주", 2), ("다음 주", 1), ("이번 주", 0), ("지난주", -1))


def date_table(now: str, tz: str) -> str:
    """One `다음 주 화요일: 2026-12-29` per line, weeks from Monday.

    Models miscount weekdays, so they look the date up instead; wording, order and one-per-line
    were measured (agent-inject-contract «현재 시각»).
    """
    today = date.fromisoformat(format_turn_time(now, tz)[:10])
    monday = today - timedelta(days=today.weekday())
    lines = [f"{name}: {today + timedelta(days=n)}" for name, n in _DAYS]
    lines += [
        f"{name} {d}요일: {monday + timedelta(days=7 * w + i)}" for name, w in _WEEKS for i, d in enumerate("월화수목금토일")
    ]
    return "\n".join(lines)
