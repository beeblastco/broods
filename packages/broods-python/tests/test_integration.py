"""Against a live Broods, such as `bun run local:up`. Runs only with BROODS_TEST_URL and BROODS_TEST_KEY set."""

import asyncio
import os
import uuid
from collections.abc import Iterator

import pytest

from broods import AsyncBroods, Broods, BroodsApiError
from broods.types import RepoPerson

URL = os.environ.get("BROODS_TEST_URL")
KEY = os.environ.get("BROODS_TEST_KEY")
# Without a model key the run stops at the provider call, as `local:verify` expects.
MODEL_KEY = os.environ.get("ANTHROPIC_API_KEY")
AGENT_CONFIG = {
    "model": {"provider": "anthropic", "modelId": "claude-haiku-5-5", "reasoning": "medium"},
    "provider": {"anthropic": {"apiKey": MODEL_KEY or "none"}},
    "agent": {"system": "Reply with the single word OK."},
}

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(not (URL and KEY), reason="set BROODS_TEST_URL and BROODS_TEST_KEY"),
]


@pytest.fixture
def live() -> Iterator[Broods]:
    """A sync client on the live server."""
    with Broods(api_key=KEY, base_url=URL) as client:
        yield client


@pytest.fixture
def workspace_id(live: Broods) -> Iterator[str]:
    """A fresh workspace, purged afterwards."""
    workspace = live.create_workspace(name=f"py-sdk-{uuid.uuid4().hex[:8]}")
    yield workspace["workspaceId"]
    live.delete_workspace(workspace["workspaceId"], purge=True)


def test_workspace_upload_and_read(live: Broods, workspace_id: str) -> None:
    entry = live.upload_workspace_file(workspace_id, path="notes/hello.txt", content="hello from python\n")
    live.write_workspace_file(workspace_id, path="notes/raw.bin", content=b"\x00\x01\x02")

    assert entry["path"] == "notes/hello.txt"
    assert live.read_workspace_file(workspace_id, path="notes/hello.txt") == b"hello from python\n"
    assert live.read_workspace_file(workspace_id, path="notes/raw.bin", start=1) == b"\x01\x02"
    assert live.read_workspace_file(workspace_id, path="notes/missing.txt") is None
    assert {item["path"] for item in live.list_workspace_files(workspace_id)} >= {"notes/hello.txt", "notes/raw.bin"}
    stat = live.stat_workspace_file(workspace_id, path="notes/raw.bin")
    assert stat is not None and stat["size"] == 3


def test_checkpoint_create_and_restore(live: Broods, workspace_id: str) -> None:
    live.write_workspace_file(workspace_id, path="state.txt", content="before")
    checkpoint = live.create_workspace_checkpoint(workspace_id, name="before-change")
    live.write_workspace_file(workspace_id, path="state.txt", content="after")
    live.write_workspace_file(workspace_id, path="extra.txt", content="new")

    changes = live.list_workspace_changes(workspace_id, name="before-change")
    restored = live.restore_workspace_checkpoint(workspace_id, name="before-change")

    assert checkpoint["name"] == "before-change"
    assert {(item["path"], item["change"]) for item in changes["changes"]} >= {
        ("state.txt", "changed"),
        ("extra.txt", "added"),
    }
    assert restored["restored"] == "before-change"
    assert live.read_workspace_file(workspace_id, path="state.txt") == b"before"
    assert live.read_workspace_file(workspace_id, path="extra.txt") is None
    names = [item["name"] for item in live.list_workspace_checkpoints(workspace_id)["checkpoints"]]
    assert {"before-change", restored["savedAs"]} <= set(names)


def test_run_an_agent(live: Broods) -> None:
    agent = live.create_agent(name=f"py-sdk-{uuid.uuid4().hex[:8]}", config=AGENT_CONFIG)
    try:
        accepted = live.run_async(agent["agentId"], input="Say OK.")
        status = live.wait_for_async_status(accepted, interval=0.2, timeout=120)

        assert accepted["agentId"] == agent["agentId"]
        assert status.get("agentId") == agent["agentId"]
        assert status["status"] == "completed" if MODEL_KEY else status["status"] in ("completed", "failed")
        if MODEL_KEY:
            assert live.run(agent["agentId"], input="Say OK.")["text"].strip()
        else:
            with pytest.raises(BroodsApiError, match="Agent run failed"):
                live.run(agent["agentId"], input="Say OK.")
    finally:
        assert live.delete_agent(agent["agentId"]) is True


def test_agent_tools_on_a_workspace(live: Broods, workspace_id: str) -> None:
    tools = {spec.name: spec for spec in live.agent_tools(workspace_id).specs}

    tools["write_file"].run({"path": "tool/a.txt", "content": "written by a tool"})

    assert tools["read_file"].run({"path": "tool/a.txt"}) == "written by a tool"
    assert "tool/a.txt" in tools["list_files"].run({"prefix": "tool/"})
    assert tools["delete_file"].run({"path": "tool/a.txt"}).startswith("Deleted 1")


