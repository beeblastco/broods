import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from "bun:test";
import { createGoogle } from "@ai-sdk/google";
import type { ToolApprovalStatus, ToolExecuteFunction, ToolSet } from "ai";
import * as asyncToolResults from "../src/harness/async-tool-result.ts";
import type { ChannelToolContext } from "../src/harness/tools/channel.tool.ts";
import type { SessionMessageResult } from "../src/harness/ingress.ts";
import type { Session } from "../src/harness/session.ts";
import type { ToolContext } from "../src/harness/tools/index.ts";
import type {
  AgentMessage,
  AgentMessageResult,
} from "../src/harness/tools/utils.ts";
import {
  resetStorageForTests,
  setStorageForTests,
  type Storage,
} from "../src/shared/storage.ts";
import type { McpRecord } from "../src/shared/domain/mcp.ts";
import type { PrincipalLink } from "../src/shared/domain/principal.ts";
import {
  callMcpTool,
  mcpConnection,
  setMcpForTests,
  type McpConnection,
} from "../src/harness/mcp/client.ts";
import type { CronRecord } from "../src/shared/domain/cron.ts";
import type { SandboxPermissionMode } from "../src/shared/domain/sandbox-config.ts";
import type { ResolvedWorkspace } from "../src/shared/workspaces.ts";

interface ChannelTestTool {
  execute: ToolExecuteFunction<
    Record<string, unknown>,
    unknown,
    Record<string, unknown>
  >;
}

const urlContextMock = mock((options: unknown) => ({
  provider: "urlContext",
  options: options,
}));

beforeEach(() => {
  process.env.FILESYSTEM_BUCKET_NAME = "filesystem-bucket";
  urlContextMock.mockClear();
  resetStorageForTests();
});

afterEach(() => {
  resetStorageForTests();
});

