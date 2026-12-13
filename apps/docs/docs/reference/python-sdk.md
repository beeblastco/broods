---
title: Python SDK
---

# Python SDK reference

The `broods` Python package covers workspaces, files, checkpoints, sandboxes, agents, runs, keys and usage. It has the same methods as the TypeScript [`BroodsAccountClient`](sdk.md#broodsaccountclient), in snake_case, plus agent runs and file tools for OpenAI Agents and LangChain.

| Client        | Use it from                 |
| ------------- | --------------------------- |
| `Broods`      | Plain Python, scripts, jobs |
| `AsyncBroods` | `asyncio` code              |

## Install

```bash
pip install broods                     # or: uv add broods
pip install "broods[openai-agents]"    # adds the OpenAI Agents SDK adapter
pip install "broods[langchain]"        # adds the LangChain adapter
```

It needs Python 3.10 or later. Its only dependencies are `httpx` and `typing-extensions`, and it ships type hints.

## Client options

```python
from broods import Broods

client = Broods(api_key="bask_...", base_url="https://gateway.broods.app")
```

| Option        | Default                                                                                                 |
| ------------- | ------------------------------------------------------------------------------------------------------- |
| `api_key`     | `BROODS_SESSION_TOKEN`, then `BROODS_ACCOUNT_SECRET`, then `BROODS_API_KEY`                             |
| `base_url`    | `BROODS_BASE_URL`, then `https://gateway.broods.app`                                                    |
| `timeout`     | `60` seconds, applied by httpx to connecting and to each read and write                                 |
| `retries`     | `2` further tries, with backoff and jitter                                                              |
| `http_client` | A new `httpx.Client` (`httpx.AsyncClient` for `AsyncBroods`). Pass your own for proxies or a private CA |

Retries follow the TypeScript SDK. A 429 or 503 retries any method and honours `Retry-After`, up to 30 seconds. A 502, 504, network failure or timeout retries only `GET`, `HEAD`, `PUT` and `DELETE`, so a `POST` is never sent twice after its answer was lost.

The client holds a connection pool. Use it in a `with` block, or call `close()` when done.

## Workspaces

```python
workspace = client.create_workspace(name="notes")
workspace_id = workspace["workspaceId"]

client.update_workspace(workspace_id, patch={"description": "Shared notes"})
client.get_workspace(workspace_id)  # None when it does not exist
client.delete_workspace(workspace_id, purge=True)
```

Results are typed dicts with the API's own keys, such as `workspace["workspaceId"]`. The types live in `broods.types`.

## Files

```python
client.write_workspace_file(workspace_id, path="notes/todo.md", content="- ship it\n")
client.read_workspace_file(workspace_id, path="notes/todo.md")  # b"- ship it\n", or None
client.read_workspace_file(workspace_id, path="big.bin", start=0, end=1023)  # one byte range
client.list_workspace_files_page(workspace_id, prefix="notes/", delimiter="/")
client.delete_workspace_file(workspace_id, path="notes/todo.md")
```

`write_workspace_file` takes `bytes` or `str` and writes up to 64 MiB a call. `upload_workspace_file` sends a small file in one JSON call and returns its entry. `stat_workspace_file` returns the size and `etag`; pass the etag as `if_match` to write only over that version.

## Checkpoints

```python
client.create_workspace_checkpoint(workspace_id, name="before-import")
client.list_workspace_changes(workspace_id, name="before-import")
restore = client.restore_workspace_checkpoint(workspace_id, name="before-import")
restore["savedAs"]  # the checkpoint of live taken just before, to undo the restore
```

`fork_workspace_checkpoint` makes a new workspace from a checkpoint.

## Sandboxes

```python
sandbox = client.create_sandbox(name="tools", config={"provider": "sandbox"})
instances = client.list_sandbox_instances(sandbox_id=sandbox["sandboxId"])
result = client.exec_sandbox(sandbox["sandboxId"], reservation_key=instances[0]["reservationKey"], code="ls -la")
result["ok"], result["stdout"]  # a non-zero exit is ok=False, not an error
```

`suspend_sandbox`, `resume_sandbox`, `terminate_sandbox`, `refresh_sandbox` and `snapshot_sandbox` act on one reservation the same way.

## Agents

```python
agent = client.create_agent(
    name="helper",
    config={
        "model": {"provider": "anthropic", "modelId": "claude-haiku-5-5"},
        "provider": {"anthropic": {"apiKey": "${ANTHROPIC_API_KEY}"}},
        "agent": {"system": "Answer in one sentence."},
    },
)
client.update_agent(agent["agentId"], patch={"config": {"agent": {"system": "Answer in French."}}})
```

Updates merge `config` key by key, and `None` deletes a key. Secrets come back as `********`.

## Runs

```python
result = client.run(agent["agentId"], input="What is Broods?")
result["text"]

for part in client.stream(agent["agentId"], input="Count to three."):
    if part["type"] == "text-delta":
        print(part["text"], end="")

accepted = client.run_async(agent["agentId"], input="Write the weekly report.")
status = client.wait_for_async_status(accepted, timeout=600)
status["status"]  # completed, failed, expired, awaiting_approval or awaiting_input
```

`run` and `stream` hold one HTTP stream open until the run ends. A failed run raises `BroodsApiError`. `run_async` starts the run in the background and returns at once; poll it with `get_async_status` by run id or with `wait_for_async_status`. Pass `conversation_key` to continue a conversation and `event_id` to make a retry start no second run.

## Keys and usage

```python
key = client.create_key(actions=["workspaces:read"], expires_in_seconds=86_400, name="reporting")
key["token"]  # shown only once
client.revoke_key(key["keyId"])

client.read_usage(project="support", stage="production", range="7d")
client.read_workspace_usage(workspace_id, range="30d")
```

## Errors

| Error                  | When                                                                                                |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| `BroodsApiError`       | The server refused. `status`, `code`, `message`, `type` and the raw `body` are fields               |
| `BroodsTimeoutError`   | No answer within `timeout`, or a run did not settle within the `timeout` of `wait_for_async_status` |
| `httpx.TransportError` | The network failed after the retries                                                                |

Branch on `code`, which stays stable across releases. Lookups return `None` and deletes return `False` on a 404, so an upsert needs no `try`.

```python
from broods import BroodsApiError

try:
    client.create_workspace(name="notes")
except BroodsApiError as error:
    if error.code == "budget_exhausted":
        ...
```

## Agent tools

`client.agent_tools(workspace_id)` gives an agent the workspace's files: `read_file`, `write_file`, `list_files` and `delete_file`. Pass `sandbox_id` and `reservation_key` to add `run_bash`, which runs a command in that sandbox reservation.

With the OpenAI Agents SDK (`broods[openai-agents]`):

```python
from agents import Agent, Runner
from broods import Broods

client = Broods()
tools = client.agent_tools(workspace_id).for_openai_agents()
agent = Agent(name="notes", instructions="Keep notes in the workspace.", tools=tools)
Runner.run_sync(agent, "Add 'buy milk' to notes/todo.md")
```

With LangChain (`broods[langchain]`):

```python
tools = client.agent_tools(workspace_id).for_langchain()
model_with_tools = model.bind_tools(tools)  # or pass tools to any LangChain agent
```

For another framework, use `client.agent_tools(workspace_id).specs`. Each spec has a `name`, a `description`, a JSON schema in `parameters`, and `run(arguments)` returning the tool's text.

## Sync and async

`AsyncBroods` has the same methods as `Broods`, each awaited, and `stream` is an async iterator. Close it with `async with` or `await client.aclose()`.

```python
import asyncio
from broods import AsyncBroods


async def main() -> None:
    async with AsyncBroods() as client:
        workspace = await client.create_workspace(name="notes")
        await client.write_workspace_file(workspace["workspaceId"], path="a.txt", content="hi")
        async for part in client.stream(agent_id, input="Hello"):
            print(part)


asyncio.run(main())
```

`agent_tools` is on `Broods` only. The OpenAI Agents adapter runs each tool call on a worker thread, so it does not block the agent's event loop.

## Not in the Python SDK yet

- `list_runs`, logs and traces. They read over the observability WebSocket and need a `broods login` session; use `broods logs` or the TypeScript SDK.
- MCP servers, policies, roles, channels, crons, skills, env vars, machines, audit and sandbox terminals. Use the TypeScript SDK or the [HTTP API](/api-reference).
- User tokens for agents that require one.
