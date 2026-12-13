"""Logs, traces and runs read over a stage's observability WebSocket, and the summaries both clients return."""

import asyncio
import json
from collections.abc import Generator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, cast
from urllib.parse import quote

from websockets.asyncio.client import connect as connect_async
from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.sync.client import connect as connect_sync
from websockets.typing import Subprotocol

from broods._errors import BroodsApiError, BroodsTimeoutError
from broods.types import (
    AuditEventSummary,
    AuditHead,
    AuditPage,
    AuditSummary,
    HistoryRange,
    JsonObject,
    LogLine,
    LogPage,
    RunList,
    RunSummary,
    TraceStep,
)

AUDIT_SCAN = 500
MAX_BACKFILL = 500
READY_TIMEOUT = 15.0
# A history read may scan Loki or Tempo for a while; each piece that arrives restarts it.
HISTORY_TIMEOUT = 45.0

_PREVIEW_CHARS = 300
_TOOL_PAYLOAD_CHARS = 1_000
_ROOT_KINDS = frozenset({"task", "cron", "subtask"})


# What one history read collected: the rows, where the next page ends, and why rows may be missing.
@dataclass
class Backfill:
    """The rows of one history read."""

    rows: list[JsonObject] = field(default_factory=lambda: [])
    next_to: int | None = None
    error: str | None = None
    agent_id: str | None = None


# Both transports feed each frame here; `feed` returns the result once the last piece arrives.
class _Reader:
    """Folds the gateway's frames into one Backfill."""

    def __init__(self, *, message: JsonObject, stream: str) -> None:
        """Expect the backfill of `stream` that `message` asked for."""
        self._message = message
        self._stream = stream
        self._result = Backfill()
        self.timeout = READY_TIMEOUT

    def feed(self, data: str | bytes) -> Backfill | None:
        """Take one frame; the finished result, or None while more is coming."""
        try:
            frame: dict[str, Any] = json.loads(data)
        except ValueError:
            return None
        kind = frame.get("type")
        if kind == "error":
            raise BroodsApiError(prefix="Observability gateway error:", status=200, body=str(frame.get("error")))
        if kind == "ready":
            self._result.agent_id = frame.get("agentId")
            self.timeout = HISTORY_TIMEOUT
            return None
        if kind != "backfill" or frame.get("stream") != self._stream:
            return None
        self.timeout = HISTORY_TIMEOUT
        self._result.rows.extend(frame.get("entries") or [])
        if frame.get("more"):
            return None
        self._result.error = frame.get("error") or self._range_error(frame=frame)
        self._result.next_to = None if self._result.error else frame.get("nextTo")

        return self._result

    def _range_error(self, *, frame: dict[str, Any]) -> str | None:
        expected = self._message.get("range")
        if expected is None or frame.get("range") == expected:
            return None

        return "This gateway does not support bounded history. Update the gateway before reading pages."


def socket_url(*, base_url: str, project: str, stage: str) -> str:
    """The stage's observability WebSocket URL."""
    scheme, rest = base_url.split("://", 1)
    ws = "wss" if scheme == "https" else "ws"

    return f"{ws}://{rest}/v1/projects/{quote(project, safe='')}/stages/{quote(stage, safe='')}/observability/ws"


def read_sync(*, url: str, token: str, message: JsonObject, stream: str) -> Backfill:
    """One history read on a blocking socket."""
    reader = _Reader(message=message, stream=stream)
    with _mapped(url=url):
        with connect_sync(url, subprotocols=_subprotocols(token=token), open_timeout=READY_TIMEOUT) as socket:
            socket.send(json.dumps(message))
            while True:
                try:
                    done = reader.feed(socket.recv(timeout=reader.timeout))
                except TimeoutError as error:
                    raise BroodsTimeoutError(_silent(reader=reader)) from error
                if done is not None:
                    return done


async def read_async(*, url: str, token: str, message: JsonObject, stream: str) -> Backfill:
    """One history read on an asyncio socket."""
    reader = _Reader(message=message, stream=stream)
    with _mapped(url=url):
        async with connect_async(url, subprotocols=_subprotocols(token=token), open_timeout=READY_TIMEOUT) as socket:
            await socket.send(json.dumps(message))
            while True:
                try:
                    done = reader.feed(await asyncio.wait_for(socket.recv(), timeout=reader.timeout))
                except TimeoutError as error:
                    raise BroodsTimeoutError(_silent(reader=reader)) from error
                if done is not None:
                    return done


