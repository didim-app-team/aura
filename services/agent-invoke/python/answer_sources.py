"""Sources of one answer, read from the full results of the turn's own tool calls
(deploy/docs/chat-answer-sources.md). Parity with nodejs/answer-sources.js."""

from __future__ import annotations

import re
import sys
from typing import Any

SOURCES_EVENT = "answer.sources"
MAX_SOURCES = 30
TITLE_MAX = 200
URL_MAX = 1000

SOURCES_PROMPT = (
    "[Sources]\n"
    "Search the web or documents with your tools before stating facts. Do not add a references or sources section to your answer, even if earlier instructions ask for one, and do not invent sources or URLs. To cite material from an earlier answer, search for it again."
)

TOOL_KINDS = {
    "tavily-search": "web",
    "tavily-extract": "web",
    "tavily-crawl": "web",
    "naver_search": "web",
    "search_additional_document": "internal",
    "gdrive_search_files": "internal",
    "gdrive_read_file": "internal",
}
# Only for servers whose tool list could not be read.
KNOWN_SERVERS = {"tavily", "naver-search", "didimrag", "gdrive"}
NAVER_SKIPPED = ("image", "adult", "errata")
RANK = {"not_searched": 0, "failed": 1, "empty": 2, "found": 3}


def _list(v: Any) -> list[dict[str, Any]]:
    return [x for x in v if isinstance(x, dict)] if isinstance(v, list) else []


def _clean(v: Any) -> str | None:
    if not isinstance(v, str):
        return None
    s = re.sub(r"[\x00-\x20\x7f\xa0\u3000]+", " ", v).strip()
    return s[:TITLE_MAX] or None


_ENTITIES = {"amp": "&", "quot": '"', "apos": "'", "#39": "'", "lt": "<", "gt": ">"}


def _naver_title(v: Any) -> Any:
    return re.sub(r"&(amp|quot|apos|#39|lt|gt);", lambda m: _ENTITIES[m[1]], v) if isinstance(v, str) else v


_URL = re.compile(r"([Hh][Tt][Tt][Pp][Ss]?)://([A-Za-z0-9.-]+)(?::([0-9]{1,5}))?([/?#].*)?")
_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
_INTERNAL_TLDS = {"localhost", "local", "localdomain", "internal", "intranet", "svc", "lan", "corp", "home", "private", "cluster", "arpa", "test", "invalid"}
_SECRET_PART = re.compile(r"token|secret|passw|apikey|signature|credential|sessionid|jwt|accesskey|authkey|privatekey")
_SECRET_KEYS = {"key", "sig", "auth", "pwd", "sid", "otp", "session"}


def safe_url(v: Any) -> str | None:
    """The URL itself when it is a public http(s) address without credentials, else None."""
    if not isinstance(v, str) or not v or len(v) > URL_MAX:
        return None
    if re.search(r'[\x00-\x20\x7f-\xa0\u2028\u2029\u3000\\<>"]', v):
        return None
    m = _URL.fullmatch(v)
    if not m or (m[3] and int(m[3]) > 65535):
        return None
    labels = m[2].lower().split(".")
    tld = labels[-1]
    if len(labels) < 2 or not all(_LABEL.fullmatch(x) for x in labels):
        return None
    if not re.match(r"[a-z]", tld) or tld in _INTERNAL_TLDS:
        return None
    if re.search(r"eyJ[A-Za-z0-9_-]{5,}\.eyJ|tvly-", v):
        return None
    rest = m[4] or ""
    q = re.search(r"[?#]", rest)
    if q:
        for pair in re.split(r"[&#;?]", rest[q.start() + 1 :]):
            if "=" not in pair:
                continue
            raw = pair.split("=", 1)[0]
            if "%" in raw:
                return None
            key = re.sub(r"[^a-z0-9]", "", raw.lower())
            if _SECRET_PART.search(key) or key in _SECRET_KEYS:
                return None
    return v


def _url_key(url: str) -> str:
    m = _URL.fullmatch(url)
    rest = (m[4] or "").split("#")[0]
    path, sep, query = rest.partition("?")
    port = f":{m[3]}" if m[3] else ""
    return f"{m[1].lower()}://{m[2].lower()}{port}{path.rstrip('/')}{sep}{query}"


