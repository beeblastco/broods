"""Repos, git webhooks, runners, and the account areas the TypeScript SDK has, on a fake API."""

import base64
import hashlib
from collections.abc import Callable

import httpx
import pytest

from broods import Broods
from broods.types import SkillUploadFile
from conftest import KEY, FakeApi, body_of, ok

REPO = {
    "repoId": "r1",
    "name": "app",
    "defaultBranch": "main",
    "diskId": "git-1",
    "createdAt": 1,
    "remoteUrl": "https://api.test/git/app.git",
}


def test_repos_read_and_commit_without_a_clone(api: FakeApi, client: Broods) -> None:
    api.on("POST /v1/repos", ok(REPO, status=201))
    api.on("GET /v1/repos/missing", ok({"error": "Repo not found"}, status=404))
    api.on("GET /v1/repos/app/blob", httpx.Response(status_code=200, content=b"\x00bytes"))
    api.on("GET /v1/repos/app/compare", ok({"base": "a", "head": "b", "mergeBase": None, "ahead": 1, "behind": 0, "files": []}))
    api.on("POST /v1/repos/app/commits", ok({"commit": "c1", "parent": None, "branch": "main"}, status=201))
    api.on("DELETE /v1/repos/app", ok({"deleted": ["r1", "r2"]}))

    assert client.create_repo(name="app")["remoteUrl"].endswith("app.git")
    assert body_of(api.last) == {"name": "app"}
    assert client.get_repo("missing") is None
    assert client.read_repo_file("app", "bin/a b", ref="dev", lfs=True) == b"\x00bytes"
    assert api.last.url.params == httpx.QueryParams({"ref": "dev", "lfs": "resolve", "path": "bin/a b"})
    assert client.compare_repo("app", "a", "b", patch=True)["mergeBase"] is None
    assert api.last.url.params == httpx.QueryParams({"base": "a", "head": "b", "patch": "1"})
    commit = client.commit_repo(
        "app",
        branch="main",
        message="first",
        author={"name": "Bot", "email": "bot@example.com"},
        files=[{"path": "a.txt", "content": "hi"}, {"path": "old.txt", "delete": True}],
        expected_head="0" * 40,
    )
    assert commit["commit"] == "c1"
    assert body_of(api.last) == {
        "branch": "main",
        "message": "first",
        "author": {"name": "Bot", "email": "bot@example.com"},
        "files": [{"path": "a.txt", "content": "hi"}, {"path": "old.txt", "delete": True}],
        "expectedHead": "0" * 40,
    }
    deleted = client.delete_repo("app", cascade=True)
    assert deleted is not None and deleted["deleted"] == ["r1", "r2"]
    assert api.last.url.query == b"cascade=1"


def test_repo_tokens_webhooks_and_runners(api: FakeApi, client: Broods) -> None:
    api.on("POST /v1/repos/app/tokens", ok({"tokenId": "t1", "token": "brt_x", "write": True}, status=201))
    api.on("DELETE /v1/repos/app/tokens/t9", ok({"error": "gone"}, status=404))
    api.on("POST /v1/git/webhooks", ok({"webhookId": "w1", "url": "https://hook.test", "createdAt": 1, "secret": "s"}))
    api.on("DELETE /v1/git/webhooks/w1", ok({"deleted": True}))
    api.on("DELETE /v1/git/webhooks/w2", ok({"error": "gone"}, status=404))
    api.on("POST /v1/account/github/runners", ok({"label": "broods", "sandboxId": "sb", "accountId": "acc", "createdAt": 1}))
    api.on("DELETE /v1/account/github/runners", ok({"removed": True}))

    assert client.create_repo_token("app", write=True, ttl_seconds=600)["token"] == "brt_x"
    assert body_of(api.last) == {"write": True, "ttlSeconds": 600}
    assert client.revoke_repo_token("app", "t9") is None
    assert client.create_git_webhook(url="https://hook.test", repos=["app"])["secret"] == "s"
    assert body_of(api.last) == {"url": "https://hook.test", "repos": ["app"]}
    assert client.delete_git_webhook("w1") is True
    assert client.delete_git_webhook("w2") is False
    assert client.add_github_runner("broods", sandbox_id="sb")["label"] == "broods"
    assert body_of(api.last) == {"label": "broods", "sandbox": "sb"}
    assert client.remove_github_runner("broods") is True
    assert body_of(api.last) == {"label": "broods"}