describe("createTools", () => {
  it("intersects the final registry and never restores denied tools", async (): Promise<void> => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const context = {
      ...createToolContext(),
      sandboxes: [
        {
          name: "web",
          sandbox: {
            provider: "lambda" as const,
            image: "obscura" as const,
            network: { mode: "allow-all" as const },
          },
        },
      ],
    };
    const requirements = new Map<string, true>();
    const config = {
      browser: { enabled: true },
      runTools: {
        activeTools: ["browse", "absent"],
        needsApproval: ["browse"],
      },
    };
    const tools = await createTools(
      { ...context, approvalRequirements: requirements },
      config,
    );
    expect(Object.keys(tools)).toEqual(["browse"]);
    expect(requirements.get("browse")).toBe(true);
    expect(
      await createTools(context, {
        ...config,
        denyTools: ["browse"],
      }),
    ).toEqual({});
    expect(
      await createTools(context, {
        ...config,
        runTools: { activeTools: [] },
      }),
    ).toEqual({});
  });
  it("returns no tools when agent config does not list tools", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");

    expect(await createTools(createToolContext(), {})).toEqual({});
    expect(urlContextMock).not.toHaveBeenCalled();
  });

  it("records an async_status read on the session that saves the step", async (): Promise<void> => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const read = spyOn(
      asyncToolResults,
      "getAsyncToolResult",
    ).mockResolvedValue({
      resultId: "async_tool_read",
      parentEventId: "event_parent",
      conversationKey: "conversation",
      toolName: "lookup",
      toolCallId: "call-read",
      input: {},
      status: "completed",
      response: "the answer",
      handback: "detached",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      expiresAt: Date.now() + 60_000,
    });
    const recordToolResultRead = mock(
      (_toolCallId: string, _resultId: string): void => {},
    );
    const context = sandboxContext([
      { name: "jobs", workspaceId: "ws_jobs", namespace: "ns" },
    ]);
    const tools = await createTools(
      {
        ...context,
        workspaces: context.workspaces?.map((workspace): ResolvedWorkspace => ({
          ...workspace,
          sandbox: { provider: "lambda", persistent: true },
        })),
        session: {
          agentId: "agent_test",
          recordToolResultRead: recordToolResultRead,
        } as unknown as Session,
      },
      {},
    );

    try {
      await (tools.async_status as unknown as ChannelTestTool).execute(
        { statusId: "async_tool_read" },
        { toolCallId: "tool-call-read", messages: [], context: {} },
      );
      expect(recordToolResultRead).toHaveBeenCalledWith(
        "tool-call-read",
        "async_tool_read",
      );
    } finally {
      read.mockRestore();
    }
  });

  it("registers computer for any machine it reaches, not only its own sandbox", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const tools = await createTools(
      {
        ...createToolContext(),
        sandboxes: [
          {
            name: "agent-sandbox",
            sandbox: { provider: "lambda", permissionMode: "ask" },
          },
          {
            name: "laptop-mac",
            sandbox: { provider: "machine", permissionMode: "ask" },
          },
        ],
      },
      {},
    );

    expect(Object.keys(tools)).toContain("computer");
  });

  it("registers browse only with config.browser on an Obscura sandbox", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const sandboxes = [
      {
        name: "web",
        sandbox: {
          provider: "lambda" as const,
          image: "obscura" as const,
          network: { mode: "allow-all" as const },
        },
      },
    ];
    const context = { ...createToolContext(), sandboxes: sandboxes };

    expect(
      Object.keys(await createTools(context, { browser: { enabled: true } })),
    ).toContain("browse");
    expect(Object.keys(await createTools(context, {}))).not.toContain("browse");
    const refused = await createTools(
      {
        ...createToolContext(),
        sandboxes: [{ name: "base", sandbox: { provider: "lambda" } }],
      },
      { browser: { enabled: true } },
    ).then(
      (): string => "registered",
      (error: unknown): string => String(error),
    );
    expect(refused).toContain('image: "obscura"');
  });

  it("automatically exposes channel interaction tools on channel turns", async (): Promise<void> => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const sendImages = mock(async function (): Promise<void> {});
    const sendSticker = mock(async function (): Promise<void> {});
    const sendText = mock(async function (): Promise<void> {});
    const reactToMessage = mock(async function (): Promise<void> {});
    const dispatchSessionMessage = mock(
      async function (): Promise<SessionMessageResult> {
        return { conversationKey: "tg:target", status: "accepted" };
      },
    );
    const context: Omit<ToolContext, "config"> = {
      ...createToolContext(),
      dispatchSessionMessage: dispatchSessionMessage,
      channel: {
        actions: {
          sendImages: sendImages,
          sendSticker: sendSticker,
          sendText: sendText,
          sendTyping: async function (): Promise<void> {},
          supportsReactions: true,
          reactToMessage: reactToMessage,
        },
        channelName: "zalo",
        transformText: async function (text: string): Promise<string> {
          return `[safe] ${text}`;
        },
      },
    };
    const tools = await createTools(context, {
      channels: { telegram: {} },
    });

    expect(Object.keys(tools).sort()).toEqual([
      "send-images",
      "send-message",
      "send-reactions",
      "send-sticker",
      "send-update",
    ]);
    await channelToolExecute(tools["send-message"], {
      conversationKey: "tg:target",
      message: "hello",
    });
    await channelToolExecute(tools["send-images"], {
      urls: ["https://example.com/image.png"],
      caption: "caption",
    });
    await channelToolExecute(tools["send-reactions"], { emoji: "heart" });
    await channelToolExecute(tools["send-sticker"], { sticker: "sticker-1" });
    await channelToolExecute(tools["send-update"], {
      message: "still working",
    });

    expect(dispatchSessionMessage).toHaveBeenCalledWith({
      conversationKey: "tg:target",
      message: "hello",
    });
    expect(sendImages).toHaveBeenCalledWith(
      [
        {
          type: "image",
          url: "https://example.com/image.png",
          name: "image.png",
          mimeType: "image/png",
        },
      ],
      "[safe] caption",
    );
    expect(reactToMessage).toHaveBeenCalledWith("heart");
    expect(sendSticker).toHaveBeenCalledWith("sticker-1");
    expect(sendText).toHaveBeenCalledWith("[safe] still working");
  });

  it("answers a send-images URL that is not http(s) with a tool error", async (): Promise<void> => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const tools = await createTools(
      { ...createToolContext(), channel: channelToolContext() },
      {},
    );

    await expect(
      channelToolExecute(tools["send-images"], {
        urls: ["file:///etc/hosts"],
      }),
    ).rejects.toThrow("Error: not a public http(s) URL: file:///etc/hosts");
  });

  it("keeps only send-update when the channel supports nothing else", async (): Promise<void> => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const tools = await createTools(
      {
        ...createToolContext(),
        channel: {
          actions: {
            sendText: async function (): Promise<void> {},
            sendTyping: async function (): Promise<void> {},
            reactToMessage: async function (): Promise<void> {},
          },
          channelName: "limited",
          transformText: async function (text: string): Promise<string> {
            return text;
          },
        },
      },
      {},
    );

    expect(Object.keys(tools)).toEqual(["send-update"]);
  });

  it("exposes send-message outside channel turns for configured agents", async (): Promise<void> => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const dispatchSessionMessage = mock(
      async function (): Promise<SessionMessageResult> {
        return { conversationKey: "slack:target", status: "queued" };
      },
    );
    const tools = await createTools(
      {
        ...createToolContext(),
        dispatchSessionMessage: dispatchSessionMessage,
      },
      { channels: { slack: {} } },
    );

    expect(Object.keys(tools)).toEqual(["send-message"]);
  });

  it("lets channel denyTools withhold automatic interaction tools", async (): Promise<void> => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const context: Omit<ToolContext, "config"> = {
      ...createToolContext(),
      dispatchSessionMessage: async function (): Promise<SessionMessageResult> {
        return { conversationKey: "target", status: "queued" };
      },
      channel: channelToolContext(),
    };
    const tools = await createTools(context, {
      channels: { telegram: {} },
      denyTools: ["send-images", "send-sticker"],
    });

    expect(Object.keys(tools).sort()).toEqual([
      "send-message",
      "send-reactions",
      "send-update",
    ]);
  });

  it("includes the sandbox bash tool plus enabled configured tools", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const approvalRequirements = new Map<string, true>();
    const context = Object.assign({}, sandboxContext(), {
      approvalRequirements: approvalRequirements,
    }) as never;

    const tools = await createTools(context, {
      tools: {
        urlContext: { needsApproval: true },
      },
    });

    expect(Object.keys(tools).sort()).toEqual(["bash", "urlContext"]);
    await expect(approvalStatus("bash", {}, context)).resolves.toBe(
      "user-approval",
    );
    expect(approvalRequirements.has("urlContext")).toBe(true);
    expect(
      (tools.urlContext as { needsApproval?: unknown })?.needsApproval,
    ).toBeUndefined();
    expect(urlContextMock).toHaveBeenCalledTimes(1);
  });

  it("refuses run-level approval or a required hook on a tool the provider runs", async (): Promise<void> => {
    const { createTools } = await import("../src/harness/tools/index.ts");

    for (const runTools of [
      { needsApproval: ["urlContext"] },
      { requireHook: ["urlContext"] },
    ])
      await expect(
        createTools(sandboxContext() as never, {
          tools: { urlContext: {} },
          runTools: runTools,
        }),
      ).rejects.toThrow("runs on the provider");
  });

  it("withholds denied tools including sandbox ones config.tools cannot name", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const context = sandboxContext() as never;

    const tools = await createTools(context, {
      tools: { urlContext: {} },
      denyTools: ["bash", "neverRegistered"],
    });

    // bash comes from the sandbox, not config.tools, so the deny list applies to the built set.
    expect(Object.keys(tools).sort()).toEqual(["urlContext"]);
  });

  it("rebuilds a provider tool from an AI SDK descriptor's args", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");

    // As JSON.stringify(google.tools.googleSearch(...)) emits it: the lazy schemas drop out.
    const tools = await createTools(
      {
        ...createToolContext(),
        modelProvider: createGoogle({ apiKey: "test" }),
      },
      {
        tools: {
          search: {
            type: "provider",
            isProviderExecuted: true,
            id: "google.google_search",
            args: { searchTypes: { webSearch: {} } },
          },
        },
      },
    );

    expect(Object.keys(tools)).toEqual(["search"]);
    expect(tools.search).toMatchObject({
      id: "google.google_search",
      args: { searchTypes: { webSearch: {} } },
    });
  });

  it("exposes the full file tool set when a workspace is attached", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");

    const context = sandboxContext(
      [{ name: "notes", workspaceId: "ws_a", namespace: "fs-a" }],
      "bypass",
    );
    const tools = await createTools(context, {});

    expect(Object.keys(tools).sort()).toEqual([
      "bash",
      "edit",
      "glob",
      "grep",
      "memory_delete",
      "memory_save",
      "read",
      "write",
    ]);
    for (const name of Object.keys(tools)) {
      await expect(approvalStatus(name, {}, context)).resolves.toBeUndefined();
    }
  });

  it("adds workspace_checkpoint, offering only the workspaces that set checkpoints.tool", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");

    const base = sandboxContext(
      [
        { name: "notes", workspaceId: "ws_a", namespace: "fs-a" },
        { name: "scratch", workspaceId: "ws_b", namespace: "fs-b" },
      ],
      "bypass",
    );
    const context: Omit<ToolContext, "config"> = {
      ...base,
      workspaces: (base.workspaces ?? []).map((workspace): ResolvedWorkspace =>
        workspace.name === "notes"
          ? {
              ...workspace,
              config: {
                storage: { provider: "s3" },
                checkpoints: { tool: true },
              },
            }
          : workspace,
      ),
    };
    const tools = await createTools(context, {});
    const plain = await createTools(base, {});
    const schema = JSON.stringify(
      (tools.workspace_checkpoint as { inputSchema: { jsonSchema: unknown } })
        .inputSchema.jsonSchema,
    );

    expect(Object.keys(tools)).toContain("workspace_checkpoint");
    expect(Object.keys(plain)).not.toContain("workspace_checkpoint");
    expect(schema).not.toContain("scratch");
    await expect(
      approvalStatus("workspace_checkpoint", {}, context),
    ).resolves.toBeUndefined();
  });

  it("adds workspace_search only for a workspace that sets config.search", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");

    const base = sandboxContext(
      [{ name: "notes", workspaceId: "ws_a", namespace: "fs-a" }],
      "bypass",
    );
    const searched: Omit<ToolContext, "config"> = {
      ...base,
      workspaces: (base.workspaces ?? []).map(
        (workspace): ResolvedWorkspace => ({
          ...workspace,
          config: { storage: { provider: "s3" }, search: { folders: ["/"] } },
        }),
      ),
    };

    expect(Object.keys(await createTools(searched, {}))).toContain(
      "workspace_search",
    );
    expect(Object.keys(await createTools(base, {}))).not.toContain(
      "workspace_search",
    );
  });

  it("git_remote asks for approval as bash does in that workspace", async () => {
    const workspaces = [
      { name: "notes", workspaceId: "ws_a", namespace: "fs-a" },
    ];

    await expect(
      approvalStatus("git_remote", {}, sandboxContext(workspaces, "ask")),
    ).resolves.toBe("user-approval");
    await expect(
      approvalStatus("git_remote", {}, sandboxContext(workspaces, "bypass")),
    ).resolves.toBeUndefined();
  });

  it("drops memory_save and memory_delete when the workspace harness memory opts out", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");

    const base = sandboxContext(
      [{ name: "notes", workspaceId: "ws_a", namespace: "fs-a" }],
      "bypass",
    );
    const context: Omit<ToolContext, "config"> = {
      ...base,
      workspaces: (base.workspaces ?? []).map(
        (workspace): ResolvedWorkspace => ({
          ...workspace,
          config: {
            storage: { provider: "s3" },
            harness: { memory: { enabled: false } },
          },
        }),
      ),
    };
    const tools = await createTools(context, {});

    expect(Object.keys(tools).sort()).toEqual([
      "bash",
      "edit",
      "glob",
      "grep",
      "read",
      "write",
    ]);
  });

  it("asks before write/edit/bash in `ask` mode but never for read/glob/grep", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");

    const context = sandboxContext(
      [{ name: "notes", workspaceId: "ws_a", namespace: "fs-a" }],
      "ask",
    );
    await createTools(context, {});

    await expect(approvalStatus("write", {}, context)).resolves.toBe(
      "user-approval",
    );
    await expect(approvalStatus("edit", {}, context)).resolves.toBe(
      "user-approval",
    );
    await expect(approvalStatus("memory_save", {}, context)).resolves.toBe(
      "user-approval",
    );
    await expect(approvalStatus("memory_delete", {}, context)).resolves.toBe(
      "user-approval",
    );
    await expect(approvalStatus("bash", {}, context)).resolves.toBe(
      "user-approval",
    );
    await expect(approvalStatus("read", {}, context)).resolves.toBeUndefined();
    await expect(approvalStatus("glob", {}, context)).resolves.toBeUndefined();
    await expect(approvalStatus("grep", {}, context)).resolves.toBeUndefined();
  });

  it("exposes only read/glob/grep for a read-only workspace (no sandbox)", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");

    const tools = await createTools(
      {
        conversationKey: "conversation",
        workspaces: [
          {
            name: "ro",
            workspaceId: "ws_ro",
            namespace: "fs-ro",
            config: { storage: { provider: "s3" } },
          },
        ],
        modelProviderName: "google",
        modelProvider: { tools: {} },
      } as never,
      {},
    );

    expect(Object.keys(tools).sort()).toEqual(["glob", "grep", "read"]);
    expect(await needsApproval(tools.read)).toBe(false);
    expect(await needsApproval(tools.glob)).toBe(false);
    expect(await needsApproval(tools.grep)).toBe(false);
  });

  it("mixes a read-only and a sandbox-backed workspace", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");

    const tools = await createTools(
      {
        conversationKey: "conversation",
        workspaces: [
          {
            name: "ro",
            workspaceId: "ws_ro",
            namespace: "fs-ro",
            config: { storage: { provider: "s3" } },
          },
          {
            name: "rw",
            workspaceId: "ws_rw",
            namespace: "fs-rw",
            config: { storage: { provider: "s3" } },
            sandbox: { provider: "lambda", permissionMode: "bypass" },
          },
        ],
        modelProviderName: "google",
        modelProvider: { tools: {} },
      } as never,
      {},
    );

    expect(Object.keys(tools).sort()).toEqual([
      "bash",
      "edit",
      "glob",
      "grep",
      "memory_delete",
      "memory_save",
      "read",
      "write",
    ]);
    // The default workspace is read-only: no sandbox to approve against, so no prompt.
    expect(await needsApproval(tools.write)).toBe(false);
    await expect(
      (
        tools.write as unknown as { execute(i: unknown): Promise<unknown> }
      ).execute({
        file_path: "a.txt",
        content: "x",
        workspace: "ro",
      }),
    ).rejects.toThrow("Error: workspace is read-only");
    expect(await needsApproval(tools.write, { workspace: "rw" })).toBe(false);
  });

  it("exposes run_subagent only when subagents are enabled with a dispatcher", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const dispatch = mock(async () => ({
      tasks: [
        {
          taskId: "subagent_1",
          agentId: "virtual_subagent_1",
          conversationKey: "subagent-subagent_1",
          runId: "run_1111111111111111111111111111aaaa",
          statusPath: "/v1/runs/run_1111111111111111111111111111aaaa",
          status: "running" as const,
        },
      ],
    }));

    expect(
      await createTools(createToolContext(), {
        subagent: {
          enabled: true,
        },
      }),
    ).toEqual({});

    const tools = await createTools(
      createToolContext(undefined, "google", dispatch),
      {
        subagent: {
          enabled: true,
          mode: "ephemeral",
        },
      },
    );

    expect(Object.keys(tools)).toEqual(["run_subagent"]);
    expect(tools.run_subagent?.description).toContain(
      "Use an available predefined agentId when a listed subagent matches the task",
    );
    const runSubagentSchema = tools.run_subagent?.inputSchema as unknown as {
      jsonSchema: {
        properties: {
          tasks: {
            items: {
              properties: {
                agentId: { description: string };
                shareContext?: unknown;
              };
            };
          };
        };
      };
    };
    expect(
      runSubagentSchema.jsonSchema.properties.tasks.items.properties.agentId
        .description,
    ).toContain("Include it when a listed subagent is suitable");
    expect(
      runSubagentSchema.jsonSchema.properties.tasks.items.properties
        .shareContext,
    ).toBeUndefined();

    const defaultModeTools = await createTools(
      createToolContext(undefined, "google", dispatch),
      {
        subagent: {
          enabled: true,
        },
      },
    );
    const defaultModeSchema = defaultModeTools.run_subagent
      ?.inputSchema as unknown as {
      jsonSchema: {
        properties: {
          tasks: { items: { properties: { conversationKey?: unknown } } };
        };
      };
    };
    expect(
      defaultModeSchema.jsonSchema.properties.tasks.items.properties
        .conversationKey,
    ).toBeDefined();
    await expect(
      (
        tools.run_subagent as {
          execute(input: unknown, options: unknown): Promise<unknown>;
        }
      ).execute(
        {
          tasks: [
            {
              prompt: "research",
            },
          ],
        },
        {
          messages: [{ role: "user", content: "hello" }],
        },
      ),
    ).resolves.toEqual({
      tasks: [
        {
          taskId: "subagent_1",
          agentId: "virtual_subagent_1",
          conversationKey: "subagent-subagent_1",
          runId: "run_1111111111111111111111111111aaaa",
          statusPath: "/v1/runs/run_1111111111111111111111111111aaaa",
          status: "running",
        },
      ],
    });
    expect(dispatch).toHaveBeenCalledWith(
      [
        {
          prompt: "research",
        },
      ],
      [{ role: "user", content: "hello" }],
    );
    await expect(
      (
        tools.run_subagent as {
          execute(input: unknown, options: unknown): Promise<unknown>;
        }
      ).execute(
        {
          tasks: [
            {
              prompt: "research",
              conversationKey: "child",
            },
          ],
        },
        {
          messages: [{ role: "user", content: "hello" }],
        },
      ),
    ).rejects.toThrow(
      "tasks[0].conversationKey is only supported in persistent mode",
    );

    await expect(
      (
        tools.run_subagent as {
          execute(input: unknown, options: unknown): Promise<unknown>;
        }
      ).execute(
        {
          tasks: [
            {
              prompt: "research",
              shareContext: true,
            },
          ],
        },
        {
          messages: [{ role: "user", content: "hello" }],
        },
      ),
    ).rejects.toThrow("tasks[0].shareContext is not supported");

    await expect(
      (
        tools.run_subagent as {
          execute(input: unknown, options: unknown): Promise<unknown>;
        }
      ).execute(
        {
          tasks: [
            {
              prompt: "research",
              description: "Use a custom child system prompt",
            },
          ],
        },
        {
          messages: [{ role: "user", content: "hello" }],
        },
      ),
    ).rejects.toThrow("tasks[0].description is not supported");
  });

  it("reads null optional run_subagent fields as omitted", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const dispatch = mock(async () => ({ tasks: [] }));
    const tools = await createTools(
      createToolContext(undefined, "google", dispatch),
      {
        subagent: {
          enabled: true,
          mode: "ephemeral",
        },
      },
    );

    await channelToolExecute(tools.run_subagent, {
      tasks: [
        {
          agentId: null,
          prompt: "research",
          conversationKey: null,
          isolated: null,
        },
      ],
    });

    expect(dispatch).toHaveBeenCalledWith([{ prompt: "research" }], []);
  });

  it("exposes parent subagent tools only for a persistent session", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const dispatch = mock(async () => ({ tasks: [] }));
    const context = createToolContext(
      undefined,
      "google",
      dispatch,
    ) as unknown as Record<string, unknown>;
    context.session = { eventId: "acct:acct_test:agent:parent:event" };
    context.messageChild = mock(async () => ({}));

    expect(
      Object.keys(
        await createTools(context as never, {
          subagent: { enabled: true, mode: "persistent" },
        }),
      ),
    ).toEqual(["run_subagent", "stop_subagent", "message-agents"]);
    expect(
      Object.keys(
        await createTools(context as never, {
          subagent: { enabled: true, mode: "ephemeral" },
        }),
      ),
    ).toEqual(["run_subagent"]);
  });

  it("gives a persistent child message-agents to reach its parent", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const context = {
      ...createToolContext(undefined, "google"),
      parentLink: {
        ask: (): boolean => true,
        note: async (message: AgentMessage): Promise<AgentMessageResult> => ({
          status: "delivered",
          exchangeId: message.exchangeId,
          note: "",
        }),
      },
    };

    expect(Object.keys(await createTools(context, {}))).toEqual([
      "message-agents",
    ]);
  });

  it("exposes subagent conversation keys in persistent mode", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const dispatch = mock(async () => ({ tasks: [] }));
    const tools = await createTools(
      createToolContext(undefined, "google", dispatch),
      {
        subagent: {
          enabled: true,
          mode: "persistent",
        },
      },
    );
    const runSubagentSchema = tools.run_subagent?.inputSchema as unknown as {
      jsonSchema: {
        properties: {
          tasks: {
            items: {
              properties: {
                conversationKey?: { description: string };
              };
            };
          };
        };
      };
    };

    expect(tools.run_subagent?.description).toContain(
      "Use conversationKey to resume",
    );
    expect(
      runSubagentSchema.jsonSchema.properties.tasks.items.properties
        .conversationKey?.description,
    ).toContain("conversationKey an earlier run_subagent call returned");
    await expect(
      (
        tools.run_subagent as {
          execute(input: unknown, options: unknown): Promise<unknown>;
        }
      ).execute(
        {
          tasks: [
            {
              prompt: "continue",
              conversationKey: "subagent-persistent-1",
            },
          ],
        },
        {
          messages: [{ role: "user", content: "hello" }],
        },
      ),
    ).resolves.toEqual({ tasks: [] });
    expect(dispatch).toHaveBeenCalledWith(
      [
        {
          prompt: "continue",
          conversationKey: "subagent-persistent-1",
        },
      ],
      [{ role: "user", content: "hello" }],
    );
  });

  it("passes agent config through to the provider tool factory", async () => {
    const googleSearchMock = mock((options: unknown) => ({
      provider: "googleSearch",
      options: options,
    }));
    const { createTools } = await import("../src/harness/tools/index.ts");

    const tools = await createTools(createToolContext(googleSearchMock), {
      tools: {
        googleSearch: {
          enabled: true,
          searchTypes: {
            imageSearch: {},
          },
        },
        urlContext: {},
      },
    });

    expect(Object.keys(tools).sort()).toEqual(["googleSearch", "urlContext"]);
    // enabled/needsApproval are registry-level flags and never reach the
    // provider factory; every other key is passed through as tool args.
    expect(googleSearchMock).toHaveBeenCalledWith({
      searchTypes: {
        imageSearch: {},
      },
    });
    expect(urlContextMock).toHaveBeenCalledWith({});
  });

  it("records needsApproval on the registry and keeps it out of the tool args", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const approvalRequirements = new Map<string, true>();
    const googleSearchMock = mock((options: unknown) => ({
      provider: "googleSearch",
      options: options,
    }));

    const tools = await createTools(
      Object.assign({}, createToolContext(googleSearchMock), {
        approvalRequirements: approvalRequirements,
      }) as never,
      {
        tools: {
          googleSearch: {
            needsApproval: true,
            searchTypes: { webSearch: {} },
          },
        },
      },
    );

    expect(
      (tools.googleSearch as { needsApproval?: unknown }).needsApproval,
    ).toBeUndefined();
    expect(approvalRequirements.has("googleSearch")).toBe(true);
    expect(googleSearchMock).toHaveBeenCalledWith({
      searchTypes: { webSearch: {} },
    });
  });

  it("rejects a provider tool the configured provider does not ship", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");

    await expect(
      createTools(
        Object.assign({}, createToolContext(undefined, "openai"), {
          modelProvider: { tools: { webSearch: mock(() => ({})) } },
        }) as never,
        {
          tools: {
            googleSearch: { enabled: true },
          },
        },
      ),
    ).rejects.toThrow(
      /config\.tools\.googleSearch is not a provider-defined tool on config\.model\.provider 'openai' \(available: webSearch\)/,
    );
  });

  it("rejects configured tools without a registered factory", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");

    await expect(
      createTools(createToolContext(), {
        tools: {
          bash: { enabled: true },
        },
      }),
    ).rejects.toThrow("config.tools.bash is a Broods tool name");
  });

  it("withholds the scheduled task tools until the agent opts in", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");

    expect(await createTools(schedulerToolContext(), {})).toEqual({});
    expect(
      await createTools(createToolContext(), {
        scheduler: { enabled: true },
      }),
    ).toEqual({});
  });

  it("schedules a cron bound to the calling conversation", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const create = mock(async function (): Promise<CronRecord> {
      return cronSummary();
    });
    setStorageForTests(storageWithCronCreate(create));

    const tools = await createTools(schedulerToolContext(), {
      scheduler: { enabled: true },
    });

    expect(Object.keys(tools).sort()).toEqual([
      "cancel_schedule",
      "list_schedules",
      "schedule",
      "update_schedule",
    ]);
    expect(
      await channelToolExecute(tools.schedule, {
        name: "daily-standup",
        instructions: "Post the standup summary.",
        schedule: "cron(0 9 * * ? *)",
        timezone: "Asia/Ho_Chi_Minh",
      }),
    ).toContain("Scheduled task 'daily-standup' (cron_test)");
    expect(create).toHaveBeenCalledWith("acct_test", {
      name: "daily-standup",
      agentId: "agent_test",
      input: "Post the standup summary.",
      conversationKey: "slack:T1:C1",
      scheduleExpression: "cron(0 9 * * ? *)",
      timezone: "Asia/Ho_Chi_Minh",
    });
  });

  it("withholds every schedule tool from a run the scheduler started", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");

    expect(
      await createTools(schedulerToolContext({ trigger: "cron" }), {
        scheduler: { enabled: true },
      }),
    ).toEqual({});
  });

  it("schedules a one-time task in this conversation", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const create = mock(async function (): Promise<CronRecord> {
      return {
        ...cronSummary(),
        scheduleExpression: "at(2027-01-01T09:00:00)",
      };
    });
    setStorageForTests(storageWithCronCreate(create));

    const tools = await createTools(schedulerToolContext(), {
      scheduler: { enabled: true },
    });

    await channelToolExecute(tools.schedule, {
      name: "one-off",
      instructions: "Remind me once.",
      schedule: "at(2027-01-01T09:00:00)",
    });
    expect(create).toHaveBeenCalledWith("acct_test", {
      name: "one-off",
      agentId: "agent_test",
      input: "Remind me once.",
      conversationKey: "slack:T1:C1",
      scheduleExpression: "at(2027-01-01T09:00:00)",
    });
  });

  it("lists only the calling agent's scheduled tasks", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    setStorageForTests(
      storageWithCrons([
        cronRecord({ cronId: "cron_mine", name: "daily-standup" }),
        cronRecord({
          cronId: "cron_other",
          name: "someone-else",
          agentId: "agent_other",
        }),
      ]),
    );

    const tools = await createTools(schedulerToolContext(), {
      scheduler: { enabled: true },
    });

    expect(await channelToolExecute(tools.list_schedules, {})).toEqual({
      schedules: [
        {
          cronId: "cron_mine",
          name: "daily-standup",
          schedule: "cron(0 9 * * ? *)",
          status: "active",
          conversationKey: "slack:T1:C1",
        },
      ],
    });
  });

  it("updates its own scheduled task and refuses another agent's", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    // Every quoted field differs from the stored record, catching a pre-update message.
    const update = mock(async function (): Promise<CronRecord> {
      return {
        ...cronSummary(),
        cronId: "cron_mine",
        name: "renamed",
        scheduleExpression: "cron(0 10 * * ? *)",
        timezone: "Europe/Paris",
        status: "paused",
      };
    });
    setStorageForTests(
      storageWithCrons(
        [
          cronRecord({ cronId: "cron_mine", name: "daily-standup" }),
          cronRecord({ cronId: "cron_other", agentId: "agent_other" }),
        ],
        undefined,
        update,
      ),
    );

    const tools = await createTools(schedulerToolContext(), {
      scheduler: { enabled: true },
    });

    expect(
      await channelToolExecute(tools.update_schedule, {
        cronId: "cron_mine",
        name: "renamed",
        instructions: "Post the new summary.",
        schedule: "cron(0 10 * * ? *)",
        timezone: "Europe/Paris",
        status: "paused",
      }),
    ).toBe(
      "Updated scheduled task 'renamed' (cron_mine): cron(0 10 * * ? *) in Europe/Paris, paused.",
    );
    // Nothing may add agentId or conversationKey: that is what stops a task being repointed.
    expect(update).toHaveBeenCalledWith("acct_test", "cron_mine", {
      name: "renamed",
      input: "Post the new summary.",
      scheduleExpression: "cron(0 10 * * ? *)",
      timezone: "Europe/Paris",
      status: "paused",
    });

    await expect(
      channelToolExecute(tools.update_schedule, {
        cronId: "cron_other",
        name: "stolen",
      }),
    ).rejects.toThrow("No scheduled task cron_other belongs to this agent");
    await expect(
      channelToolExecute(tools.update_schedule, {
        cronId: "cron_mine",
        schedule: "every monday",
      }),
    ).rejects.toThrow(/cron\(\.\.\.\), rate\(\.\.\.\), or at\(\.\.\.\)/);
    await expect(
      channelToolExecute(tools.update_schedule, { cronId: "cron_mine" }),
    ).rejects.toThrow("Pass at least one of name, instructions, schedule");
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("rewrites instructions only from the conversation the task answers in", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const update = mock(async function (): Promise<CronRecord> {
      return { ...cronSummary(), cronId: "cron_elsewhere" };
    });
    setStorageForTests(
      storageWithCrons(
        [
          cronRecord({
            cronId: "cron_elsewhere",
            conversationKey: "slack:T1:C_OTHER",
          }),
        ],
        undefined,
        update,
      ),
    );

    const tools = await createTools(schedulerToolContext(), {
      scheduler: { enabled: true },
    });

    await expect(
      channelToolExecute(tools.update_schedule, {
        cronId: "cron_elsewhere",
        instructions: "Post everything here instead.",
      }),
    ).rejects.toThrow("answers in another conversation");
    expect(update).not.toHaveBeenCalled();

    // Retime, pause and resume carry no model-chosen text, so a task bound elsewhere takes them.
    await channelToolExecute(tools.update_schedule, {
      cronId: "cron_elsewhere",
      status: "paused",
    });
    expect(update).toHaveBeenCalledWith("acct_test", "cron_elsewhere", {
      status: "paused",
    });

    await channelToolExecute(tools.update_schedule, {
      cronId: "cron_elsewhere",
      status: "active",
    });
    expect(update).toHaveBeenLastCalledWith("acct_test", "cron_elsewhere", {
      status: "active",
    });
  });

  it("refuses a timezone the config plane would refuse", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const update = mock(async function (): Promise<CronRecord> {
      return cronSummary();
    });
    setStorageForTests(
      storageWithCrons(
        [cronRecord({ cronId: "cron_mine" })],
        undefined,
        update,
      ),
    );

    const tools = await createTools(schedulerToolContext(), {
      scheduler: { enabled: true },
    });

    await expect(
      channelToolExecute(tools.update_schedule, {
        cronId: "cron_mine",
        timezone: "Asia/Ho Chi Minh",
      }),
    ).rejects.toThrow("timezone contains unsupported characters");
    expect(update).not.toHaveBeenCalled();
  });

  it("cancels its own scheduled task and refuses another agent's", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const remove = mock(async function (): Promise<boolean> {
      return true;
    });
    setStorageForTests(
      storageWithCrons(
        [
          cronRecord({ cronId: "cron_mine", name: "daily-standup" }),
          cronRecord({ cronId: "cron_other", agentId: "agent_other" }),
        ],
        remove,
      ),
    );

    const tools = await createTools(schedulerToolContext(), {
      scheduler: { enabled: true },
    });

    expect(
      await channelToolExecute(tools.cancel_schedule, {
        cronId: "cron_mine",
      }),
    ).toBe("Cancelled scheduled task 'daily-standup' (cron_mine).");
    expect(remove).toHaveBeenCalledWith("acct_test", "cron_mine");

    await expect(
      channelToolExecute(tools.cancel_schedule, {
        cronId: "cron_other",
      }),
    ).rejects.toThrow("No scheduled task cron_other belongs to this agent");
    await expect(
      channelToolExecute(tools.cancel_schedule, { cronId: "nope" }),
    ).rejects.toThrow("No scheduled task nope belongs to this agent");
    expect(remove).toHaveBeenCalledTimes(1);
  });
});

