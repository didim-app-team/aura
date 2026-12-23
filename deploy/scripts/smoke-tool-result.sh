#!/usr/bin/env sh
# Did every tool call in this SSE capture succeed? The smokes copy this into their pod.
# A failed tool still ends the run normally, so TOOL_CALL_END and RUN_FINISHED say nothing about it.
# Usage: smoke-tool-result.sh <sse file>
results="$(grep -E '"TOOL_CALL_RESULT"|"tool\.finished"' "$1")"
[ -n "$results" ] || { echo "FAIL: no tool result in the stream" >&2; exit 1; }
# The result is JSON inside a JSON string, so its quotes may be escaped.
bad="$(printf '%s\n' "$results" | grep -E '\\*"ok\\*" *: *false|\\*"isError\\*" *: *true|\\*"error\\*" *: *(\\*"[^"\\]|\{)')"
[ -z "$bad" ] || { echo "FAIL: the tool returned an error:" >&2; printf '%s\n' "$bad" | cut -c1-600 >&2; exit 1; }
echo "OK_TOOL_RESULT"