# Each CRUD area answers its list under its own key, None on a missing row and False on a missing delete.
CRUD: list[tuple[str, str, Callable[[Broods], object], Callable[[Broods], object], Callable[[Broods], object]]] = [
    ("/v1/crons", "crons", lambda c: c.list_crons(), lambda c: c.get_cron("x"), lambda c: c.delete_cron("x")),
    (
        "/v1/policies",
        "policies",
        lambda c: c.list_policies(),
        lambda c: c.get_policy("x"),
        lambda c: c.delete_policy("x"),
    ),
    ("/v1/roles", "roles", lambda c: c.list_roles(), lambda c: c.get_role("x"), lambda c: c.delete_role("x")),
    (
        "/v1/channels",
        "channels",
        lambda c: c.list_channels(),
        lambda c: c.get_channel("x"),
        lambda c: c.delete_channel("x"),
    ),
    ("/v1/skills", "skills", lambda c: c.list_skills(), lambda c: c.get_skill("x"), lambda c: c.delete_skill("x")),
    ("/v1/mcp", "servers", lambda c: c.list_mcp(project="p", stage="s"), lambda c: c.get_mcp("x"), lambda c: c.delete_mcp("x")),
    ("/v1/env", "env", lambda c: c.list_env_vars(), lambda c: None, lambda c: c.delete_env_var("x")),
    ("/v1/machines", "machines", lambda c: c.list_machines(), lambda c: None, lambda c: c.revoke_machine("x")),
    (
        "/v1/account/connections",
        "connections",
        lambda c: c.list_connections(),
        lambda c: c.get_connection("x"),
        lambda c: c.disconnect("x"),
    ),
]


@pytest.mark.parametrize(("path", "key", "list_all", "get_one", "delete_one"), CRUD)
def test_crud_areas(
    api: FakeApi,
    client: Broods,
    path: str,
    key: str,
    list_all: Callable[[Broods], object],
    get_one: Callable[[Broods], object],
    delete_one: Callable[[Broods], object],
) -> None:
    api.on(f"GET {path}", ok({key: [{"id": 1}]}))
    api.on(f"GET {path}/x", ok({"error": "gone"}, status=404))
    api.on(f"DELETE {path}/x", ok({"error": "gone"}, status=404))

    assert list_all(client) == [{"id": 1}]
    assert get_one(client) is None
    assert delete_one(client) is False


def test_creates_send_the_api_keys(api: FakeApi, client: Broods) -> None:
    api.on("POST /v1/crons", ok({"cronId": "c1"}, status=201))
    api.on("POST /v1/channels", ok({"channelId": "ch1"}, status=201))
    api.on("POST /v1/roles", ok({"roleId": "role1"}, status=201))
    api.on("PUT /v1/env/API_TOKEN", ok({"name": "API_TOKEN"}))
    api.on("PUT /v1/machines/sb", ok({"sandboxId": "sb"}))
    api.on("POST /v1/mcp", ok({"serverId": "m1"}, status=201))

    client.create_cron(name="daily", agent_id="a1", schedule_expression="cron(0 9 * * ? *)", input="Report.")
    assert body_of(api.last) == {
        "name": "daily",
        "agentId": "a1",
        "scheduleExpression": "cron(0 9 * * ? *)",
        "input": "Report.",
    }
    client.create_channel(platform="slack", external_id="C1", name="ops", config={"agentBindings": []})
    assert body_of(api.last) == {"platform": "slack", "externalId": "C1", "name": "ops", "config": {"agentBindings": []}}
    client.create_role(name="reader", policy={"version": 1, "rules": []}, project_id="p1")
    assert body_of(api.last) == {"name": "reader", "policy": {"version": 1, "rules": []}, "projectId": "p1"}
    client.set_env_var("API_TOKEN", "secret")
    assert body_of(api.last) == {"value": "secret"}
    client.register_machine("sb", "ssh-ed25519 AAAA", rotate=True)
    assert body_of(api.last) == {"publicKey": "ssh-ed25519 AAAA", "rotate": True}
    client.create_mcp(project="p", stage="s", server={"name": "docs", "url": "https://mcp.test"})
    assert api.last.url.params == httpx.QueryParams({"project": "p", "stage": "s"})