def test_async_client_round_trip() -> None:
    async def scenario() -> bytes | None:
        async with AsyncBroods(api_key=KEY, base_url=URL) as client:
            workspace = await client.create_workspace(name=f"py-sdk-async-{uuid.uuid4().hex[:8]}")
            try:
                await client.write_workspace_file(workspace["workspaceId"], path="a.txt", content="async")
                return await client.read_workspace_file(workspace["workspaceId"], path="a.txt")
            finally:
                await client.delete_workspace(workspace["workspaceId"], purge=True)

    assert asyncio.run(scenario()) == b"async"


def test_keys_and_usage(live: Broods, workspace_id: str) -> None:
    created = live.create_key(actions=["workspaces:read"], expires_in_seconds=3600, name="py-sdk")
    try:
        assert created["token"].startswith("bask_")
        assert created["keyId"] in {key["keyId"] for key in live.list_keys()}
    finally:
        assert live.revoke_key(created["keyId"]) is True
    usage = live.read_workspace_usage(workspace_id)
    assert usage is not None and usage["workspaceId"] == workspace_id


def test_repo_commit_read_fork_and_tokens(live: Broods) -> None:
    name = f"py-sdk-{uuid.uuid4().hex[:8]}"
    repo = live.create_repo(name=name)
    try:
        author: RepoPerson = {"name": "Py SDK", "email": "py@example.com"}
        first = live.commit_repo(
            name, branch="main", message="first", author=author, files=[{"path": "a/b.txt", "content": "one\n"}]
        )
        second = live.commit_repo(
            name,
            branch="main",
            message="second",
            author=author,
            files=[{"path": "a/b.txt", "content": "two\n"}, {"path": "c.txt", "content": "Yw==", "encoding": "base64"}],
            expected_head=first["commit"],
        )
        refs = live.repo_refs(name)
        tree = live.repo_tree(name, path="a")
        log = live.repo_log(name, limit=1)
        compared = live.compare_repo(name, first["commit"], second["commit"], patch=True)
        fork = live.fork_repo(name, name=f"{name}-fork", ref=first["commit"])
        token = live.create_repo_token(name, write=True, ttl_seconds=600)

        assert repo["remoteUrl"].endswith(f"{name}.git") or name in repo["remoteUrl"]
        assert second["parent"] == first["commit"]
        assert {"name": "refs/heads/main", "sha": second["commit"]} in refs["refs"]
        assert [entry["name"] for entry in tree["entries"]] == ["b.txt"]
        assert live.read_repo_file(name, "a/b.txt") == b"two\n"
        assert live.read_repo_file(name, "a/b.txt", ref=first["commit"]) == b"one\n"
        assert live.read_repo_file(name, "missing.txt") is None
        assert [commit["message"] for commit in log["commits"]] == ["second"] and log["nextCursor"]
        assert (compared["ahead"], {file["path"] for file in compared["files"]}) == (1, {"a/b.txt", "c.txt"})
        assert "+two" in compared.get("patch", "")
        assert live.read_repo_file(fork["name"], "a/b.txt") == b"one\n"
        assert token["write"] is True and token["tokenId"] in {item["tokenId"] for item in live.list_repo_tokens(name)}
        revoked = live.revoke_repo_token(name, token["tokenId"])
        assert revoked is not None and revoked["status"] == "revoked"
    finally:
        deleted = live.delete_repo(name, cascade=True)
        assert deleted is not None and len(deleted["deleted"]) == 2
    assert live.get_repo(name) is None


def test_git_webhooks_policies_roles_and_env(live: Broods) -> None:
    suffix = uuid.uuid4().hex[:8]
    hook = live.create_git_webhook(url="https://example.com/hook")
    policy = live.create_policy(
        name=f"py-sdk-{suffix}", document={"version": 1, "rules": [{"id": "r1", "effect": "allow", "actions": ["tool.call"]}]}
    )
    role = live.create_role(
        name=f"py-sdk-{suffix}", policy={"version": 1, "rules": [{"id": "r1", "effect": "allow", "actions": ["agents:read"]}]}
    )
    env_name = f"PY_SDK_{suffix.upper()}"
    live.set_env_var(env_name, "secret")
    try:
        assert hook["secret"] and hook["webhookId"] in {item["webhookId"] for item in live.list_git_webhooks()}
        assert policy["policyId"] in {item["policyId"] for item in live.list_policies()}
        updated = live.update_role(role["roleId"], patch={"status": "disabled"})
        assert updated is not None and updated["status"] == "disabled"
        assert env_name in {item["name"] for item in live.list_env_vars()}
    finally:
        assert live.delete_git_webhook(hook["webhookId"]) is True
        assert live.delete_policy(policy["policyId"]) is True
        assert live.delete_role(role["roleId"]) is True
        assert live.delete_env_var(env_name) is True
    assert live.get_policy(policy["policyId"]) is None


def test_audit_reads_and_login_only_areas(live: Broods) -> None:
    summary = live.read_audit(limit=3)
    verified = live.verify_audit()

    assert summary["matched"] >= 1 and len(summary["events"]) <= 3
    assert verified["ok"] is True
    assert isinstance(live.list_machines(), list)
    # Logs, traces and runners need a `broods login` session; an account key is refused.
    with pytest.raises(BroodsApiError) as logs:
        live.list_runs(project="none", stage="development")
    with pytest.raises(BroodsApiError) as runners:
        live.github_runners()
    assert (logs.value.status, runners.value.status) == (403, 401)
