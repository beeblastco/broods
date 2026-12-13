"""Sync client: every resource group, retries, timeouts and error mapping on a fake API."""

import base64

import httpx
import pytest

from broods import Broods, BroodsApiError, BroodsTimeoutError
from broods.types import AccountAgent, AccountSandbox, AccountWorkspace
from conftest import BASE_URL, KEY, FakeApi, body_of, ok

WORKSPACE: AccountWorkspace = {
    "accountId": "acc",
    "workspaceId": "ws 1",
    "name": "notes",
    "config": {},
    "createdAt": "t",
    "updatedAt": "t",
}
ACCEPTED = {"runId": "run_1", "eventId": "ev", "statusUrl": f"{BASE_URL}/v1/runs/run_1", "status": "processing"}


def test_sends_the_key_and_reads_the_environment(monkeypatch: pytest.MonkeyPatch, api: FakeApi) -> None:
    monkeypatch.setenv("BROODS_ACCOUNT_SECRET", "bask_env")
    monkeypatch.setenv("BROODS_BASE_URL", "https://env.test///")
    api.on("GET /v1/account", ok({"account": {"accountId": "acc", "username": "me", "status": "active"}}))
    client = Broods(http_client=httpx.Client(transport=httpx.MockTransport(api.handle)))

    assert client.get_account()["username"] == "me"
    assert str(api.last.url) == "https://env.test/v1/account"
    assert api.last.headers["authorization"] == "Bearer bask_env"