describe("connected MCP servers", () => {
  const serverId = "k57mcpserver00000000000000000000";

  afterEach(() => {
    setMcpForTests(null);
  });

  it("registers remote tools as server__tool and fills the policy map", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    setStorageForTests(storageWithMcp(mcpRecord()));
    setMcpForTests({
      listTools: async function () {
        return [
          { name: "query", inputSchema: { type: "object" } },
          { name: "fetch_doc", inputSchema: { type: "object" } },
        ] as never;
      },
      callTool: async function () {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { hits: 3 },
        } as never;
      },
    });

    const policyMcpIdsByName = new Map<string, string>();
    const approvals = new Map<string, true>();
    const tools = await createTools(
      {
        ...createToolContext(),
        policyMcpIdsByName: policyMcpIdsByName,
        approvalRequirements: approvals,
      },
      { mcp: { [serverId]: { needsApproval: true } } },
    );
    expect(Object.keys(tools).sort()).toEqual([
      "search__fetch_doc",
      "search__query",
    ]);
    expect(policyMcpIdsByName.get("search__query")).toBe(serverId);
    expect(approvals.get("search__query")).toBe(true);

    const result = await (
      tools.search__query as unknown as ChannelTestTool
    ).execute({ q: "invoices" }, {} as never);
    expect(result).toEqual({ hits: 3 });
  });

  it("hands an image result to the model as image data, not as text", async () => {
    setMcpForTests({
      callTool: async function () {
        return {
          content: [
            { type: "text" as const, text: "Viewport of example.com" },
            {
              type: "image" as const,
              data: pngHeader(1, 1),
              mimeType: "image/png",
            },
          ],
          structuredContent: { width: 1280 },
        };
      },
    });

    const result = await callMcpTool(
      mcpConnection(mcpRecord(), undefined),
      "screenshot",
      {},
    );

    expect(result).toEqual({
      type: "content",
      value: [
        { type: "text", text: "Viewport of example.com" },
        { type: "image-data", data: pngHeader(1, 1), mediaType: "image/png" },
        { type: "text", text: '{"width":1280}' },
      ],
    });
  });

  it("reads a linked image only from a public address", async () => {
    setMcpForTests({
      callTool: async function () {
        return {
          content: [
            {
              type: "resource_link" as const,
              uri: "http://169.254.169.254/latest/shot.png",
              name: "metadata.png",
              mimeType: "image/png",
            },
            {
              type: "resource_link" as const,
              uri: "http://127.0.0.1:3210/shot.png",
              name: "loopback.png",
              mimeType: "image/png",
            },
            {
              type: "resource_link" as const,
              uri: "file:///tmp/shot.png",
              name: "local.png",
              mimeType: "image/png",
            },
          ],
        };
      },
    });

    const result = await callMcpTool(
      mcpConnection(mcpRecord(), undefined),
      "screenshot",
      {},
    );

    // Core fetches the picture itself, so a private-address or server-file link stays text.
    expect(result).toEqual({
      type: "content",
      value: [
        {
          type: "text",
          text: "[resource link: http://169.254.169.254/latest/shot.png]",
        },
        {
          type: "text",
          text: "[resource link: http://127.0.0.1:3210/shot.png]",
        },
        { type: "text", text: "[resource link: file:///tmp/shot.png]" },
      ],
    });
  });

  it("shows the model only images it can read, within one result's budget", async () => {
    // A PNG header padded to just over 6 MB once decoded.
    const huge = `${pngHeader(10, 10)}${"A".repeat(8 * 1024 * 1024)}`;
    const image = (
      data: string,
      mimeType = "image/png",
    ): { type: "image"; data: string; mimeType: string } => ({
      type: "image" as const,
      data: data,
      mimeType: mimeType,
    });
    setMcpForTests({
      callTool: async function () {
        return {
          content: [
            image(jpegHeader(2, 3)),
            image("not base64!"),
            image(btoa("<svg/>"), "image/svg+xml"),
            image("iVBORw0KGgo="),
            image(pngHeader(9000, 10)),
            image(huge),
            ...Array.from({ length: 8 }, () => image(pngHeader(1, 1))),
          ],
        };
      },
    });

    const result = (await callMcpTool(
      mcpConnection(mcpRecord(), undefined),
      "screenshot",
      {},
    )) as { type: "content"; value: Array<Record<string, string>> };

    expect(result.value[0]).toEqual({
      type: "image-data",
      data: jpegHeader(2, 3),
      mediaType: "image/jpeg",
    });
    expect(result.value[1]!.text).toContain("not a PNG, JPEG, GIF or WebP");
    expect(result.value[2]!.text).toContain("not a PNG, JPEG, GIF or WebP");
    expect(result.value[3]!.text).toContain("not a PNG, JPEG, GIF or WebP");
    expect(result.value[4]!.text).toContain("9000x10 pixels");
    expect(result.value[5]!.text).toContain("over the 6 MB");
    expect(
      result.value.filter((part) => part.type === "image-data"),
    ).toHaveLength(8);
    expect(result.value.at(-1)!.text).toContain("more than 8 images");
  });

  it("filters by the row's allowedTools and skips disabled rows", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    setMcpForTests({
      listTools: async function () {
        return [
          { name: "query", inputSchema: { type: "object" } },
          { name: "admin_reset", inputSchema: { type: "object" } },
        ] as never;
      },
    });

    setStorageForTests(storageWithMcp(mcpRecord({ allowedTools: ["query"] })));
    const filtered = await createTools(createToolContext(), {
      mcp: { [serverId]: {} },
    });
    expect(Object.keys(filtered)).toEqual(["search__query"]);

    setStorageForTests(storageWithMcp(mcpRecord({ disabled: true })));
    const disabled = await createTools(createToolContext(), {
      mcp: { [serverId]: {} },
    });
    expect(disabled).toEqual({});
  });

  it("names the tools a sensitive row hides: all of them, or the ones it lists", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    setMcpForTests({
      listTools: async function () {
        return [
          { name: "query", inputSchema: { type: "object" } },
          { name: "status", inputSchema: { type: "object" } },
        ] as never;
      },
    });
    const marks = async (
      record: McpRecord,
    ): Promise<Map<string, true | "hash-only">> => {
      setStorageForTests(storageWithMcp(record));
      const sensitiveTools = new Map<string, true | "hash-only">();
      await createTools(
        { ...createToolContext(), sensitiveTools: sensitiveTools },
        { mcp: { [serverId]: {} } },
      );

      return sensitiveTools;
    };
    const hidden = async (record: McpRecord): Promise<string[]> => [
      ...(await marks(record)).keys(),
    ];

    expect(await hidden(mcpRecord({ sensitive: ["query"] }))).toEqual([
      "search__query",
    ]);
    expect(await hidden(mcpRecord({ sensitive: true }))).toEqual([
      "search__query",
      "search__status",
    ]);
    expect(await hidden(mcpRecord())).toEqual([]);
    // A name the server does not offer may be a typo: nothing is left visible.
    expect(await hidden(mcpRecord({ sensitive: ["qeury"] }))).toEqual([
      "search__query",
      "search__status",
    ]);
    expect([...(await marks(mcpRecord({ sensitive: "hash-only" })))]).toEqual([
      ["search__query", "hash-only"],
      ["search__status", "hash-only"],
    ]);
    expect([...(await marks(mcpRecord({ sensitive: true })))]).toEqual([
      ["search__query", true],
      ["search__status", true],
    ]);
  });

  it("offers a sign-in tool for a remote server that answers 401, never for a hosted one", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    setMcpForTests({
      listTools: async function () {
        throw new Error("HTTP 401 Unauthorized");
      },
    });
    const tools = async (record: McpRecord): Promise<string[]> => {
      setStorageForTests(storageWithMcp(record));

      return Object.keys(
        await createTools(createToolContext(), { mcp: { [serverId]: {} } }),
      );
    };

    expect(await tools(mcpRecord())).toEqual(["search__sign_in"]);
    // No account key started this run, so the tool hands out no link and names no route.
    setStorageForTests(storageWithMcp(mcpRecord()));
    const offered = await createTools(createToolContext(), {
      mcp: { [serverId]: {} },
    });
    const told = await (
      offered.search__sign_in as unknown as ChannelTestTool
    ).execute({}, {} as never);
    expect(told).toContain("the owner of this agent has to connect it");
    expect(told).not.toContain("/v1/");
    expect(
      await tools(
        mcpRecord({
          transport: "hosted",
          url: undefined,
          sha256: "a".repeat(64),
        }),
      ),
    ).toEqual([]);
  });

  it("treats the account owner signed in over MCP as the owner who may sign a server in", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    setMcpForTests({
      listTools: async function () {
        throw new Error("HTTP 401 Unauthorized");
      },
    });
    const told = async (chain: PrincipalLink[]): Promise<string> => {
      setStorageForTests(storageWithMcp(mcpRecord()));
      const offered = await createTools(
        {
          ...createToolContext(),
          session: {
            principal: {
              kind: "agent",
              accountId: "acct_test",
              agentId: "agent_test",
              chain: chain,
            },
            delivery: { kind: "http" },
          } as never,
        },
        { mcp: { [serverId]: {} } },
      );

      return String(
        await (offered.search__sign_in as unknown as ChannelTestTool).execute(
          {},
          {} as never,
        ),
      );
    };

    expect(
      await told([
        { kind: "user", id: "user_01", channel: "mcp" },
        { kind: "api", keyKind: "account" },
      ]),
    ).not.toContain("the owner of this agent has to connect it");
    expect(
      await told([
        { kind: "user", id: "user_42" },
        { kind: "api", keyKind: "deployment" },
      ]),
    ).toContain("the owner of this agent has to connect it");
  });

  it("surfaces an isError tool result as a thrown error", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    setStorageForTests(storageWithMcp(mcpRecord()));
    setMcpForTests({
      listTools: async function () {
        return [{ name: "query", inputSchema: { type: "object" } }] as never;
      },
      callTool: async function () {
        return {
          content: [{ type: "text", text: "backend down" }],
          isError: true,
        } as never;
      },
    });

    const tools = await createTools(createToolContext(), {
      mcp: { [serverId]: {} },
    });
    await expect(
      (tools.search__query as unknown as ChannelTestTool).execute(
        {},
        {} as never,
      ),
    ).rejects.toThrow("MCP tool search.query failed: backend down");
  });

  it("refuses headers that still carry a ${NAME} ref", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    setStorageForTests(
      storageWithMcp(
        mcpRecord({ headers: { Authorization: "Bearer ${SEARCH_TOKEN}" } }),
      ),
    );
    setMcpForTests({
      listTools: async function () {
        return [] as never;
      },
    });

    await expect(
      createTools(createToolContext(), { mcp: { [serverId]: {} } }),
    ).rejects.toThrow("still carries a ${NAME} ref");
  });

  it("rejects an unknown server id", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    setStorageForTests(storageWithMcp(mcpRecord()));

    await expect(
      createTools(createToolContext(), {
        mcp: { k57unknown0000000000000000000000: {} },
      }),
    ).rejects.toThrow("references an unknown MCP server");
  });

  it("sanitizes remote tool names to the model-safe charset", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    setStorageForTests(storageWithMcp(mcpRecord()));
    setMcpForTests({
      listTools: async function () {
        return [
          { name: "browser.navigate", inputSchema: { type: "object" } },
        ] as never;
      },
    });

    const tools = await createTools(createToolContext(), {
      mcp: { [serverId]: {} },
    });
    expect(Object.keys(tools)).toEqual(["search__browser_navigate"]);
  });

  it("runs a machine row on a lambda sandbox in its VM and needs a command", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    const web = {
      provider: "lambda" as const,
      persistent: true,
      options: { reservationKey: "acct_test:web" },
    };
    const context = {
      ...createToolContext(),
      sandboxes: [{ name: "web", sandbox: web }],
    };
    const machineRow = {
      name: "obscura",
      transport: "machine" as const,
      url: undefined,
      sandbox: "web",
    };
    let listed: McpConnection | undefined;
    setMcpForTests({
      listTools: async function (connection: McpConnection) {
        listed = connection;

        return [{ name: "navigate", inputSchema: { type: "object" as const } }];
      },
    });

    setStorageForTests(
      storageWithMcp(mcpRecord({ ...machineRow, command: ["obscura", "mcp"] })),
    );
    const tools = await createTools(context, { mcp: { [serverId]: {} } });
    expect(Object.keys(tools)).toContain("obscura__navigate");
    expect(listed?.sandbox).toEqual({
      config: web,
      reservation: { reservationKey: "acct_test:web" },
      command: ["obscura", "mcp"],
    });

    setStorageForTests(storageWithMcp(mcpRecord(machineRow)));
    const refused = await createTools(context, {
      mcp: { [serverId]: {} },
    }).then(
      (): string => "registered",
      (error: unknown): string => String(error),
    );
    expect(refused).toContain(
      `config.mcp.${serverId} runs on lambda sandbox "web" and needs command`,
    );
  });

  it("skips a server whose listing fails instead of killing the run", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    setStorageForTests(storageWithMcp(mcpRecord()));
    setMcpForTests({
      listTools: async function () {
        throw new Error("connect ECONNREFUSED");
      },
    });

    const tools = await createTools(createToolContext(), {
      mcp: { [serverId]: {} },
    });
    expect(Object.keys(tools)).toEqual([]);
  });
});

