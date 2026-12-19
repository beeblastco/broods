"""Async client: the paths it does not share with the sync client (send, retry, stream, poll)."""

import asyncio

import httpx
import pytest

from broods import AsyncBroods, BroodsApiError, BroodsTimeoutError
from conftest import BASE_URL, KEY, FakeApi, body_of, ok


def test_files_and_checkpoints(api: FakeApi, async_client: AsyncBroods) -> None:
    api.on("PUT /v1/workspaces/ws/file", ok({"size": 2}))
    api.on("GET /v1/workspaces/ws/file", httpx.Response(status_code=200, content=b"hi"))
    api.on("POST /v1/workspaces/ws/checkpoints", ok({"checkpoint": {"name": "cp", "createdAt": "t"}}, status=201))

    async def scenario() -> None:
        async with async_client as client:
            await client.write_workspace_file("ws", path="a.txt", content="hi")
            assert await client.read_workspace_file("ws", path="a.txt") == b"hi"
            assert (await client.create_workspace_checkpoint("ws", name="cp"))["name"] == "cp"

    asyncio.run(scenario())
    assert [request.method for request in api.requests] == ["PUT", "GET", "POST"]
    assert api.last.headers["authorization"] == f"Bearer {KEY}"


def test_retries_429_then_succeeds(api: FakeApi, async_client: AsyncBroods) -> None:
    api.on("GET /v1/sandboxes", httpx.Response(status_code=429, headers={"retry-after": "0"}), ok({"sandboxes": []}))

    assert asyncio.run(async_client.list_sandboxes()) == []
    assert len(api.requests) == 2


def test_error_mapping(api: FakeApi, async_client: AsyncBroods) -> None:
    api.on("POST /v1/agents", ok({"error": {"message": "Bad config", "code": "invalid_request"}}, status=400))

    with pytest.raises(BroodsApiError) as raised:
        asyncio.run(async_client.create_agent(name="a", config={}))
    assert (raised.value.status, raised.value.code) == (400, "invalid_request")


def test_timeout(api: FakeApi) -> None:
    def slow(request: httpx.Request) -> httpx.Response:
        api.requests.append(request)
        raise httpx.ConnectTimeout("slow", request=request)

    client = AsyncBroods(
        api_key=KEY,
        base_url=BASE_URL,
        retries=0,
        http_client=httpx.AsyncClient(transport=httpx.MockTransport(slow)),
    )

    with pytest.raises(BroodsTimeoutError):
        asyncio.run(client.list_keys())
    assert len(api.requests) == 1


def test_run_streams_and_polls(api: FakeApi, async_client: AsyncBroods) -> None:
    accepted = {"runId": "run_1", "statusUrl": f"{BASE_URL}/v1/runs/run_1", "status": "queued"}

    async def scenario() -> tuple[str, str]:
        api.on("POST /v1/runs", httpx.Response(status_code=200, text='data: {"type":"text-delta","text":"OK"}\n\n'))
        result = await async_client.run("ag", events=[{"role": "user", "content": "Hi"}])
        api.on("POST /v1/runs", ok(accepted, status=202))
        api.on("GET /v1/runs/run_1", ok({"status": "queued"}), ok({"status": "failed", "error": "no key"}))
        run = await async_client.run_async("ag", input="Hi")
        status = await async_client.wait_for_async_status(run, interval=0)

        return result["text"], status["status"]

    assert asyncio.run(scenario()) == ("OK", "failed")
    streamed = body_of(api.requests[0])
    assert str(streamed["eventId"]).startswith("py-")
    assert streamed == {
        "agentId": "ag",
        "eventId": streamed["eventId"],
        "conversationKey": streamed["eventId"],
        "events": [{"role": "user", "content": "Hi"}],
    }


def test_grep_and_sandbox_files(api: FakeApi, async_client: AsyncBroods) -> None:
    api.on("POST /v1/workspaces/ws/grep", ok({"matches": [], "stoppedReason": "completed"}))
    api.on("PUT /v1/sandboxes/sb/files", ok({"path": "/a", "bytes": 2}))
    api.on("POST /v1/sandboxes/sb/stop", ok({"status": "stopped"}))

    async def scenario() -> None:
        async with async_client as client:
            assert (await client.grep_workspace("ws", "x", recursive=False))["matches"] == []
            assert body_of(api.last) == {"pattern": "x", "recursive": False}
            assert (await client.upload_sandbox_file("sb", "k", "/a", "hi"))["bytes"] == 2
            assert (await client.stop_sandbox("sb", "k"))["status"] == "stopped"

    asyncio.run(scenario())