def test_mcp_bundle_upload_keeps_the_key_at_home(api: FakeApi, client: Broods) -> None:
    api.on("POST /v1/mcp/uploads", ok({"uploadUrl": "https://storage.test/upload?token=1"}))
    api.on("POST /upload", ok({"storageId": "st1"}))

    stored = client.upload_mcp_bundle("export default {}")

    assert stored == {"bundleStorageId": "st1", "sha256": hashlib.sha256(b"export default {}").hexdigest()}
    assert api.requests[0].headers["authorization"] == f"Bearer {KEY}"
    assert "authorization" not in api.last.headers
    assert api.last.headers["content-type"] == "application/javascript"


def test_workspace_exec_waits_past_the_command(api: FakeApi, client: Broods) -> None:
    api.on("POST /v1/exec", ok({"ok": True, "exitCode": 0, "stdout": "hi\n"}))

    client.exec_workspace("ws", "echo hi", read_only=True, timeout_seconds=600)
    assert body_of(api.last) == {"command": "echo hi", "workspace": "ws", "readOnly": True, "timeoutSeconds": 600}
    assert api.last.extensions["timeout"]["read"] == 720
    client.exec_workspaces("ls", {"a": "ws1", "b": {"workspace": "ws2", "readOnly": True}})
    assert body_of(api.last) == {"command": "ls", "workspaces": {"a": "ws1", "b": {"workspace": "ws2", "readOnly": True}}}


def test_read_audit_summarises_the_newest_rows(api: FakeApi, client: Broods) -> None:
    rows = [
        {"seq": 1, "at": 0, "action": "agent.created", "actor": {"kind": "apiAccountSecret"}, "resource": {"id": "a1"}},
        {"seq": 2, "at": 1000, "action": "agent.updated", "actor": {"agentId": "a1"}, "summary": "changed"},
        {"seq": 3, "at": 2000, "action": "agent.created", "resource": {"name": "other"}},
    ]

    def page(request: httpx.Request) -> httpx.Response:
        if request.url.params.get("limit") == "1":
            return ok({"events": rows[-1:], "nextSince": 3, "head": {"seq": 3, "hash": "h"}})

        return ok({"events": rows, "nextSince": 3, "head": {"seq": 3, "hash": "h"}})

    api.on("GET /v1/audit", page)

    summary = client.read_audit(agent_id="a1")

    assert summary["scanned"] == "newest 3 of 3 events"
    assert summary["matched"] == 2
    assert [event["action"] for event in summary["events"]] == ["agent.updated", "agent.created"]
    assert summary["events"][0] == {
        "at": "1970-01-01T00:00:01.000Z",
        "action": "agent.updated",
        "actor": "a1",
        "resource": None,
        "summary": "changed",
        "traceId": None,
    }


def test_skill_upload_and_account_basics(api: FakeApi, client: Broods) -> None:
    files: list[SkillUploadFile] = [{"path": "SKILL.md", "contentBase64": base64.b64encode(b"# Skill").decode()}]
    api.on("PUT /v1/skills/notes", ok({"path": "notes", "name": "notes", "description": "d"}))
    api.on("DELETE /v1/account", ok({"error": "gone"}, status=404))
    api.on("POST /v1/account/assume-role", ok({"token": "rs_1", "expiresAt": "t"}))

    assert client.upload_skill("notes", {"source": "files", "files": files})["name"] == "notes"
    assert client.delete_account() == {"deleted": False}
    assert client.assume_role("role1", ttl_seconds=60)["token"] == "rs_1"
    assert body_of(api.last) == {"roleId": "role1", "ttlSeconds": 60}
    assert client.webhook_url("acc 1", "slack") == "https://api.test/v1/webhooks/acc%201/slack"


