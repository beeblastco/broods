# Workspace tools for other agent frameworks

An agent you build with the AI SDK, Mastra, LangChain.js or LangGraph.js, outside Broods, can work on a Broods workspace with the same kind of file tools a Broods agent gets. `broods/tools` gives you the tools; each call goes to the workspace over the API with your account key.

| Tool          | What it does                                                               |
| ------------- | -------------------------------------------------------------------------- |
| `read_file`   | Reads a text file                                                          |
| `write_file`  | Writes a text file, creating folders                                       |
| `delete_file` | Deletes a file, or a folder and everything in it                           |
| `list_files`  | Lists one folder; folders end with `/`                                     |
| `glob`        | Finds files whose path matches a glob, such as `src/**/*.ts`               |
| `grep`        | Searches file contents for a regular expression, in up to 200 files a call |
| `run_bash`    | Runs a bash command on a persistent sandbox. Only when you pass `sandbox`  |

`grep` reads the files it searches through the API, so keep it to a folder or a glob on a large workspace. To run commands, give the tools a persistent sandbox and the reservation key it runs under; the sandbox's config decides which workspaces it mounts.

## AI SDK

```ts
import { generateText, isStepCount } from "ai";
import { BroodsAccountClient } from "broods";
import { aiSdkTools, workspaceTools } from "broods/tools";

const account = new BroodsAccountClient({
  accountSecret: process.env.BROODS_ACCOUNT_SECRET,
});
const tools = aiSdkTools(workspaceTools(account, { workspaceId: "ws_..." }));

const result = await generateText({
  model: yourModel,
  tools: tools,
  stopWhen: isStepCount(10),
  prompt: "Summarize notes/ into notes/summary.md",
});
```

`only: ["read_file", "list_files", "glob", "grep"]` keeps a read-only set.

## Mastra

A Mastra agent takes AI SDK tools as they are:

```ts
import { Agent } from "@mastra/core/agent";
import { aiSdkTools, workspaceTools } from "broods/tools";

const agent = new Agent({
  id: "notes",
  name: "notes",
  instructions: "Keep the notes tidy.",
  model: yourModel,
  tools: aiSdkTools(workspaceTools(account, { workspaceId: "ws_..." })),
});
```

## LangChain.js and LangGraph.js

Pass LangChain's `tool` function; each tool keeps its JSON schema:

```ts
import { tool } from "@langchain/core/tools";
import { langchainTools, workspaceTools } from "broods/tools";

const tools = langchainTools(
  workspaceTools(account, {
    workspaceId: "ws_...",
    sandbox: { sandboxId: "sb_...", reservationKey: "build" },
  }),
  tool,
);
```

The result works anywhere LangChain tools do, such as a LangGraph `ToolNode` or `createReactAgent`.

## Any other framework

`workspaceTools` returns plain objects: `name`, `description`, `inputSchema` (JSON Schema) and `execute(input)`, which resolves to the text the model should see. Wrap them in your framework's own tool type.

For Python agents, see the [Python SDK](../reference/python-sdk.md).
