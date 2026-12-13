"""agent_tools: the plain specs and the OpenAI Agents and LangChain adapters, on a fake API."""

import asyncio
import json

import httpx
import pytest

from broods import Broods
from conftest import FakeApi, body_of, ok

EXEC_RESULT = {
    "ok": True,
    "runtime": "bash",
    "exitCode": 0,
    "stdout": "hello\n",
    "stderr": "",
    "durationMs": 4,
    "truncated": False,
    "provider": "sandbox",
}


def _file_routes(api: FakeApi) -> None:
    api.on("GET /v1/workspaces/ws/file", httpx.Response(status_code=200, content=b"notes"))
    api.on("PUT /v1/workspaces/ws/file", ok({"size": 2}))
    api.on(
        "GET /v1/workspaces/ws/files",
        ok({"files": [{"path": "docs", "name": "docs", "isFolder": True}, {"path": "a.txt", "name": "a.txt", "isFolder": False}]}),
    )
    api.on("DELETE /v1/workspaces/ws/files", ok({"deleted": 1}))
    api.on("POST /v1/sandboxes/sb/exec", ok(EXEC_RESULT))


def test_specs_run_against_the_workspace(api: FakeApi, client: Broods) -> None:
    _file_routes(api)
    tools = {spec.name: spec for spec in client.agent_tools("ws").specs}

    assert sorted(tools) == ["delete_file", "list_files", "read_file", "write_file"]
    assert tools["read_file"].run({"path": "a.txt"}) == "notes"
    assert tools["write_file"].run({"path": "b.txt", "content": "hi"}) == "Wrote 2 bytes to b.txt"
    assert api.last.content == b"hi"
    assert tools["list_files"].run({"prefix": ""}) == "docs/\na.txt"
    assert "prefix" not in api.last.url.params
    assert tools["delete_file"].run({"path": "a.txt"}) == "Deleted 1 entries at a.txt"
    assert tools["read_file"].parameters["required"] == ["path"]


def test_run_bash_needs_a_reservation(api: FakeApi, client: Broods) -> None:
    _file_routes(api)
    with pytest.raises(ValueError, match="reservation_key"):
        client.agent_tools("ws", sandbox_id="sb")

    bash = client.agent_tools("ws", sandbox_id="sb", reservation_key="r1").specs[-1]

    assert bash.name == "run_bash"
    assert bash.run({"command": "echo hello"}) == "exit code: 0\nhello\n"
    assert body_of(api.last) == {"reservationKey": "r1", "code": "echo hello"}


def test_a_wrong_argument_type_raises(client: Broods) -> None:
    with pytest.raises(ValueError, match="`path` must be a string"):
        client.agent_tools("ws").specs[0].run({"path": 3})


def test_openai_agents_adapter(api: FakeApi, client: Broods) -> None:
    pytest.importorskip("agents")
    from agents import FunctionTool
    from agents.tool_context import ToolContext

    _file_routes(api)
    tools = client.agent_tools("ws", sandbox_id="sb", reservation_key="r1").for_openai_agents()
    read = next(tool for tool in tools if tool.name == "read_file")
    arguments = json.dumps({"path": "a.txt"})
    context = ToolContext(context=None, tool_name="read_file", tool_call_id="call_1", tool_arguments=arguments)

    assert all(isinstance(tool, FunctionTool) for tool in tools)
    assert read.params_json_schema["properties"]["path"]["type"] == "string"
    async def invoke() -> object:
        return await read.on_invoke_tool(context, arguments)

    assert asyncio.run(invoke()) == "notes"


def test_langchain_adapter(api: FakeApi, client: Broods) -> None:
    pytest.importorskip("langchain_core")
    _file_routes(api)
    tools = {tool.name: tool for tool in client.agent_tools("ws").for_langchain()}

    assert tools["read_file"].invoke({"path": "a.txt"}) == "notes"
    assert tools["write_file"].invoke({"path": "b.txt", "content": "hey"}) == "Wrote 3 bytes to b.txt"