def test_search_workspace(api: FakeApi, client: Broods) -> None:
    hit = {"path": "docs/a.md", "line": 3, "text": "zebras"}
    index = {"folders": ["docs"], "vectors": False, "files": 1, "upToDate": True}
    api.on("GET /v1/workspaces/ws1/search", ok({"results": [hit], "index": index}))

    found = client.search_workspace("ws1", "striped horses", mode="vector", folder="docs", limit=5)

    assert found["results"][0]["path"] == "docs/a.md"
    assert api.last.url.query == b"query=striped+horses&mode=vector&folder=docs&limit=5"


def test_grep_immutable_and_mount_token_rules(api: FakeApi, client: Broods) -> None:
    grep = {"matches": [{"path": "src/a.ts", "line": 1, "text": "answer"}], "stoppedReason": "completed"}
    api.on("POST /v1/workspaces/ws/grep", ok({**grep, "filesScanned": 1, "filesSkipped": 0, "durationMs": 2}))
    api.on("PUT /v1/workspaces/ws/immutable", ok({"immutable": True}))
    api.on("POST /v1/workspaces/ws/mount-tokens", ok({"tokenId": "t", "token": "x", "once": True}, status=201))

    found = client.grep_workspace("ws", "answer", directory="src", ignore_case=True, globs=["*.ts"], context_after=2)
    assert found["matches"][0]["path"] == "src/a.ts"
    assert body_of(api.last) == {
        "pattern": "answer",
        "directory": "src",
        "ignoreCase": True,
        "globs": ["*.ts"],
        "contextAfter": 2,
    }
    assert client.set_workspace_immutable("ws", True) is True
    assert body_of(api.last) == {"immutable": True}
    client.create_workspace_mount_token("ws", once=True, allowed_ips=["10.0.0.0/8"])
    assert body_of(api.last) == {"once": True, "allowedIps": ["10.0.0.0/8"]}


def test_sandbox_lifecycle_and_file_transfer(api: FakeApi, client: Broods) -> None:
    api.on("POST /v1/sandboxes/sb/stop", ok({"status": "stopped"}))
    api.on("POST /v1/sandboxes/sb/start", ok({"status": "running"}))
    api.on("POST /v1/sandboxes/sb/fork", ok({"status": "running", "reservationKey": "copy", "externalId": "e"}))
    api.on("POST /v1/sandboxes/sb/timeout", ok({"idleTimeoutSeconds": 600}))
    api.on("POST /v1/sandboxes/sb/network", ok({"network": {"mode": "deny-all"}}))
    api.on("PUT /v1/sandboxes/sb/files", ok({"path": "/tmp/a", "bytes": 3}))
    api.on(
        "GET /v1/sandboxes/sb/files",
        httpx.Response(status_code=200, content=b"\x00ab"),
        ok({"error": "not found"}, status=404),
    )

    assert client.stop_sandbox("sb", "k")["status"] == "stopped"
    assert client.start_sandbox("sb", "k")["status"] == "running"
    assert client.fork_sandbox("sb", "k", fork_key="copy")["reservationKey"] == "copy"
    assert body_of(api.last) == {"reservationKey": "k", "forkKey": "copy"}
    assert client.reset_sandbox_timeout("sb", "k")["idleTimeoutSeconds"] == 600
    network = client.apply_sandbox_network("sb", "k")["network"]
    assert network is not None and network["mode"] == "deny-all"
    assert client.upload_sandbox_file("sb", "k", "/tmp/a", b"\x00ab") == {"path": "/tmp/a", "bytes": 3}
    assert api.last.content == b"\x00ab"
    assert api.last.url.params == httpx.QueryParams({"reservationKey": "k", "path": "/tmp/a"})
    assert client.download_sandbox_file("sb", "k", "/tmp/a") == b"\x00ab"
    assert client.download_sandbox_file("sb", "k", "/nope") is None