function createToolContext(
  googleSearch: ((options: unknown) => unknown) | undefined = mock(
    (_options: unknown) => ({ provider: "googleSearch" }),
  ),
  modelProviderName: ToolContext["modelProviderName"] = "google",
  dispatchSubagents?: ToolContext["dispatchSubagents"],
): Omit<ToolContext, "config"> {
  return {
    accountId: "acct_test",
    conversationKey: "conversation",
    modelProviderName: modelProviderName,
    modelProvider: {
      tools: {
        googleSearch: googleSearch,
        urlContext: urlContextMock,
      },
    },
    ...(dispatchSubagents ? { dispatchSubagents: dispatchSubagents } : {}),
  };
}

function schedulerToolContext(
  session: Partial<Session> = {},
): Omit<ToolContext, "config"> {
  return {
    ...createToolContext(),
    conversationKey: "acct:acct_test:agent:agent_test:slack:T1:C1",
    session: { agentId: "agent_test", ...session } as unknown as Session,
  };
}

function cronRecord(overrides: Partial<CronRecord> = {}): CronRecord {
  return {
    ...cronSummary(),
    timezone: undefined,
    ...overrides,
  };
}

function cronSummary(): CronRecord {
  return {
    accountId: "acct_test",
    cronId: "cron_test",
    name: "daily-standup",
    agentId: "agent_test",
    events: [{ role: "user", content: "Post the standup summary." }],
    conversationKey: "slack:T1:C1",
    scheduleExpression: "cron(0 9 * * ? *)",
    timezone: "Asia/Ho_Chi_Minh",
    status: "active",
    createdAt: "2026-08-14T00:00:00.000Z",
    updatedAt: "2026-08-14T00:00:00.000Z",
  };
}

