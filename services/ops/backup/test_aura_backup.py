import datetime
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(__file__))
import aura_backup as b  # noqa: E402

NOW = datetime.datetime(2026, 12, 28, 12, tzinfo=datetime.timezone.utc)


def name(days, site="lab"):
    return f"aura-backup-{site}-{(NOW - datetime.timedelta(days=days)).strftime('%Y%m%dT%H%M%SZ')}.tar.age"


def folder(tmp_path, names):
    d = b.Folder(str(tmp_path))
    for n in names:
        for f in (n, n + ".sha256"):
            (tmp_path / f).write_text("x")
    return d


def test_backups_older_than_30_days_are_removed(tmp_path):
    old, edge, new = name(31), name(29), name(0)
    other = name(90, "labx")
    d = folder(tmp_path, [old, edge, new, other])
    (tmp_path / "notes.txt").write_text("x")
    assert b.prune(d, "lab", None, b.KEEP_DAYS, NOW) == [old]
    left = set(d.names())
    assert old not in left and old + ".sha256" not in left
    assert {edge, new, other, "notes.txt"} <= left


def test_count_and_age_apply_together(tmp_path):
    a, c, e, f = name(40), name(3), name(2), name(1)
    d = folder(tmp_path, [a, c, e, f])
    assert b.prune(d, "lab", 2, 30, NOW) == [a, c]
    assert b.own_backups(d.names(), "lab") == [e, f]


def test_retention_must_be_shorter_than_the_erase_log(monkeypatch):
    monkeypatch.delenv("AURA_ERASE_LOG_RETENTION_DAYS", raising=False)
    assert b.KEEP_DAYS == 30
    b.check_keep_days(30)
    for bad in (0, 90, 120):
        with pytest.raises(b.Fail):
            b.check_keep_days(bad)
    monkeypatch.setenv("AURA_ERASE_LOG_RETENTION_DAYS", "180")
    b.check_keep_days(120)


def test_restore_leaves_a_pending_reerase(monkeypatch):
    seen = []
    monkeypatch.setattr(b, "sql", lambda q, stdin=None: seen.append(stdin.decode()) or [])
    b.hold_for_reerase("2026-12-01T00:00:00+00:00")
    assert "compliance.reerase" in seen[0] and "'queued'" in seen[0]
    assert "2026-12-01T00:00:00+00:00" in seen[0]
    with pytest.raises(b.Fail):
        b.hold_for_reerase("x'); DROP TABLE y; --")
