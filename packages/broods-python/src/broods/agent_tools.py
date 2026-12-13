"""Workspace file tools, and a bash tool on a sandbox, for agent frameworks."""

import asyncio
import json
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING

from broods.types import JsonObject

if TYPE_CHECKING:
    from agents import FunctionTool
    from agents.tool_context import ToolContext
    from langchain_core.tools import StructuredTool

    from broods.client import Broods

_LIST_LIMIT = 1000


# One tool in a framework-neutral form; `AgentTools` turns these into each framework's tools.
@dataclass(frozen=True)
class ToolSpec:
    """A tool's name, what it does, a JSON schema for its arguments and the function that runs it."""

    name: str
    description: str
    parameters: JsonObject
    run: Callable[[Mapping[str, object]], str]


# Returned by `Broods.agent_tools`; hand `specs` to any framework, or use an adapter below.
@dataclass(frozen=True)
class AgentTools:
    """The tools for one workspace, with adapters for OpenAI Agents and LangChain."""

    specs: tuple[ToolSpec, ...]

    def for_langchain(self) -> "list[StructuredTool]":
        """LangChain tools. Needs the `langchain` extra."""
        # Lazy: langchain-core is an optional extra.
        from langchain_core.tools import StructuredTool

        return [
            StructuredTool(
                name=spec.name,
                description=spec.description,
                args_schema=spec.parameters,
                func=_keywords(spec=spec),
            )
            for spec in self.specs
        ]

    def for_openai_agents(self) -> "list[FunctionTool]":
        """OpenAI Agents SDK tools. Needs the `openai-agents` extra."""
        # Lazy: openai-agents is an optional extra.
        from agents import FunctionTool

        return [
            FunctionTool(
                name=spec.name,
                description=spec.description,
                params_json_schema=spec.parameters,
                on_invoke_tool=_invoker(spec=spec),
            )
            for spec in self.specs
        ]


# Called by `Broods.agent_tools`.
def build_agent_tools(
    *,
    client: "Broods",
    workspace_id: str,
    sandbox_id: str | None,
    reservation_key: str | None,
) -> AgentTools:
    """Build the file tools, plus `run_bash` when both sandbox values are given."""
    if (sandbox_id is None) != (reservation_key is None):
        raise ValueError("run_bash needs both sandbox_id and reservation_key.")

    def read_file(args: Mapping[str, object]) -> str:
        path = _text(args=args, key="path")
        content = client.read_workspace_file(workspace_id, path)

        return f"No file at {path}" if content is None else content.decode(errors="replace")

    def write_file(args: Mapping[str, object]) -> str:
        path = _text(args=args, key="path")
        content = _text(args=args, key="content")
        client.write_workspace_file(workspace_id, path, content)

        return f"Wrote {len(content.encode())} bytes to {path}"

    def list_files(args: Mapping[str, object]) -> str:
        prefix = _text(args=args, key="prefix")
        page = client.list_workspace_files_page(workspace_id, prefix=prefix or None, limit=_LIST_LIMIT)
        lines = [entry["path"] + ("/" if entry["isFolder"] else "") for entry in page["files"]]
        if "nextCursor" in page:
            lines.append(f"(stopped at {_LIST_LIMIT} entries; list a narrower prefix)")

        return "\n".join(lines) or "No files"

    def delete_file(args: Mapping[str, object]) -> str:
        path = _text(args=args, key="path")

        return f"Deleted {client.delete_workspace_file(workspace_id, path)} entries at {path}"

    specs = [
        ToolSpec(
            name="read_file",
            description="Read a text file from the workspace.",
            parameters=_schema(fields={"path": "Path of the file in the workspace."}),
            run=read_file,
        ),
        ToolSpec(
            name="write_file",
            description="Write a text file to the workspace, replacing it if it exists.",
            parameters=_schema(fields={"path": "Path of the file in the workspace.", "content": "The whole file."}),
            run=write_file,
        ),
        ToolSpec(
            name="list_files",
            description="List files and folders in the workspace under a prefix. Folders end in /.",
            parameters=_schema(fields={"prefix": "Folder to list, such as notes/. Empty for everything."}),
            run=list_files,
        ),
        ToolSpec(
            name="delete_file",
            description="Delete a file or folder from the workspace.",
            parameters=_schema(fields={"path": "Path of the file or folder in the workspace."}),
            run=delete_file,
        ),
    ]
    if sandbox_id is not None and reservation_key is not None:
        specs.append(_run_bash(client=client, sandbox_id=sandbox_id, reservation_key=reservation_key))

    return AgentTools(specs=tuple(specs))


def _invoker(*, spec: ToolSpec) -> "Callable[[ToolContext[object], str], Awaitable[str]]":
    # The client is sync, so the call runs on a worker thread to keep the agent's loop free.
    async def invoke(_context: "ToolContext[object]", arguments: str) -> str:
        return await asyncio.to_thread(spec.run, json.loads(arguments or "{}"))

    return invoke


def _keywords(*, spec: ToolSpec) -> Callable[..., str]:
    def run(**kwargs: object) -> str:
        return spec.run(kwargs)

    return run


def _run_bash(*, client: "Broods", sandbox_id: str, reservation_key: str) -> ToolSpec:
    def run_bash(args: Mapping[str, object]) -> str:
        result = client.exec_sandbox(sandbox_id, reservation_key, _text(args=args, key="command"))
        parts = [f"exit code: {result['exitCode']}", result["stdout"], result["stderr"]]
        if result["truncated"]:
            parts.append("(output truncated)")

        return "\n".join(part for part in parts if part)

    return ToolSpec(
        name="run_bash",
        description="Run a bash command in the sandbox and return its exit code, stdout and stderr.",
        parameters=_schema(fields={"command": "The bash command to run."}),
        run=run_bash,
    )


def _schema(*, fields: Mapping[str, str]) -> JsonObject:
    return {
        "type": "object",
        "properties": {name: {"type": "string", "description": text} for name, text in fields.items()},
        "required": list(fields),
        "additionalProperties": False,
    }


def _text(*, args: Mapping[str, object], key: str) -> str:
    value = args.get(key, "")
    if not isinstance(value, str):
        raise ValueError(f"`{key}` must be a string.")

    return value