_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]


def _date(v: Any) -> str | None:
    """The calendar date as written, for ISO and RFC 2822 forms."""
    if not isinstance(v, str):
        return None
    s = v.strip()
    m = re.match(r"([0-9]{4})-([0-9]{2})-([0-9]{2})(?:\Z|[T ])", s)
    if m:
        y, mo, d = int(m[1]), int(m[2]), int(m[3])
    else:
        m = re.match(r"(?:[A-Za-z]{3},? )?([0-9]{1,2}) ([A-Za-z]{3}) ([0-9]{4})(?:\Z| )", s)
        if not m or m[2].lower() not in _MONTHS:
            return None
        y, mo, d = int(m[3]), _MONTHS.index(m[2].lower()) + 1, int(m[1])
    leap = (y % 4 == 0 and y % 100 != 0) or y % 400 == 0
    days = [31, 29 if leap else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    if y < 1000 or not 1 <= mo <= 12 or not 1 <= d <= days[mo - 1]:
        return None
    return f"{y}-{mo:02d}-{d:02d}"


def _web(url: Any, title: Any = None, date: Any = None) -> dict[str, Any] | None:
    safe = safe_url(url)
    return {"key": f"web:{_url_key(safe)}", "title": _clean(title), "published_at": _date(date), "url": safe} if safe else None


def _drive(f: Any) -> dict[str, Any] | None:
    if not isinstance(f, dict) or (f.get("mime_type") or f.get("mimeType")) == "application/vnd.google-apps.folder":
        return None
    title = _clean(f.get("name"))
    url = safe_url(f.get("link") or f.get("webViewLink"))
    if not title and not url:
        return None
    fid = f["id"] if isinstance(f.get("id"), str) and f["id"] else url or title
    return {"key": f"drive:{fid}", "title": title, "published_at": None, "url": url}


def _extract(tool: str, out: Any) -> tuple[str, list[dict[str, Any]]] | None:
    """(status, items), or None when the call is not a lookup."""
    failed: tuple[str, list[dict[str, Any]]] = ("failed", [])
    if not isinstance(out, dict) or out.get("ok") is False:
        return failed
    r = out["result"] if isinstance(out.get("result"), dict) else out
    if r.get("ok") is not True or r.get("tool") != tool:
        return failed
    if tool == "tavily-search":
        items = [_web(x.get("url"), x.get("title"), x.get("published_date")) for x in _list(r.get("results"))]
    elif tool in ("tavily-extract", "tavily-crawl"):
        items = [_web(x.get("url")) for x in _list(r.get("results"))]
        if not items and _list(r.get("failed_results")):
            return failed
    elif tool == "naver_search":
        if r.get("service") in NAVER_SKIPPED:
            return None
        items = [_web(x.get("link"), _naver_title(x.get("title")), x.get("pubDate")) for x in _list(r.get("items"))]
    elif tool == "search_additional_document":
        titles = [_clean(x.get("data_nm")) for x in _list(r.get("sources"))]
        items = [{"key": f"rag:{t}", "title": t, "published_at": None, "url": None} for t in titles if t]
    elif tool == "gdrive_search_files":
        items = [_drive(x) for x in _list(r.get("files"))]
    else:
        items = [_drive(r.get("file"))] if isinstance(r.get("content"), str) else []
    kept = [x for x in items if x]
    return ("found" if kept else "empty"), kept


_MARKER = r"\[([1-9][0-9]?(?: ?, ?[1-9][0-9]?)*)\](?![(:])"
_CLAIM_MARKER = re.compile(r"[^\sA-Za-z0-9_\]\\][ \t]*" + _MARKER)
_HISTORY_MARKER = re.compile(r"(^|[^A-Za-z0-9_\]\\])(?:[ \t]*" + _MARKER + ")+")
_REF_WORD = "참고 ?(자료|문헌|문서|레퍼런스|출처)|레퍼런스|출처|references?|bibliography|works cited|sources"
_FLAGS = re.IGNORECASE | re.ASCII
_REF_INLINE = re.compile(r"[ \t>*-]*(출처|참고 ?(자료|문헌)|sources?|references?)[*_]*[ \t]*[:：]", _FLAGS)
_REF_TAIL = re.compile(rf"({_REF_WORD})[ \t]*(목록|리스트|list)?[ \t]*(\([^)]*\))?\Z", _FLAGS)
_REF_ONLY = re.compile(rf"({_REF_WORD})[ \t]*(목록|리스트|list)?", _FLAGS)


def _prose_lines(text: str) -> list[str]:
    out, fence = [], None
    for line in text.split("\n"):
        f = re.match(r"[ \t]*(```|~~~)", line)
        if f:
            if not fence:
                fence = f[1]
            elif fence == f[1]:
                fence = None
        elif not fence:
            out.append(re.sub(r"`[^`]*`", " ", line))
    return out


def _is_reference_line(line: str) -> bool:
    s = line.strip()
    if not s or len(s) > 200:
        return False
    if _REF_INLINE.match(s):
        return True
    if len(s) > 60:
        return False
    marked = re.match(r"(#|\*\*|__|\[|【|<|[0-9]+[.)])", s)
    bare = re.sub(r"^[#*_\[【<( \t]+|^[0-9]+[.)][ \t]*", "", s)
    bare = re.sub(r"[*_\]】>) \t:：]+\Z", "", re.sub(r"^[#*_\[【<( \t]+", "", bare))
    return bool(_REF_TAIL.search(bare)) and bool(marked or _REF_ONLY.fullmatch(bare))


def claims_sources(text: Any) -> bool:
    """Whether an answer presents references or numbered citations."""
    return any(_is_reference_line(x) or _CLAIM_MARKER.search(x) for x in _prose_lines(str(text or "")))


def strip_history_markers(text: str) -> str:
    """Numbers of an earlier answer mean nothing in this one."""
    return _HISTORY_MARKER.sub(r"\1", text)


class _Issued(dict):
    """A value made here: the handler drops an `answer.sources` event from anywhere else."""


def is_issued_sources(v: Any) -> bool:
    return isinstance(v, _Issued)


class SourceCollector:
    def __init__(self, tool_names: list[str] | None, unavailable: list[str] | None = None):
        self.enabled = any(n in TOOL_KINDS for n in tool_names or [])
        self._expected = self.enabled or any(s in KNOWN_SERVERS for s in unavailable or [])
        self._status = {"web": "not_searched", "internal": "not_searched"}
        self._by_key: dict[str, dict[str, Any]] = {}
        self._broken = False

    def _give_up(self) -> None:
        self._broken = True
        print("agent-invoke: answer sources skipped", file=sys.stderr, flush=True)

    def record(self, tool: Any, out: Any) -> str:
        """Text to append to what the model reads."""
        kind = TOOL_KINDS.get(tool) if isinstance(tool, str) else None
        if not self.enabled or self._broken or not kind:
            return ""
        try:
            got = _extract(tool, out)
            if got is None:
                return ""
            status, items = got
            if RANK[status] > RANK[self._status[kind]]:
                self._status[kind] = status
            seen: dict[int, dict[str, Any]] = {}
            for it in items:
                s = self._by_key.get(it["key"])
                if s:
                    for f in ("title", "published_at", "url"):
                        s[f] = s[f] or it[f]
                elif len(self._by_key) < MAX_SOURCES:
                    s = {"n": len(self._by_key) + 1, "kind": kind, "title": it["title"], "publisher": None,
                         "published_at": it["published_at"], "url": it["url"]}
                    self._by_key[it["key"]] = s
                if s:
                    seen[s["n"]] = s
            if not seen:
                return ""
            return "\n\n[Sources] After each sentence that relies on one of these sources, write its number like [1]. Use only these numbers. Do not add a separate references section." + "".join(
                f"\n[{s['n']}] " + " — ".join(x for x in (s["title"], s["url"]) if x) for s in seen.values()
            )
        except Exception:
            self._give_up()
            return ""

    def finish(self, text: Any) -> dict[str, Any] | None:
        """The event value, or None when there is nothing to tell."""
        if self._broken:
            return None
        try:
            if not isinstance(text, str) or not text.strip():
                return None
            if not self._expected and not claims_sources(text):
                return None
            return _Issued(**self._status, sources=[dict(s) for s in self._by_key.values()])
        except Exception:
            self._give_up()
            return None