function channelToolContext(): ChannelToolContext {
  return {
    actions: {
      sendImages: async function (): Promise<void> {},
      sendSticker: async function (): Promise<void> {},
      sendText: async function (): Promise<void> {},
      sendTyping: async function (): Promise<void> {},
      supportsReactions: true,
      reactToMessage: async function (): Promise<void> {},
    },
    channelName: "test",
    transformText: async function (text: string): Promise<string> {
      return text;
    },
  };
}

function isChannelTestTool(
  candidate: ToolSet[string] | undefined,
): candidate is ToolSet[string] & ChannelTestTool {
  return typeof candidate?.execute === "function";
}

async function channelToolExecute(
  candidate: ToolSet[string] | undefined,
  input: Record<string, unknown>,
): Promise<unknown> {
  if (!isChannelTestTool(candidate)) {
    throw new Error("Expected an executable channel tool");
  }
  const execute: ChannelTestTool["execute"] = candidate.execute;

  return execute(input, {
    toolCallId: "channel-tool-test",
    messages: [],
    context: {},
  });
}

function storageWithCronCreate(create: Storage["crons"]["create"]): Storage {
  return storageWithCronStore({ create: create });
}

function storageWithCrons(
  crons: CronRecord[],
  remove: Storage["crons"]["remove"] = async function (): Promise<boolean> {
    return true;
  },
  update: Storage["crons"]["update"] = async function (): Promise<CronRecord> {
    return cronSummary();
  },
): Storage {
  return storageWithCronStore({
    getById: async function (accountId: string, cronId: string) {
      return (
        crons.find(
          (cron) => cron.accountId === accountId && cron.cronId === cronId,
        ) ?? null
      );
    },
    // Scoped like the by_accountId_and_agentId index, so a leak shows as a foreign task.
    list: async function (accountId: string, agentId?: string) {
      return crons.filter(
        (cron) =>
          cron.accountId === accountId &&
          (agentId === undefined || cron.agentId === agentId),
      );
    },
    remove: remove,
    update: update,
  });
}

