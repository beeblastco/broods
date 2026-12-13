# broods

Python SDK for [Broods](https://docs.broods.app): workspaces, files, checkpoints, sandboxes, agents, runs, git repos, logs, traces and every account resource, with a sync and an async client and file tools for OpenAI Agents and LangChain.

```bash
pip install broods
```

```python
from broods import Broods

with Broods(api_key="bask_...") as client:
    workspace = client.create_workspace(name="notes")
    client.write_workspace_file(workspace["workspaceId"], path="todo.md", content="- ship it\n")
    print(client.read_workspace_file(workspace["workspaceId"], path="todo.md"))
```

The full reference is at [docs.broods.app/reference/python-sdk](https://docs.broods.app/reference/python-sdk).

## Develop

```bash
uv sync                # installs the dev group, both adapter extras included
uv run pyright         # strict
uv run pytest          # unit tests on a fake API
uv build
```

The integration tests run against a live Broods, such as the repo's local stack (`bun run local:up`), and skip unless both variables are set:

```bash
BROODS_TEST_URL=http://127.0.0.1:<edge port> BROODS_TEST_KEY=bask_... uv run pytest -m integration
```

Without `ANTHROPIC_API_KEY` the agent run stops at the provider call, and the test accepts a failed run.
