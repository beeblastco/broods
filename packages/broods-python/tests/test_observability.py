"""Logs, traces and runs: a session over HTTP, then one history read on a local WebSocket server."""

import asyncio
import json
import threading
from collections.abc import Iterator

import httpx
import pytest
from websockets.sync.server import Server, ServerConnection, serve
from websockets.typing import Subprotocol

from broods import AsyncBroods, Broods, BroodsApiError
from conftest import FakeApi, ok

TICKET = "obs_ticket"
SPANS = [
    {"traceId": "t1", "kind": "task", "status": "ok", "startTimeMs": 1000, "durationMs": 5, "agentId": "a1"},
    {
        "traceId": "t2",
        "name": "turn",
        "kind": "task",
        "status": "error",
        "startTimeMs": 2000,
        "durationMs": 7,
        "agentId": "a1",
        "error": "boom",
        "attributes": {"task.input": "x" * 400, "usage.input_tokens": 12},
    },
    {"traceId": "t2", "kind": "tool.call", "status": "ok", "startTimeMs": 2100, "durationMs": 1, "name": "bash"},
]


# Answers like the gateway: refuses a wrong ticket, then `ready` and the backfill the subscribe asked for.
class Gateway:
    """A fake observability gateway that records what each socket asked."""

    def __init__(self) -> None:
        """Start with no requests."""
        self.asked: list[dict[str, object]] = []
        self.paths: list[str] = []

    def handle(self, socket: ServerConnection) -> None:
        """Serve one socket."""
        request = socket.request
        assert request is not None
        self.paths.append(request.path)
        if socket.subprotocol != "broods.v1" or f"broods.token.{TICKET}" not in request.headers["Sec-WebSocket-Protocol"]:
            socket.close(code=1008, reason="bad ticket")
            return
        message = json.loads(socket.recv())
        self.asked.append(message)
        if message["type"] == "fetchTrace":
            socket.send(json.dumps({"type": "backfill", "stream": "traces", "entries": SPANS[1:]}))
            return
        socket.send(json.dumps({"type": "ready", "agentId": message.get("agentId")}))
        if message["stream"] == "logs":
            entry = {"ts": 0, "level": "WARN", "message": "slow", "eventType": "run.slow", "traceId": "t1"}
            socket.send(json.dumps({"type": "backfill", "stream": "logs", "entries": [entry], "error": "Loki is down"}))
            return
        socket.send(json.dumps({"type": "backfill", "stream": "traces", "entries": SPANS[:1], "more": True}))
        socket.send(json.dumps({"type": "backfill", "stream": "traces", "entries": SPANS[1:], "nextTo": 999}))


@pytest.fixture
def gateway() -> Iterator[tuple[Gateway, Server]]:
    """A gateway on a free local port."""
    fake = Gateway()
    server = serve(fake.handle, "127.0.0.1", 0, subprotocols=[Subprotocol("broods.v1")])
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield fake, server
    finally:
        server.shutdown()


def client_for(api: FakeApi, server: Server) -> Broods:
    """A sync client whose HTTP calls go to the fake API and whose sockets go to the fake gateway."""
    host, port = server.socket.getsockname()[:2]
    api.on("POST /v1/account/observability-session", ok({"token": TICKET, "projectSlug": "shop", "stageSlug": "dev"}))

    return Broods(
        api_key="brl_login",
        base_url=f"http://{host}:{port}",
        http_client=httpx.Client(transport=httpx.MockTransport(api.handle)),
    )


def test_list_runs_reads_root_spans_newest_first(api: FakeApi, gateway: tuple[Gateway, Server]) -> None:
    fake, server = gateway
    client = client_for(api, server)

    runs = client.list_runs(project="shop", stage="dev", agent_id="a1", limit=5)

    assert [run["traceId"] for run in runs["runs"]] == ["t2", "t1"]
    assert runs.get("nextTo") == 999
    newest = runs["runs"][0]
    assert (newest["status"], newest["error"], newest["inputTokens"]) == ("error", "boom", 12)
    assert newest["input"] is not None and newest["input"].endswith("… [400 chars]")
    assert fake.paths == ["/v1/projects/shop/stages/dev/observability/ws"]
    assert fake.asked == [{"type": "subscribe", "stream": "traces", "backfill": 5, "historyOnly": True, "agentId": "a1"}]


def test_logs_raise_on_a_failed_read_and_a_page_says_why(api: FakeApi, gateway: tuple[Gateway, Server]) -> None:
    _, server = gateway
    client = client_for(api, server)

    with pytest.raises(BroodsApiError, match="Loki is down"):
        client.read_logs(project="shop", stage="dev", level="WARN")
    page = client.read_log_page(project="shop", stage="dev", range={"from": 0, "to": 10})

    assert page.get("incomplete") == "Loki is down"
    assert page["logs"][0] == {
        "at": "1970-01-01T00:00:00.000Z",
        "level": "WARN",
        "message": "slow",
        "event": "run.slow",
        "traceId": "t1",
        "agentId": None,
    }


def test_read_trace_and_a_refused_ticket(api: FakeApi, gateway: tuple[Gateway, Server]) -> None:
    _, server = gateway
    client = client_for(api, server)

    steps = client.read_trace(project="shop", stage="dev", trace_id="t2")
    assert [step["name"] for step in steps] == ["turn", "bash"]

    api.on("POST /v1/account/observability-session", ok({"token": "forged", "projectSlug": "shop", "stageSlug": "dev"}))
    with pytest.raises(BroodsApiError, match="bad ticket"):
        client.read_trace(project="shop", stage="dev", trace_id="t2")


def test_async_client_reads_runs(api: FakeApi, gateway: tuple[Gateway, Server]) -> None:
    _, server = gateway
    host, port = server.socket.getsockname()[:2]
    api.on("POST /v1/account/observability-session", ok({"token": TICKET, "projectSlug": "shop", "stageSlug": "dev"}))

    async def scenario() -> list[str]:
        transport = httpx.MockTransport(api.handle)
        async with AsyncBroods(
            api_key="brl_login", base_url=f"http://{host}:{port}", http_client=httpx.AsyncClient(transport=transport)
        ) as client:
            runs = await client.list_runs(project="shop", stage="dev")
            return [run["traceId"] for run in runs["runs"]]

    assert asyncio.run(scenario()) == ["t2", "t1"]