def logs_message(
    *, limit: int, level: str, sandbox_id: str | None, range: HistoryRange | None
) -> JsonObject:
    """The subscribe frame for one page of log history."""
    message: JsonObject = {"type": "subscribe", "stream": "logs", "backfill": limit, "historyOnly": True}
    message["minLevel"] = level
    if range is not None:
        message["range"] = {"from": range["from"], "to": range["to"]}
    if sandbox_id:
        message["sandboxId"] = sandbox_id

    return message


def spans_message(*, limit: int, agent_id: str | None, range: HistoryRange | None) -> JsonObject:
    """The subscribe frame for the latest traces' spans."""
    message: JsonObject = {"type": "subscribe", "stream": "traces", "backfill": limit, "historyOnly": True}
    if agent_id:
        message["agentId"] = agent_id
    if range is not None:
        message["range"] = {"from": range["from"], "to": range["to"]}

    return message


def trace_message(*, trace_id: str) -> JsonObject:
    """The frame that fetches one trace's spans."""
    return {"type": "fetchTrace", "traceId": trace_id}


def audit_summary(
    *, page: AuditPage, newest: AuditHead | None, since: int, action: str | None, agent_id: str | None, limit: int
) -> AuditSummary:
    """Newest first and filtered, without the hash chain, saying how much of the ledger it looked at."""
    rows = page["events"]
    matches = [row for row in reversed(rows) if _audit_match(row=row, agent_id=agent_id, action=action)]
    events: list[AuditEventSummary] = []
    for row in matches[:limit]:
        actor, resource = _object(row.get("actor")), _object(row.get("resource"))
        events.append(
            {
                "at": _iso(row.get("at")),
                "action": str(row.get("action")),
                "actor": _text(actor.get("agentId")) or _text(actor.get("kind")),
                "resource": _text(resource.get("name")) or _text(resource.get("id")) or _text(resource.get("kind")),
                "summary": _text(row.get("summary")),
                "traceId": _text(row.get("traceId")),
            }
        )
    older = "; older ones not checked" if since > 0 else ""
    scanned = f"newest {len(rows)} of {newest['seq'] if newest else 0} events{older}"

    return {"scanned": scanned, "matched": len(matches), "events": events}


def log_lines(*, read: Backfill) -> list[LogLine]:
    """The lines of a log read; a failed read raises."""
    _raise(read=read)

    return [_log_line(entry) for entry in read.rows]


def log_page(*, read: Backfill) -> LogPage:
    """One page of a log read, with why rows may be missing."""
    page: LogPage = {"logs": [_log_line(entry) for entry in read.rows]}
    if read.next_to is not None:
        page["nextTo"] = read.next_to
    if read.error:
        page["incomplete"] = read.error

    return page


def run_list(*, read: Backfill, agent_id: str | None, status: str | None, limit: int) -> RunList:
    """One line per run, from its root span, newest first."""
    roots = [
        span
        for span in read.rows
        if span.get("kind") in _ROOT_KINDS
        and (not agent_id or span.get("agentId") == agent_id)
        and (not status or span.get("status") == status)
    ]
    roots.sort(key=_start, reverse=True)
    runs: RunList = {"runs": [_run_summary(span) for span in roots[:limit]]}
    if read.next_to is not None:
        runs["nextTo"] = read.next_to
    if read.error:
        runs["incomplete"] = read.error

    return runs


def runs_backfill(*, limit: int, status: str | None, range: HistoryRange | None) -> int:
    """How many traces to read: a status filter with no range looks as far back as allowed."""
    return MAX_BACKFILL if status and range is None else min(MAX_BACKFILL, limit)


