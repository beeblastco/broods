# Workspace tools for other agent frameworks

An agent you build with the AI SDK, Mastra, LangChain.js or LangGraph.js, outside Broods, can work on a Broods workspace with the same kind of file tools a Broods agent gets. `broods/tools` gives you the tools; each call goes to the workspace over the API with your account key. An [eve](#eve) agent uses a Broods workspace as its sandbox instead.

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

## eve

[eve](https://github.com/vercel/eve), Vercel's agent framework, runs its built-in tools in a sandbox. `@broods/eve` is an eve sandbox provider whose sandbox is a Broods workspace, so eve's own `bash`, `read_file`, `write_file`, `glob` and `grep` work on Broods files.

```bash
npm install eve@1 broods @broods/eve
```

```ts title="agent/sandbox.ts"
import { BroodsSandbox } from "@broods/eve";
import { defineSandbox } from "eve/sandbox";

export const environment = BroodsSandbox.environment({
  sandbox: process.env.BROODS_SANDBOX_ID, // a sandbox config that mounts workspaces
  prepare: async (sandbox) => {
    await sandbox.run({ command: "npm ci" });
  },
});

export default defineSandbox(() => environment.open());
```

Set `BROODS_ACCOUNT_SECRET` (and `BROODS_BASE_URL` for a self-hosted Broods), or pass `client`.

- `eve build` fills a template workspace, `<namespace>-template-<key>`, with the agent's workspace and skill files, runs `prepare`, and checkpoints it. A later build with the same files reuses it.
- Each session forks its own workspace, `<namespace>-<hash of the session id>`, from that checkpoint. A fork is copy-on-write, so it is ready at once whatever the template's size.
- Ending the session deletes its workspace to the trash, where it stays 7 days.
- `namespace` (default `eve`) keeps several apps on one account apart.

Each command runs on a fresh sandbox of the `sandbox` config with the workspace mounted, the same as [`POST /v1/exec`](workspaces.md#run-a-command-on-a-workspace), so files persist between commands and processes do not. The workspace appears at `/tmp/broods-eve/<workspace id>`, and `$HOME` is `.home` inside it, so skills and tool caches persist too. A command takes no stdin, its output arrives when it ends, and stopping one early stops waiting for it, not the command. eve never has to pause an idle session: nothing runs between commands.

The provider adds two calls to the session. `grep({ pattern, directory, globs })` searches its files on the file server without running a command, and answers paths under the session's root. `mountToken({ readOnly, once, allowedIps })` answers a token to `byeol mount` the session's files on another machine.

## Any other framework

`workspaceTools` returns plain objects: `name`, `description`, `inputSchema` (JSON Schema) and `execute(input)`, which resolves to the text the model should see. Wrap them in your framework's own tool type.

For Python agents, see the [Python SDK](../reference/python-sdk.md).