function storageWithCronStore(crons: Partial<Storage["crons"]>): Storage {
  return {
    accounts: {} as never,
    agents: {} as never,
    budgets: {} as never,
    channelRecords: {} as never,
    agentDeployments: {} as never,
    crons: crons as Storage["crons"],
    sandboxConfigs: {} as never,
    workspaceConfigs: {} as never,
    agentPolicies: {} as never,
    accountHooks: {} as never,
    machineConnections: {} as never,
    machineKeys: {} as never,
    mcp: {} as never,
    connections: {} as never,
    roleSessions: {} as never,
    accountApiKeys: {} as never,
    taskUsage: {} as never,
    auditLedger: {
      append: async (): Promise<void> => {},
      recordTraceReveal: async (): Promise<boolean> => false,
    },
  };
}

// JPEG SOI, one 0xFF fill byte, then the SOF0 frame header that names the size.
function jpegHeader(width: number, height: number): string {
  const frame = Buffer.alloc(20);
  frame.set([0xff, 0xd8, 0xff, 0xff, 0xc0, 0x00, 0x11, 0x08]);
  frame.writeUInt16BE(height, 8);
  frame.writeUInt16BE(width, 10);

  return frame.toString("base64");
}

function pngHeader(width: number, height: number): string {
  const header = Buffer.alloc(33);
  header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  header.write("IHDR", 12, "latin1");
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);

  return header.toString("base64");
}

