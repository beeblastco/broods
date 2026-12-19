---
title: Python SDK
---

# Python SDK reference

The `broods` Python package has the same methods as the TypeScript [`BroodsAccountClient`](sdk.md#broodsaccountclient), in snake_case: workspaces, files, checkpoints, sandboxes, agents, runs, git repos, webhooks, logs, traces, MCP servers, policies, roles, channels, crons, skills, env vars, machines, audit, keys and usage. It adds agent runs and file tools for OpenAI Agents and LangChain.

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

It needs Python 3.10 or later. Its only dependencies are `httpx`, `typing-extensions` and `websockets` (for logs and traces), and it ships type hints.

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

With `config.search` set, `client.search_workspace(workspace_id, "refund policy")` finds indexed files by their words, and `mode="vector"` by meaning; see [Search](../guides/workspaces.md#search).

`client.grep_workspace(workspace_id, "TODO", directory="src", globs=["*.py"], context_after=2)` runs a ripgrep regex on the file server, so a read-only workspace can be searched too. `set_workspace_immutable(workspace_id, True)` makes the workspace read-only for every writer until set back to `False`.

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

`suspend_sandbox`, `resume_sandbox`, `stop_sandbox`, `start_sandbox`, `fork_sandbox`, `reset_sandbox_timeout`, `apply_sandbox_network`, `terminate_sandbox`, `refresh_sandbox` and `snapshot_sandbox` act on one reservation the same way. `upload_sandbox_file(sandbox_id, reservation_key, "/tmp/data.csv", content)` writes a file of up to 32 MiB at an absolute path, and `download_sandbox_file` reads one back as `bytes`, or `None` when it is missing.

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

## Git repos

```python
repo = client.create_repo(name="app")
author = {"name": "Release bot", "email": "bot@example.com"}
client.commit_repo("app", branch="main", message="Add README", author=author, files=[{"path": "README.md", "content": "# App\n"}])
client.read_repo_file("app", "README.md")  # b"# App\n", or None
client.repo_tree("app", path="src")
client.repo_log("app", limit=20)
client.compare_repo("app", "main", "feature", patch=True)
client.fork_repo("app", name="app-experiment")
token = client.create_repo_token("app", write=True)  # git takes token["token"] as the password
client.delete_repo("app", cascade=True)  # forks first
```

A repo is named by id or name. `commit_repo` commits without a clone: each file is a write (`content`, UTF-8 or `encoding: "base64"`) or a delete (`{"path": ..., "delete": True}`), and `expected_head` refuses the commit when the branch moved.

`create_git_webhook(url=..., repos=[...])` sends a signed `git.push` event per push; its `secret` is shown once.

## GitHub Actions runners

```python
client.add_github_runner("broods-large", sandbox_id=sandbox["sandboxId"])
client.github_runners()  # labels and the latest jobs
client.remove_github_runner("broods-large")
```

These need an org admin's `broods login` session token as `api_key`, not an account key.

## Logs, traces and runs

```python
runs = client.list_runs(project="support", stage="production", status="error", limit=10)
for run in runs["runs"]:
    print(run["traceId"], run["error"])
client.read_trace(project="support", stage="production", trace_id=runs["runs"][0]["traceId"])
client.read_logs(project="support", stage="production", level="WARN", limit=100)
client.read_log_page(project="support", stage="production", range={"from": start_ms, "to": end_ms})
```

They read the stage's history over the observability WebSocket and need a `broods login` session token: an account key is refused with 403. `read_logs` and `read_trace` raise when the history store fails; `read_log_page` and `list_runs` return what they got with the reason in `incomplete`.

## Account resources

Each area has `list_*`, `create_*`, `get_*`, `update_*` and `delete_*`, with the same 404 rules as workspaces:

| Area        | Methods                                                                                                     |
| ----------- | ----------------------------------------------------------------------------------------------------------- |
| MCP servers | `list_mcp(project=, stage=)`, `create_mcp`, `get_mcp`, `update_mcp`, `delete_mcp`, `upload_mcp_bundle`      |
| Policies    | `list_policies`, `create_policy(name=, document=)`, `get_policy`, `update_policy`, `delete_policy`          |
| Roles       | `list_roles`, `create_role(name=, policy=)`, `get_role`, `update_role`, `delete_role`, `assume_role`        |
| Channels    | `list_channels`, `create_channel`, `get_channel`, `update_channel`, `delete_channel`, `webhook_url`         |
| Crons       | `list_crons`, `create_cron`, `get_cron`, `update_cron`, `delete_cron`, `list_cron_runs`                     |
| Skills      | `list_skills`, `create_skill`, `get_skill`, `upload_skill`, `delete_skill`                                  |
| Env vars    | `list_env_vars`, `set_env_var`, `delete_env_var`                                                            |
| Machines    | `list_machines`, `register_machine`, `set_machine_agents`, `revoke_machine`                                 |
| Audit       | `read_audit`, `list_audit`, `verify_audit`, `get_audit_sink`, `set_audit_sink`, `delete_audit_sink`         |
| Connections | `list_connections`, `get_connection`, `start_connection`, `connect`, `disconnect`                           |
| Account     | `update_account`, `get_billing`, `get_storage_trust`, `rotate_secret`, `delete_account`, `create_stage_key` |
| SSO         | `get_sso`, `update_sso`, `add_sso_connection`, `remove_sso_connection`, `sso_portal_link`                   |

```python
policy = client.create_policy(
    name="no-shell",
    document={"version": 1, "rules": [{"id": "deny-bash", "effect": "deny", "actions": ["tool.call"], "resources": {"toolNames": ["bash"]}}]},
)
client.create_cron(name="daily-report", agent_id=agent["agentId"], schedule_expression="cron(0 9 * * ? *)", input="Write the report.")
client.read_audit(agent_id=agent["agentId"], limit=10)  # newest first, without the hash chain
```

Workspaces also have `list_deleted_workspaces`, `undelete_workspace`, `exec_workspace`, `exec_workspaces` and mount tokens (`create_workspace_mount_token`, with `once=True` for a one-mount token and `allowed_ips` for the workspace's outside-mount address list, `list_workspace_mount_tokens`, `revoke_workspace_mount_token`).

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

- Sandbox terminals (`openSandboxTerminal` in the TypeScript SDK), and the dashboard's live terminal.
- User tokens for agents that require one.
