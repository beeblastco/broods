"""Against a live Broods, such as `bun run local:up`. Runs only with BROODS_TEST_URL and BROODS_TEST_KEY set."""

import asyncio
import os
import uuid
from collections.abc import Iterator

import pytest

from broods import AsyncBroods, Broods, BroodsApiError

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