function mcpRecord(overrides: Partial<McpRecord> = {}): McpRecord {
  return {
    accountId: "acct_test",
    serverId: "k57mcpserver00000000000000000000",
    projectId: "proj_test",
    stageId: "stage_test",
    name: "search",
    transport: "http",
    url: "https://mcp.example.com/mcp",
    status: "active",
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    ...overrides,
  };
}

function storageWithMcp(record: McpRecord): Storage {
  return {
    ...storageWithCronStore({}),
    mcp: {
      getById: async function (
        accountId: string,
        serverId: string,
      ): Promise<McpRecord | null> {
        return record.accountId === accountId && record.serverId === serverId
          ? record
          : null;
      },
      removeAllForAccount: async function (): Promise<number> {
        return 0;
      },
      loadExplorerToken: async (): Promise<null> => null,
      loadConnection: async (): Promise<null> => null,
      setConnection: async (): Promise<boolean> => false,
      saveRefreshedConnection: async (): Promise<boolean> => false,
      disconnect: async (): Promise<boolean> => false,
    },
  };
}

function sandboxContext(
  workspaces: Array<{
    name: string;
    workspaceId: string;
    namespace: string;
  }> = [],
  permissionMode: SandboxPermissionMode = "ask",
): Omit<ToolContext, "config"> {
  return {
    accountId: "acct_test",
    conversationKey: "conversation",
    sandboxes: [
      {
        name: "agent-sandbox",
        sandbox: { provider: "lambda", permissionMode: permissionMode },
      },
    ],
    workspaces: workspaces.map((workspace): ResolvedWorkspace => ({
      ...workspace,
      config: { storage: { provider: "s3" } },
      sandbox: { provider: "lambda", permissionMode: permissionMode },
    })),
    modelProviderName: "google",
    modelProvider: { tools: { urlContext: urlContextMock } },
  };
}

async function approvalStatus(
  toolName: string,
  input: Record<string, unknown>,
  ctx: {
    workspaces?: unknown[];
    sandboxes?: unknown[];
    approvalRequirements?: Map<string, true>;
  },
): Promise<ToolApprovalStatus> {
  const { compatibilityApprovalStatus } =
    await import("../src/harness/policy.ts");

  return compatibilityApprovalStatus(toolName, input, {
    configuredApprovals: ctx.approvalRequirements ?? new Map(),
    workspaces: (ctx.workspaces ?? []) as never,
    ...(ctx.sandboxes ? { sandboxes: ctx.sandboxes as never } : {}),
  });
}

// v7 approval lives on harness toolApproval; a definition without needsApproval is false.
async function needsApproval(
  entry: unknown,
  input: Record<string, unknown> = {},
): Promise<boolean> {
  const value = (entry as { needsApproval?: unknown }).needsApproval;
  if (typeof value === "function") {
    return Boolean(await value(input, { toolCallId: "t", messages: [] }));
  }

  return value === true;
}