def test_refuses_to_start_without_a_key(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("BROODS_SESSION_TOKEN", "BROODS_ACCOUNT_SECRET", "BROODS_API_KEY"):
        monkeypatch.delenv(name, raising=False)

    with pytest.raises(ValueError, match="api_key"):
        Broods()


def test_workspaces(api: FakeApi, client: Broods) -> None:
    api.on("GET /v1/workspaces", ok({"workspaces": [WORKSPACE]}))
    api.on("POST /v1/workspaces", ok(WORKSPACE, status=201))
    api.on("GET /v1/workspaces/missing", ok({"error": "gone"}, status=404))
    api.on("PATCH /v1/workspaces/ws%201", ok({**WORKSPACE, "name": "renamed"}))
    api.on("DELETE /v1/workspaces/ws%201", ok({"deleted": True}))

    assert client.list_workspaces() == [WORKSPACE]
    assert client.create_workspace(name="notes", description="mine")["workspaceId"] == "ws 1"
    assert body_of(api.last) == {"name": "notes", "description": "mine"}
    assert client.get_workspace("missing") is None
    updated = client.update_workspace("ws 1", patch={"name": "renamed", "description": None})
    assert updated is not None and updated["name"] == "renamed"
    assert body_of(api.last) == {"name": "renamed", "description": None}
    assert client.delete_workspace("ws 1", purge=True) is True
    assert api.last.url.query == b"purge=1"


def test_files(api: FakeApi, client: Broods) -> None:
    api.on("PUT /v1/workspaces/ws/file", ok({"size": 2}))
    api.on("GET /v1/workspaces/ws/file", httpx.Response(status_code=206, content=b"ell"))
    api.on("HEAD /v1/workspaces/ws/file", httpx.Response(status_code=200, headers={"content-length": "5", "etag": "v1"}))
    api.on("POST /v1/workspaces/ws/files", ok({"file": {"path": "a.txt", "name": "a.txt", "isFolder": False}}))
    api.on("GET /v1/workspaces/ws/files", ok({"files": [], "nextCursor": "c2"}))
    api.on("DELETE /v1/workspaces/ws/files", ok({"results": [{"path": "a.txt", "deleted": True}]}))
    api.on("PATCH /v1/workspaces/ws/files", ok({"renamed": 1}))
    api.on("POST /v1/workspaces/ws/download-links", ok({"downloadPath": "/v1/downloads/t", "path": "a.txt", "expiresInSeconds": 60}))

    client.write_workspace_file("ws", path="dir/a b.txt", content="hi", mode=0o644, if_match="v0")
    assert api.last.url.params["path"] == "dir/a b.txt"
    assert api.last.url.params["mode"] == "420"
    assert api.last.headers["if-match"] == "v0"
    assert api.last.content == b"hi"

    assert client.read_workspace_file("ws", path="a.txt", start=1, end=3) == b"ell"
    assert api.last.headers["range"] == "bytes=1-3"
    assert client.stat_workspace_file("ws", path="a.txt") == {"size": 5, "etag": "v1"}

    client.upload_workspace_file("ws", path="a.txt", content=b"\x00\x01", content_type="application/octet-stream")
    assert body_of(api.last) == {
        "path": "a.txt",
        "contentBase64": base64.b64encode(b"\x00\x01").decode(),
        "contentType": "application/octet-stream",
    }

    page = client.list_workspace_files_page("ws", prefix="notes/", delimiter="/", limit=10)
    assert page.get("nextCursor") == "c2"
    assert dict(api.last.url.params) == {"limit": "10", "prefix": "notes/", "delimiter": "/"}

    assert client.delete_workspace_files("ws", paths=["a.txt"]) == [{"path": "a.txt", "deleted": True}]
    assert body_of(api.last) == {"paths": ["a.txt"]}
    assert client.rename_workspace_file("ws", path="a.txt", new_path="b.txt") == 1
    assert body_of(api.last) == {"path": "a.txt", "newPath": "b.txt"}

    link = client.create_workspace_download_link("ws", path="a.txt", expires_in_seconds=60)
    assert link == {"url": f"{BASE_URL}/v1/downloads/t", "path": "a.txt", "expiresInSeconds": 60}


def test_missing_file_reads_as_none(api: FakeApi, client: Broods) -> None:
    api.on("GET /v1/workspaces/ws/file", ok({"error": {"message": "no such file", "code": "not_found"}}, status=404))
    api.on("HEAD /v1/workspaces/ws/file", httpx.Response(status_code=404))

    assert client.read_workspace_file("ws", path="nope.txt") is None
    assert client.stat_workspace_file("ws", path="nope.txt") is None


def test_checkpoints(api: FakeApi, client: Broods) -> None:
    api.on("POST /v1/workspaces/ws/checkpoints", ok({"checkpoint": {"name": "cp", "createdAt": "t"}}, status=201))
    api.on("GET /v1/workspaces/ws/checkpoints", ok({"checkpoints": [{"name": "cp", "createdAt": "t"}], "writers": 0}))
    api.on("POST /v1/workspaces/ws/checkpoints/cp/restore", ok({"restored": "cp", "savedAs": "before-restore"}))
    api.on("GET /v1/workspaces/ws/checkpoints/cp/changes", ok({"changes": [], "truncated": False}))
    api.on("POST /v1/workspaces/ws/checkpoints/cp/fork", ok({"workspace": WORKSPACE, "forkedFrom": {"workspaceId": "ws", "checkpoint": "cp"}}))
    api.on("DELETE /v1/workspaces/ws/checkpoints/cp", ok({"deleted": True}))

    assert client.create_workspace_checkpoint("ws", name="cp")["name"] == "cp"
    assert body_of(api.last) == {"name": "cp"}
    assert client.list_workspace_checkpoints("ws")["writers"] == 0
    assert client.restore_workspace_checkpoint("ws", name="cp")["savedAs"] == "before-restore"
    assert client.list_workspace_changes("ws", name="cp", to="later")["truncated"] is False
    assert api.last.url.params["to"] == "later"
    assert client.fork_workspace_checkpoint("ws", checkpoint="cp", name="copy")["forkedFrom"]["checkpoint"] == "cp"
    assert body_of(api.last) == {"name": "copy"}
    assert client.delete_workspace_checkpoint("ws", name="cp") is True


def test_sandboxes(api: FakeApi, client: Broods) -> None:
    sandbox: AccountSandbox = {"accountId": "acc", "sandboxId": "sb", "name": "box", "config": {}, "createdAt": "t", "updatedAt": "t"}
    exec_result = {
        "ok": False,
        "runtime": "bash",
        "exitCode": 1,
        "stdout": "",
        "stderr": "boom",
        "durationMs": 3,
        "truncated": False,
        "provider": "sandbox",
    }
    api.on("POST /v1/sandboxes", ok(sandbox, status=201))
    api.on("GET /v1/sandboxes", ok({"sandboxes": [sandbox], "hasMore": False}))
    api.on("GET /v1/sandbox-instances", ok({"instances": []}))
    api.on("POST /v1/sandboxes/sb/exec", ok(exec_result))
    api.on("POST /v1/sandboxes/sb/suspend", ok({"status": "suspended"}))
    api.on("DELETE /v1/sandboxes/sb", ok({"deleted": True}))

    assert client.create_sandbox(name="box", config={"provider": "sandbox"})["sandboxId"] == "sb"
    assert body_of(api.last) == {"name": "box", "config": {"provider": "sandbox"}}
    assert [entry["name"] for entry in client.list_sandboxes()] == ["box"]
    assert client.list_sandbox_instances(sandbox_id="sb", project="p", stage="s") == []
    assert dict(api.last.url.params) == {"sandboxId": "sb", "project": "p", "stage": "s"}
    assert client.exec_sandbox("sb", reservation_key="r1", code="false", timeout_seconds=5)["ok"] is False
    assert body_of(api.last) == {"reservationKey": "r1", "code": "false", "timeoutSeconds": 5}
    assert client.suspend_sandbox("sb", reservation_key="r1") == {"status": "suspended"}
    assert client.delete_sandbox("sb") is True


def test_agents(api: FakeApi, client: Broods) -> None:
    agent: AccountAgent = {
        "accountId": "acc",
        "agentId": "ag",
        "name": "helper",
        "status": "active",
        "config": {},
        "createdAt": "t",
        "updatedAt": "t",
    }
    api.on("POST /v1/agents", ok({"accountId": "acc", "agentId": "ag", "name": "helper"}, status=201))
    api.on("GET /v1/agents", ok({"agents": [agent]}))
    api.on("GET /v1/agents/ag", ok(agent))
    api.on("PATCH /v1/agents/ag", ok(agent))
    api.on("DELETE /v1/agents/ag", ok({"error": "gone"}, status=404))

    assert client.create_agent(name="helper", config={"agent": {"system": "Hi"}})["agentId"] == "ag"
    assert body_of(api.last) == {"name": "helper", "config": {"agent": {"system": "Hi"}}}
    assert client.list_agents() == [agent]
    assert client.get_agent("ag") == agent
    assert client.update_agent("ag", patch={"config": {"agent": {"system": "Bye"}}}) == agent
    assert body_of(api.last) == {"config": {"agent": {"system": "Bye"}}}
    assert client.delete_agent("ag") is False


def test_keys_and_usage(api: FakeApi, client: Broods) -> None:
    key = {
        "keyId": "k1",
        "name": "ci",
        "keyHint": "abcd",
        "actions": ["runs:create"],
        "expiresAt": None,
        "lastUsedAt": None,
        "createdAt": "t",
    }
    api.on("GET /v1/account/keys", ok({"keys": [key]}))
    api.on("POST /v1/account/keys", ok({**key, "token": "bask_new"}, status=201))
    api.on("DELETE /v1/account/keys/k1", ok({"deleted": True}))
    api.on("GET /v1/usage", ok({"workspaceId": "ws", "range": "30d", "storage": [{"at": "t", "bytes": 5}]}))

    assert client.list_keys() == [key]
    created = client.create_key(actions=["runs:create"], expires_in_seconds=60, name="ci", project="p", stage="s")
    assert created["token"] == "bask_new"
    assert body_of(api.last) == {
        "actions": ["runs:create"],
        "expiresInSeconds": 60,
        "name": "ci",
        "project": "p",
        "stage": "s",
    }
    assert client.revoke_key("k1") is True
    usage = client.read_workspace_usage("ws")
    assert usage is not None and usage["storage"][0]["bytes"] == 5
    assert dict(api.last.url.params) == {"workspaceId": "ws", "range": "30d"}
    client.read_usage(project="p", stage="s", range="1d")
    assert dict(api.last.url.params) == {"project": "p", "stage": "s", "range": "1d"}


def test_run_async_and_wait(api: FakeApi, client: Broods) -> None:
    api.on("POST /v1/runs", ok(ACCEPTED, status=202))
    api.on("GET /v1/runs/run_1", ok({"status": "processing"}), ok({"status": "completed", "agentId": "ag"}))

    accepted = client.run_async("ag", input="Say OK.", conversation_key="c1", event_id="ev")
    assert accepted["agentId"] == "ag"
    assert accepted["conversationKey"] == "c1"
    assert body_of(api.last) == {
        "agentId": "ag",
        "eventId": "ev",
        "conversationKey": "c1",
        "events": [{"role": "user", "content": [{"type": "text", "text": "Say OK."}]}],
        "background": True,
    }
    assert client.wait_for_async_status(accepted, interval=0)["status"] == "completed"
    assert [request.method for request in api.requests] == ["POST", "GET", "GET"]


def test_run_status_by_id_and_not_found(api: FakeApi, client: Broods) -> None:
    api.on("GET /v1/runs/run_2", ok({"error": "nope"}, status=404))

    assert client.get_async_status("run_2") == {"status": "not_found"}
    assert str(api.last.url) == f"{BASE_URL}/v1/runs/run_2"


def test_run_needs_exactly_one_input(client: Broods) -> None:
    with pytest.raises(ValueError, match="exactly one"):
        client.run_async("ag")


def test_run_streams_text_and_output(api: FakeApi, client: Broods) -> None:
    frames = [
        '{"type":"start"}',
        '{"type":"text-delta","text":"O"}',
        '{"type":"text-delta","text":"K"}',
        '{"type":"structured-output","output":{"answer":1}}',
    ]
    stream = "".join(f"data: {frame}\n\n" for frame in frames)
    api.on("POST /v1/runs", httpx.Response(status_code=200, text=stream, headers={"content-type": "text/event-stream"}))

    result = client.run("ag", input="Say OK.")

    assert result["text"] == "OK"
    assert result["output"] == {"answer": 1}
    assert len(result["events"]) == 4
    assert api.last.headers["accept"] == "text/event-stream"
    assert "background" not in str(body_of(api.last))


def test_run_error_frame_raises(api: FakeApi, client: Broods) -> None:
    stream = 'data: {"type":"start"}\n\ndata: {"type":"error","error":"invalid x-api-key"}\n\n'
    api.on("POST /v1/runs", httpx.Response(status_code=200, text=stream))

    with pytest.raises(BroodsApiError, match="invalid x-api-key"):
        client.run("ag", input="Hi")


def test_busy_stream_accepted_in_background_raises(api: FakeApi, client: Broods) -> None:
    api.on("POST /v1/runs", ok(ACCEPTED, status=202))

    with pytest.raises(BroodsApiError) as raised:
        client.run("ag", input="Hi")
    assert raised.value.status == 202


def test_retries_429_then_succeeds(api: FakeApi, client: Broods) -> None:
    api.on("GET /v1/agents", httpx.Response(status_code=429, headers={"retry-after": "0"}), ok({"agents": []}))

    assert client.list_agents() == []
    assert len(api.requests) == 2


def test_retries_a_post_on_503_but_not_on_502(api: FakeApi, client: Broods) -> None:
    api.on("POST /v1/agents", httpx.Response(status_code=503, headers={"retry-after": "0"}), ok({"agentId": "ag"}))
    client.create_agent(name="a", config={})
    assert len(api.requests) == 2

    api.on("POST /v1/agents", ok({"error": "bad gateway"}, status=502))
    with pytest.raises(BroodsApiError):
        client.create_agent(name="a", config={})
    assert len(api.requests) == 3


def test_gives_up_after_the_retry_budget(api: FakeApi, client: Broods) -> None:
    api.on("GET /v1/agents", httpx.Response(status_code=503, headers={"retry-after": "0"}))

    with pytest.raises(BroodsApiError) as raised:
        client.list_agents()
    assert raised.value.status == 503
    assert len(api.requests) == 3


def test_timeout_raises_after_retrying_a_get(api: FakeApi) -> None:
    def slow(request: httpx.Request) -> httpx.Response:
        api.requests.append(request)
        raise httpx.ReadTimeout("slow", request=request)

    client = Broods(api_key=KEY, base_url=BASE_URL, retries=1, http_client=httpx.Client(transport=httpx.MockTransport(slow)))

    with pytest.raises(BroodsTimeoutError, match="sent no answer"):
        client.list_agents()
    assert len(api.requests) == 2


def test_timeout_does_not_retry_a_post(api: FakeApi) -> None:
    def slow(request: httpx.Request) -> httpx.Response:
        api.requests.append(request)
        raise httpx.ReadTimeout("slow", request=request)

    client = Broods(api_key=KEY, base_url=BASE_URL, http_client=httpx.Client(transport=httpx.MockTransport(slow)))

    with pytest.raises(BroodsTimeoutError):
        client.create_agent(name="a", config={})
    assert len(api.requests) == 1


def test_timeout_is_sent_per_request(api: FakeApi) -> None:
    api.on("GET /v1/agents", ok({"agents": []}))
    client = Broods(api_key=KEY, base_url=BASE_URL, timeout=7, http_client=httpx.Client(transport=httpx.MockTransport(api.handle)))

    client.list_agents()

    assert api.last.extensions["timeout"]["read"] == 7


@pytest.mark.parametrize(
    ("body", "message", "code", "error_type"),
    [
        ('{"error":{"message":"Bad name","type":"invalid_request_error","code":"invalid_request"}}', "Bad name", "invalid_request", "invalid_request_error"),
        ('{"error":"Over budget","code":"budget_exhausted","errorType":"billing"}', "Over budget", "budget_exhausted", "billing"),
        ("upstream exploded", "upstream exploded", None, None),
        ('["not", "an", "envelope"]', '["not", "an", "envelope"]', None, None),
    ],
)
def test_error_mapping(
    api: FakeApi, client: Broods, body: str, message: str, code: str | None, error_type: str | None
) -> None:
    api.on("POST /v1/workspaces", httpx.Response(status_code=400, text=body))

    with pytest.raises(BroodsApiError) as raised:
        client.create_workspace(name="bad name")

    error = raised.value
    assert (error.status, error.message, error.code, error.type, error.body) == (400, message, code, error_type, body)
    assert str(error).startswith("POST /v1/workspaces failed with 400:")