def trace_steps(*, read: Backfill) -> list[TraceStep]:
    """Every model step and tool call in order, with payloads cut to what a reader can use; a failed read raises."""
    _raise(read=read)
    steps: list[TraceStep] = []
    for span in sorted(read.rows, key=_start):
        attributes = _object(span.get("attributes"))
        tool = attributes.get("tool.name")
        output = attributes.get("tool.output", attributes.get("model.response"))
        steps.append(
            {
                "at": _iso(span.get("startTimeMs")),
                "kind": str(span.get("kind")),
                "status": str(span.get("status")),
                "durationMs": _number(span.get("durationMs")) or 0,
                "name": tool if isinstance(tool, str) else str(span.get("name")),
                "error": _text(span.get("error")),
                "input": _preview(attributes.get("tool.input"), limit=_TOOL_PAYLOAD_CHARS),
                "output": _preview(output, limit=_TOOL_PAYLOAD_CHARS),
                "inputTokens": _number(attributes.get("model.input_tokens")),
                "outputTokens": _number(attributes.get("model.output_tokens")),
                "finish": _text(attributes.get("model.finish_reason")),
            }
        )

    return steps


def _log_line(entry: JsonObject) -> LogLine:
    return {
        "at": _iso(entry.get("ts")),
        "level": str(entry.get("level")),
        "message": str(entry.get("message")),
        "event": str(entry.get("eventType")),
        "traceId": _text(entry.get("traceId")),
        "agentId": _text(entry.get("agentId")),
    }


def _run_summary(span: JsonObject) -> RunSummary:
    attributes = _object(span.get("attributes"))

    return {
        "traceId": str(span.get("traceId")),
        "at": _iso(span.get("startTimeMs")),
        "status": str(span.get("status")),
        "durationMs": _number(span.get("durationMs")) or 0,
        "agentId": _text(span.get("agentId")),
        "conversation": _text(span.get("conversationKey")),
        "schedule": _text(attributes.get("cron.name")),
        "input": _preview(attributes.get("task.input"), limit=_PREVIEW_CHARS),
        "error": _text(span.get("error")),
        "steps": _number(attributes.get("agent.step_count")),
        "toolCalls": _number(attributes.get("agent.tool_call_count")),
        "inputTokens": _number(attributes.get("usage.input_tokens")),
        "outputTokens": _number(attributes.get("usage.output_tokens")),
    }


def _audit_match(*, row: JsonObject, agent_id: str | None, action: str | None) -> bool:
    resource_id = _text(_object(row.get("resource")).get("id")) or ""
    by_agent = (
        not agent_id
        or _object(row.get("actor")).get("agentId") == agent_id
        or resource_id == agent_id
        or f":agent:{agent_id}:" in resource_id
    )

    return by_agent and (not action or row.get("action") == action)


def _iso(value: object) -> str:
    millis = value if isinstance(value, (int, float)) else 0
    moment = datetime.fromtimestamp(millis / 1000, tz=timezone.utc)

    return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")


@contextmanager
def _mapped(*, url: str) -> Generator[None]:
    try:
        yield
    except InvalidStatus as error:
        response = error.response
        body = response.body.decode(errors="replace") if response.body else ""
        prefix = f"Observability WebSocket {url} refused with {response.status_code}:"
        raise BroodsApiError(prefix=prefix, status=response.status_code, body=body) from error
    except ConnectionClosed as error:
        reason = error.rcvd.reason if error.rcvd and error.rcvd.reason else "closed"
        raise BroodsApiError(prefix="Observability WebSocket closed:", status=200, body=reason) from error


def _number(value: object) -> float | None:
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _object(value: object) -> dict[str, Any]:
    return cast(dict[str, Any], value) if isinstance(value, dict) else {}


def _preview(value: object, *, limit: int) -> str | None:
    shown = _text(value)
    if not shown:
        return None

    return f"{shown[:limit]}… [{len(shown)} chars]" if len(shown) > limit else shown


def _raise(*, read: Backfill) -> None:
    if read.error:
        raise BroodsApiError(prefix="Observability history failed:", status=200, body=read.error)


def _silent(*, reader: _Reader) -> str:
    return f"The observability gateway did not answer within {reader.timeout:g} s."


def _start(span: JsonObject) -> float:
    return _number(span.get("startTimeMs")) or 0


def _subprotocols(*, token: str) -> list[Subprotocol]:
    # The credential rides in Sec-WebSocket-Protocol, never the URL, so it stays out of access logs.
    return [Subprotocol("broods.v1"), Subprotocol(f"broods.token.{token}")]


def _text(value: object) -> str | None:
    if isinstance(value, str):
        return value

    return None if value is None else json.dumps(value)

