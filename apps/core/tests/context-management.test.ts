import { APICallError } from "@ai-sdk/provider";
import { type GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  it,
  mock,
  setSystemTime,
  spyOn,
} from "bun:test";
import * as actualAi from "ai";
import type {
  JSONValue,
  ModelMessage,
  ToolCallPart,
  ToolResultPart,
  UserContent,
} from "ai";
import { convexToJson, getConvexSize, jsonToConvex } from "convex/values";
import type {
  Session,
  StoredConversationEventPage,
  TurnContextSnapshot,
} from "../src/harness/session.ts";
import type { AsyncToolDelivery } from "../src/harness/async-tool-result.ts";
import type { AgentConfig } from "../src/shared/domain/agent-config.ts";
import * as actualS3 from "../src/shared/s3.ts";

const ORIGINAL_ENV = { ...process.env };
// Taken before the module mock below replaces it.
const realReadS3TextHead = actualS3.readS3TextHead;
const INDEX_LINE = "- [fact](fact.md) - a saved fact\n";
const MIB = 1024 * 1024;

type StoredRow = StoredConversationEventPage["page"][number];

interface ConversationReadArgs {
  beforeCursor?: string;
  fromSystemPrefix?: string;
  role?: string;
  stopAtRole?: string;
}
const googleModelMock = mock((modelId: string) => ({
  provider: "google",
  modelId: modelId,
}));
const createGoogleMock = mock((_options: unknown) => googleModelMock);
const SUMMARY_USAGE = { inputTokens: 30, outputTokens: 6, totalTokens: 36 };
const generateTextMock = mock(
  async (_options: { messages: Array<{ content: string }> }) => ({
    text: "Earlier context summary.",
    usage: SUMMARY_USAGE,
  }),
);
const readS3TextMock = mock(
  async (
    _bucket: string,
    _key: string,
    _maxBytes: number,
    _access?: actualS3.S3Access,
  ): Promise<string> => {
    const error = new Error("not found") as Error & {
      name: string;
      $metadata: { httpStatusCode: number };
    };
    error.name = "NoSuchKey";
    error.$metadata = { httpStatusCode: 404 };
    throw error;
  },
);
const getAgentMock = mock(async (_accountId: string, agentId: string) => ({
  accountId: "acct",
  agentId: agentId,
  name: "Research assistant",
  description: "Specialized research agent",
  status: "active" as const,
  config: {},
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
}));

await mock.module("@ai-sdk/google", () => ({
  createGoogle: createGoogleMock,
  createGoogleGenerativeAI: createGoogleMock,
}));

await mock.module("ai", () => ({
  ...actualAi,
  generateText: generateTextMock,
}));

await mock.module("../src/shared/s3.ts", () => ({
  ...actualS3,
  isMissingS3Error: (error: unknown) =>
    typeof error === "object" &&
    error !== null &&
    "$metadata" in error &&
    (error as { $metadata?: { httpStatusCode?: number } }).$metadata
      ?.httpStatusCode === 404,
  readS3Text: readS3TextMock,
  readS3TextHead: readS3TextMock,
  readS3Bytes: mock(async () => new Uint8Array()),
  writeS3Object: mock(async () => 0),
  s3ObjectExists: mock(async () => false),
  listS3Prefix: mock(async () => []),
  deleteS3Object: mock(async () => {}),
  deleteS3Prefix: mock(async () => 0),
  copyS3Object: mock(async () => {}),
  ensureS3DirectoryMarkers: mock(async () => {}),
}));

let workspaceHarnessEnabled = true;
const testStorage = () =>
  ({
    agents: { getById: getAgentMock },
    sandboxConfigs: { getById: async () => null },
    workspaceConfigs: {
      getById: async (_accountId: string, workspaceId: string) => ({
        accountId: "acct",
        workspaceId: workspaceId,
        name: "default",
        config: {
          storage: { provider: "s3" },
          harness: { workspace: { enabled: workspaceHarnessEnabled } },
        },
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    },
  }) as never;

const { setStorageForTests } = await import("../src/shared/storage.ts");

const compactingAgentConfig = {
  provider: {
    google: {
      apiKey: "google-key",
    },
  },
  model: {
    provider: "google" as const,
    modelId: "gemini-test",
  },
  session: {
    autoCompaction: {
      enabled: true,
      maxContextLength: 1,
    },
  },
};
setStorageForTests(testStorage());

afterEach(async () => {
  const { forgetMemoryIndexSnapshots } =
    await import("../src/harness/session.ts");
  forgetMemoryIndexSnapshots("conversation");
  forgetMemoryIndexSnapshots("other-conversation");
  process.env = { ...ORIGINAL_ENV };
  setSystemTime();
  generateTextMock.mockClear();
  googleModelMock.mockClear();
  createGoogleMock.mockClear();
  readS3TextMock.mockImplementation(async () => {
    const error = new Error("not found") as Error & {
      name: string;
      $metadata: { httpStatusCode: number };
    };
    error.name = "NoSuchKey";
    error.$metadata = { httpStatusCode: 404 };
    throw error;
  });
  readS3TextMock.mockClear();
  getAgentMock.mockClear();
  workspaceHarnessEnabled = true;
  setStorageForTests(testStorage());
});

afterAll(() => {
  setStorageForTests(null);
});

describe("session system context", () => {
  it("uses only developer-provided system context", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    const session = await newSession({
      agent: {
        system: "Agent-specific prompt.",
      },
    });

    const turnContext = await session.createEphemeralTurnContext([
      { role: "user", content: "hello" },
    ]);

    expect(turnContext.system).toEqual([
      {
        role: "system",
        content: "Agent-specific prompt.",
      },
    ]);
  });

  it("preserves agent-level system message events", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    const session = await newSession({
      agent: {
        system: [
          {
            role: "system",
            content: "Use cached policy.",
            providerOptions: {
              anthropic: { cacheControl: { type: "ephemeral" } },
            },
          },
        ],
      },
    });

    const turnContext = await session.createEphemeralTurnContext([
      { role: "user", content: "hello" },
    ]);

    expect(turnContext.system).toEqual([
      {
        role: "system",
        content: "Use cached policy.",
        providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
      },
    ]);
  });

  it("lists the predefined subagents by agentId", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    const session = await newSession({
      subagent: {
        enabled: true,
        allowed: ["agent_research"],
      },
    });

    const turnContext = await session.createEphemeralTurnContext([
      { role: "user", content: "research" },
    ]);
    const subagentPrompt = turnContext.system.find((message) =>
      message.content.includes("<subagent>"),
    )?.content;

    expect(subagentPrompt).toContain(
      "- agent_research (Research assistant): Specialized research agent",
    );
    expect(subagentPrompt).not.toContain("omit agentId");
  });

  it("tells an agent with no predefined subagents to omit agentId", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    const session = await newSession({ subagent: { enabled: true } });

    const turnContext = await session.createEphemeralTurnContext([
      { role: "user", content: "research" },
    ]);

    expect(
      turnContext.system.some((message) =>
        message.content.includes("- none, so omit agentId"),
      ),
    ).toBe(true);
  });

  it("keeps the clock out of the system prompt and in the environment block", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    const session = await newSession({
      scheduler: { enabled: true },
    });

    const turnContext = await session.createEphemeralTurnContext([
      { role: "user", content: "remind me at 8:45 tonight" },
    ]);
    const schedulerPrompt = turnContext.system.find((message) =>
      message.content.includes("<scheduler>"),
    )?.content;
    const environment = session.environmentText();

    // A timestamp in the system prompt would break the prompt cache; it goes in <environment>.
    expect(schedulerPrompt).toContain("The current time is in <environment>");
    expect(schedulerPrompt).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(environment).toMatch(
      /^<environment>\n[\s\S]*now: \w+day, \d{4}-\d{2}-\d{2}T[\d:.]+Z \(UTC\)[\s\S]*<\/environment>$/,
    );
  });

  it("reads the clock for each pass, not once per session", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    const session = await newSession({});

    setSystemTime(new Date("2026-10-10T10:21:58.000Z"));
    const firstPass = session.environmentText();
    setSystemTime(new Date("2026-10-10T10:30:05.000Z"));
    const continuationPass = session.environmentText();

    expect(firstPass).toContain("now: Saturday, 2026-10-10T10:21:58.000Z");
    expect(continuationPass).toContain(
      "now: Saturday, 2026-10-10T10:30:05.000Z",
    );
  });

  it("withholds the scheduling clock until the agent opts in", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    const session = await newSession({});

    const turnContext = await session.createEphemeralTurnContext([
      { role: "user", content: "hello" },
    ]);

    expect(
      turnContext.system.some((message) =>
        message.content.includes("<scheduler>"),
      ),
    ).toBe(false);
  });

  it("loads existing workspace memory separately from optional harness guidance", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    readS3TextMock.mockResolvedValue("Remember stable project facts.");

    const enabledSession = await newSession({
      workspaces: [{ name: "default", workspaceId: "ws_a" }],
    });
    const enabledContext = await enabledSession.createEphemeralTurnContext([
      { role: "user", content: "hello" },
    ]);
    const memoryPrompt = enabledContext.system.find((message) =>
      message.content.includes("Current memory index"),
    )?.content;
    const workspacePrompt = enabledContext.system.find((message) =>
      message.content.includes("<workspace>"),
    )?.content;
    expect(memoryPrompt).toContain("Remember stable project facts.");
    // No sandbox in this mock: a read-only workspace, so no memory_save and no <memory> block.
    expect(workspacePrompt).toContain("read, glob");
    expect(workspacePrompt).toContain("[read-only");
    expect(workspacePrompt).not.toContain("write");
    expect(workspacePrompt).not.toContain("MEMORY.md");
    expect(readS3TextMock).toHaveBeenCalledWith(
      "filesystem",
      expect.stringContaining("/memory/MEMORY.md"),
      MIB + 1,
      undefined,
    );
    expect(
      enabledContext.system.some((message) =>
        message.content.startsWith("<memory>"),
      ),
    ).toBe(false);
  });

  it.each([
    [2 * 1024 * MIB, Math.floor((MIB + 1) / INDEX_LINE.length), true],
    [INDEX_LINE.length * 3_100, 3_100, false],
    [1.5 * MIB, Math.floor((MIB + 1) / INDEX_LINE.length), true],
  ])(
    "loads a %p byte memory index with one ranged read",
    async (size, lines, cut): Promise<void> => {
      process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
      readS3TextMock.mockImplementation(realReadS3TextHead);
      const send = spyOn(S3Client.prototype, "send").mockImplementation((async (
        command: GetObjectCommand,
      ) => {
        const range = /^bytes=0-(\d+)$/.exec(command.input.Range ?? "");
        if (!range) throw new Error("read the index without a range");
        const length = Math.min(size, Number(range[1]) + 1);
        const text = INDEX_LINE.repeat(
          Math.ceil(length / INDEX_LINE.length),
        ).slice(0, length);

        return {
          ContentLength: length,
          Body: { transformToString: async (): Promise<string> => text },
        };
      }) as never);

      const session = await newSession({
        workspaces: [{ name: "default", workspaceId: "ws_a" }],
      });
      const context = await session
        .createEphemeralTurnContext([{ role: "user", content: "hello" }])
        .finally(() => send.mockRestore());
      const note = cut
        ? "(index cut at 1 MiB: later entries were not loaded. Shorten it to one line per memory.)"
        : "";

      expect(
        context.system.find((message) =>
          message.content.includes("Current memory index"),
        )?.content,
      ).toBe(
        `Current memory index (memory/MEMORY.md) for this conversation:\n\n${`${INDEX_LINE.repeat(lines)}${note}`.trimEnd()}`,
      );
    },
  );

  it("keeps a conversation's memory index while its cache is warm, then reloads it", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    const { forgetMemoryIndexSnapshots } =
      await import("../src/harness/session.ts");
    const config = { workspaces: [{ name: "default", workspaceId: "ws_a" }] };
    const indexIn = async (conversationKey?: string): Promise<string> => {
      const session = await newSession(config, conversationKey);
      const context = await session.createEphemeralTurnContext([
        { role: "user", content: "hello" },
      ]);

      return (
        context.system.find((message) =>
          message.content.includes("Current memory index"),
        )?.content ?? ""
      );
    };

    setSystemTime(new Date("2026-11-16T10:00:00Z"));
    readS3TextMock.mockResolvedValue("- [a](a.md) — first");
    expect(await indexIn()).toContain("first");
    readS3TextMock.mockResolvedValue("- [a](a.md) — second");
    // Each warm use restarts the 5 minutes, as a cache read restarts the TTL.
    setSystemTime(new Date("2026-11-16T10:04:00Z"));
    expect(await indexIn()).toContain("first");
    setSystemTime(new Date("2026-11-16T10:08:59Z"));
    expect(await indexIn()).toContain("first");
    // Another conversation loads its own copy.
    expect(await indexIn("other-conversation")).toContain("second");
    setSystemTime(new Date("2026-11-16T10:14:00Z"));
    expect(await indexIn()).toContain("second");

    readS3TextMock.mockResolvedValue("- [a](a.md) — third");
    forgetMemoryIndexSnapshots("conversation");
    expect(await indexIn()).toContain("third");
  });

  it("keeps the memory index warm through a long run, but no longer than an hour", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    const config = { workspaces: [{ name: "default", workspaceId: "ws_a" }] };
    const prompt = [{ role: "user" as const, content: "hello" }];
    const indexOf = (system: { content: string }[]): string =>
      system.find((message) => message.content.includes("Current memory index"))
        ?.content ?? "";

    setSystemTime(new Date("2026-11-16T10:00:00Z"));
    readS3TextMock.mockResolvedValue("- [a](a.md) — first");
    const longRun = await newSession(config);
    await longRun.createEphemeralTurnContext(prompt);
    readS3TextMock.mockResolvedValue("- [a](a.md) — second");
    // Model steps every 4 minutes for 8 minutes keep the snapshot warm.
    setSystemTime(new Date("2026-11-16T10:04:00Z"));
    await longRun.createEphemeralTurnContext(prompt);
    setSystemTime(new Date("2026-11-16T10:08:00Z"));
    await longRun.createEphemeralTurnContext(prompt);
    setSystemTime(new Date("2026-11-16T10:12:30Z"));
    expect(
      indexOf(
        (await (await newSession(config)).createEphemeralTurnContext(prompt))
          .system,
      ),
    ).toContain("first");

    // Kept warm every 4 minutes, it still reloads once the load is an hour old.
    for (let minute = 16; minute < 60; minute += 4) {
      setSystemTime(
        new Date(`2026-11-16T10:${String(minute).padStart(2, "0")}:00Z`),
      );
      await (await newSession(config)).createEphemeralTurnContext(prompt);
    }
    setSystemTime(new Date("2026-11-16T11:00:00Z"));
    expect(
      indexOf(
        (await (await newSession(config)).createEphemeralTurnContext(prompt))
          .system,
      ),
    ).toContain("second");
  });

  it("adds <memory> guidance only when a sandbox-backed workspace exposes memory_save", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";

    const storageWithSandbox = (workspaceConfig: Record<string, unknown>) =>
      ({
        ...(testStorage() as object),
        sandboxConfigs: {
          getById: async (_accountId: string, sandboxId: string) => ({
            accountId: "acct",
            sandboxId: sandboxId,
            name: "lambda",
            config: { provider: "lambda", network: { mode: "deny-all" } },
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          }),
        },
        workspaceConfigs: {
          getById: async (_accountId: string, workspaceId: string) => ({
            accountId: "acct",
            workspaceId: workspaceId,
            name: "default",
            config: workspaceConfig,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          }),
        },
      }) as never;

    setStorageForTests(storageWithSandbox({ storage: { provider: "s3" } }));
    const writable = await newSession(
      {
        sandboxes: ["sb_1"],
        workspaces: [{ name: "default", workspaceId: "ws_a" }],
      },
      "acct:acct_1:agent:agent_1:slack:T1:C2:11.22",
    );
    const writableContext = await writable.createEphemeralTurnContext([
      { role: "user", content: "hello" },
    ]);
    const memoryGuidance = writableContext.system.find((message) =>
      message.content.startsWith("<memory>"),
    )?.content;
    expect(memoryGuidance).toContain(
      'this conversation\'s scope is "slack:T1:C2"',
    );
    expect(memoryGuidance).toContain("memory/MEMORY.md");
    expect(memoryGuidance).not.toContain("Today is");
    const workspacePrompt = writableContext.system.find((message) =>
      message.content.includes("<workspace>"),
    )?.content;
    // <memory> alone says how to save, so the two blocks cannot disagree.
    expect(workspacePrompt).toContain("TASKS.md");
    expect(workspacePrompt).not.toContain("memory");

    // harness.memory opt-out drops the guidance and the index, even when the file exists.
    setStorageForTests(
      storageWithSandbox({
        storage: { provider: "s3" },
        harness: { memory: { enabled: false } },
      }),
    );
    readS3TextMock.mockResolvedValue("MUST NOT REACH THE MODEL");
    const optedOut = await newSession(
      {
        sandboxes: ["sb_1"],
        workspaces: [{ name: "default", workspaceId: "ws_a" }],
      },
      "acct:acct_1:agent:agent_1:slack:T1:C2:11.22",
    );
    const optedOutContext = await optedOut.createEphemeralTurnContext([
      { role: "user", content: "hello" },
    ]);
    expect(
      optedOutContext.system.some((message) =>
        message.content.startsWith("<memory>"),
      ),
    ).toBe(false);
    expect(
      optedOutContext.system.some((message) =>
        message.content.includes("MUST NOT REACH THE MODEL"),
      ),
    ).toBe(false);
    const optedOutWorkspacePrompt = optedOutContext.system.find((message) =>
      message.content.includes("<workspace>"),
    )?.content;
    expect(optedOutWorkspacePrompt).toContain("Do not create memory files");
    expect(optedOutWorkspacePrompt).not.toContain("memory_save");
  });

  it("allows disabling workspace harness guidance without disabling MEMORY.md loading", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    readS3TextMock.mockResolvedValue("Keep this in context.");
    workspaceHarnessEnabled = false;
    const disabledSession = await newSession({
      workspaces: [{ name: "default", workspaceId: "ws_a" }],
    });
    const disabledContext = await disabledSession.createEphemeralTurnContext([
      { role: "user", content: "hello" },
    ]);
    expect(
      disabledContext.system.some((message) =>
        message.content.includes("<workspace>"),
      ),
    ).toBe(false);
    expect(
      disabledContext.system.some((message) =>
        message.content.includes("Keep this in context."),
      ),
    ).toBe(true);
  });

  it("drops the workspace prompt when an AI SDK harness owns the run", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    setStorageForTests({
      ...(testStorage() as object),
      sandboxConfigs: {
        getById: async (_accountId: string, sandboxId: string) => ({
          accountId: "acct",
          sandboxId: sandboxId,
          name: "lambda",
          config: { provider: "lambda", network: { mode: "deny-all" } },
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        }),
      },
    } as never);
    const harnessSession = await newSession(
      {
        harness: { type: "codex" },
        sandboxes: ["sb_1"],
        workspaces: [{ name: "default", workspaceId: "ws_a" }],
      },
      "acct:acct_1:agent:agent_1:slack:T1:C2:11.22",
    );
    const harnessContext = await harnessSession.createEphemeralTurnContext([
      { role: "user", content: "hello" },
    ]);
    expect(
      harnessContext.system.some((message) =>
        message.content.includes("<workspace>"),
      ),
    ).toBe(false);
    // memory_save collides with no adapter builtin, so its block still applies.
    expect(
      harnessContext.system.some((message) =>
        message.content.startsWith("<memory>"),
      ),
    ).toBe(true);
  });
});

describe("session pruning", () => {
  it("keeps an earlier tool's image when its call is pruned", async () => {
    const { pruneSessionMessages } = await import("../src/harness/pruning.ts");
    const screenshot = {
      type: "file" as const,
      mediaType: "image/png",
      data: { type: "data" as const, data: new Uint8Array([1]) },
    };
    const messages: actualAi.ModelMessage[] = [
      { role: "user", content: "take a screenshot" },
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "c1", toolName: "shot", input: {} },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "c1",
            toolName: "shot",
            output: {
              type: "content",
              value: [
                screenshot,
                { type: "file-data", data: "AQ==", mediaType: "image/jpeg" },
                // A link may expire, so it goes with its pruned call.
                { type: "image-url", url: "https://cdn.example.com/a.png" },
              ],
            },
          },
        ],
      },
      { role: "assistant", content: "OK" },
      { role: "user", content: "what number was on the button?" },
    ];

    expect(pruneSessionMessages(messages, {})).toEqual([
      { role: "user", content: "take a screenshot" },
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "[called shot {}; call and result pruned from history]",
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "Images a tool returned earlier:" },
          {
            type: "image",
            image: new Uint8Array([1]),
            mediaType: "image/png",
          },
          { type: "image", image: "AQ==", mediaType: "image/jpeg" },
        ],
      },
      { role: "assistant", content: "OK" },
      { role: "user", content: "what number was on the button?" },
    ]);
  });

  it("strips completed assistant reasoning even when pruning is disabled", async () => {
    const { pruneSessionMessages } = await import("../src/harness/pruning.ts");
    const messages = [
      { role: "user", content: "hello" },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "private scratch work" },
          { type: "text", text: "visible answer" },
        ],
      },
    ] as actualAi.ModelMessage[];

    expect(
      pruneSessionMessages(messages, {
        session: { pruning: { enabled: false } },
      }),
    ).toEqual([
      { role: "user", content: "hello" },
      {
        role: "assistant",
        content: [{ type: "text", text: "visible answer" }],
      },
    ]);
  });

  it("keeps reasoning on a stored-item provider, whose message replay needs it", async () => {
    const { pruneSessionMessages } = await import("../src/harness/pruning.ts");
    const messages = [
      { role: "user", content: "hello" },
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "",
            providerOptions: { openai: { itemId: "rs_1" } },
          },
          {
            type: "text",
            text: "visible answer",
            providerOptions: { openai: { itemId: "msg_1" } },
          },
        ],
      },
    ] as actualAi.ModelMessage[];

    expect(
      pruneSessionMessages(messages, {
        model: { provider: "openai", modelId: "gpt-5.6" },
      }),
    ).toEqual(messages);
  });

  it("keeps an old tool call on a stored-item provider and marks where it pruned one elsewhere", async () => {
    const { pruneSessionMessages } = await import("../src/harness/pruning.ts");
    const messages = [
      { role: "user", content: "list files" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "tool-call-1",
            toolName: "bash",
            input: { shell: "ls" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tool-call-1",
            toolName: "bash",
            output: { type: "text", value: "file.txt" },
          },
        ],
      },
      { role: "assistant", content: "one file" },
      { role: "user", content: "thanks" },
    ] as actualAi.ModelMessage[];

    expect(
      pruneSessionMessages(messages, {
        model: { provider: "openai", modelId: "gpt-5.6" },
      }),
    ).toEqual(messages);
    expect(
      pruneSessionMessages(messages, {
        model: { provider: "google", modelId: "gemini-test" },
      }),
    ).toEqual([
      messages[0],
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: '[called bash {"shell":"ls"}; call and result pruned from history]',
          },
        ],
      },
      messages[3],
      messages[4],
    ] as actualAi.ModelMessage[]);
  });

  it("marks only the calls it prunes, cut on code points", async () => {
    const { pruneSessionMessages } = await import("../src/harness/pruning.ts");
    const command = `${"a".repeat(107)}🐝b`;
    const messages = [
      { role: "user", content: "search and echo" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "search-1",
            toolName: "web_search",
            input: { query: "bees" },
            providerExecuted: true,
          },
          {
            type: "tool-result",
            toolCallId: "search-1",
            toolName: "web_search",
            output: { type: "json", value: [] },
          },
          {
            type: "tool-call",
            toolCallId: "echo-1",
            toolName: "bash",
            input: { command: command },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "echo-1",
            toolName: "bash",
            output: { type: "text", value: "ok" },
          },
        ],
      },
      { role: "user", content: "thanks" },
    ] as actualAi.ModelMessage[];

    expect(pruneSessionMessages(messages, {})[1]).toEqual({
      role: "assistant",
      content: [
        {
          type: "text",
          text: '[called web_search {"query":"bees"}; call and result pruned from history]',
        },
        {
          type: "text",
          text: `[called bash {"command":"${"a".repeat(107)}🐝...; call and result pruned from history]`,
        },
      ],
    });
    expect(pruneSessionMessages(messages, {}, false)).toEqual([
      messages[0],
      messages[3],
    ] as actualAi.ModelMessage[]);
    // The call whose result sits in the kept tail stays, unmarked.
    expect(pruneSessionMessages(messages.slice(0, 3), {})[1]).toEqual({
      role: "assistant",
      content: [
        {
          type: "text",
          text: '[called web_search {"query":"bees"}; call and result pruned from history]',
        },
        {
          type: "tool-call",
          toolCallId: "echo-1",
          toolName: "bash",
          input: { command: command },
        },
      ],
    });
  });

  it("prunes calls like the AI SDK, minus calls the last message approves", async () => {
    const { pruneSessionMessages } = await import("../src/harness/pruning.ts");
    const messages = [
      { role: "user", content: "run both" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "running" },
          {
            type: "tool-call",
            toolCallId: "old-1",
            toolName: "bash",
            input: { command: "ls" },
          },
          {
            type: "tool-call",
            toolCallId: "gated-1",
            toolName: "bash",
            input: { command: "rm a" },
          },
          {
            type: "tool-approval-request",
            approvalId: "approval-1",
            toolCallId: "gated-1",
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "old-1",
            toolName: "bash",
            output: { type: "text", value: "a" },
          },
        ],
      },
      { role: "user", content: "" },
      {
        role: "tool",
        content: [
          {
            type: "tool-approval-response",
            approvalId: "approval-1",
            approved: false,
          },
        ],
      },
      { role: "user", content: [] },
    ] as actualAi.ModelMessage[];
    // The trailing empty message drops first, so the approval response is the kept tail.
    const sdkPruned = actualAi.pruneMessages({
      messages: messages.filter(
        (message): boolean => message.content.length > 0,
      ),
      toolCalls: "before-last-1-messages",
      emptyMessages: "remove",
    });

    expect(pruneSessionMessages(messages, {}, false)).toEqual(sdkPruned);
    expect(pruneSessionMessages(messages, {})[1]).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "running" },
        {
          type: "text",
          text: '[called bash {"command":"ls"}; call and result pruned from history]',
        },
        {
          type: "tool-call",
          toolCallId: "gated-1",
          toolName: "bash",
          input: { command: "rm a" },
        },
        {
          type: "tool-approval-request",
          approvalId: "approval-1",
          toolCallId: "gated-1",
        },
      ],
    });
  });

  it("keeps approval tool calls when the latest message is an approval response", async () => {
    const { pruneSessionMessages } = await import("../src/harness/pruning.ts");
    const messages = [
      { role: "user", content: "delete a file" },
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "approval resume reasoning",
          },
          {
            type: "tool-call",
            toolCallId: "tool-call-1",
            toolName: "bash",
            input: { shell: "rm file.txt" },
          },
          {
            type: "tool-approval-request",
            approvalId: "approval-1",
            toolCallId: "tool-call-1",
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-approval-response",
            approvalId: "approval-1",
            approved: true,
          },
        ],
      },
    ] as actualAi.ModelMessage[];

    expect(pruneSessionMessages(messages, {})).toEqual(messages);
  });
});

describe("stored item persistence", () => {
  const assistantWithReasoning: actualAi.AssistantModelMessage = {
    role: "assistant",
    content: [
      { type: "reasoning", text: "scratch work" },
      { type: "text", text: "answer" },
    ],
  };

  it("stores reasoning for a provider that will replay it", async () => {
    const { createStoredEventFromModelMessage } =
      await import("../src/harness/session.ts");

    const event = createStoredEventFromModelMessage(
      assistantWithReasoning,
      "event",
      { model: "openai/gpt-5.6-luna", retainsReasoning: true },
    );

    expect(event).toEqual({
      version: 1,
      sourceEventId: "event",
      model: "openai/gpt-5.6-luna",
      message: assistantWithReasoning,
    });
  });

  it("writes a two-message step in one fenced mutation", async () => {
    const { Session } = await import("../src/harness/session.ts");
    const { runtime } = await import("../src/shared/convex/runtime.ts");
    const originalMutate = runtime.mutate.bind(runtime);
    const mutate = mock(
      async (_name: string, _args: Record<string, unknown>) => null,
    );
    runtime.mutate = mutate as typeof runtime.mutate;
    try {
      const session = new Session({
        eventId: "event",
        conversationKey: "conversation",
        accountId: "acct",
        agentId: "agent",
        agentConfig: {},
        ownerGeneration: 3,
      });
      const cursors = await session.persistModelMessages([
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "tool-call-1",
              toolName: "bash",
              input: { shell: "ls" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "tool-call-1",
              toolName: "bash",
              output: { type: "text", value: "file.txt" },
            },
          ],
        },
      ]);

      expect(mutate).toHaveBeenCalledTimes(1);
      expect(mutate.mock.calls[0]?.[0]).toBe("appendFencedConversationEvent");
      expect(mutate.mock.calls[0]?.[1]).toMatchObject({
        ownerEventId: "event",
        ownerGeneration: 3,
        events: [
          { cursor: cursors[0], event: { message: { role: "assistant" } } },
          { cursor: cursors[1], event: { message: { role: "tool" } } },
        ],
      });
    } finally {
      runtime.mutate = originalMutate;
    }
  });

  it("stores a tool input key Convex refuses and replays it unchanged", async () => {
    const { runtime } = await import("../src/shared/convex/runtime.ts");
    const originalMutate = runtime.mutate.bind(runtime);
    const filters = { folder: { $startsWith: "documents/papers/" }, "~tag": 1 };
    const step: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "kb__search",
            input: { query: "BERT", filters: filters },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "kb__search",
            output: { type: "json", value: { applied: filters } },
          },
        ],
      },
    ];
    const stored: StoredRow[] = [];
    let writes = 0;
    runtime.mutate = (async (
      _name: string,
      args: Parameters<typeof runtime.mutate<"stepIngressBoundary">>[1],
    ) => {
      // The Convex client's wire conversion, run on every argument.
      const wire = jsonToConvex(convexToJson(args)) as typeof args;
      writes += 1;
      // The step write fails before it commits, so the lease release writes its rows again.
      if (writes === 1) throw new Error("network");
      stored.push(...(wire.events ?? []));

      return null;
    }) as typeof runtime.mutate;
    try {
      const { Session } = await import("../src/harness/session.ts");
      const session = new Session({
        eventId: "event",
        conversationKey: "conversation",
        accountId: "acct",
        agentId: "agent",
        agentConfig: {},
        ownerGeneration: 3,
      });
      await expect(session.stepBoundary(step)).rejects.toThrow("network");
      await session.flushPendingStoredEvents();
    } finally {
      runtime.mutate = originalMutate;
    }
    expect(JSON.stringify(stored)).toContain(
      '{"~":"[\\"$startsWith\\"]","~0":"documents/papers/"}',
    );
    const history = await stubHistory([
      row({ role: "user", content: "search" }),
      ...stored,
    ]);
    try {
      const session = await newSession({});
      const turn = await session.createTurnContext();

      expect(turn.messages.slice(1)).toEqual(step);
    } finally {
      history.restore();
    }
  });

  it.each<[string, ModelMessage]>([
    // 720 KB as JSON, 1.17 MB to Convex: every number is 9 bytes.
    ["numbers", toolResult(rows(90_000, { a: 1 }))],
    // 910 KB to Convex, more once each `$` key is escaped.
    ["refused keys", toolResult(rows(70_000, { $: 1 }))],
    // 736 KB to Convex, 1.2 MB once a `$` key elsewhere in the message escapes each object.
    [
      "escaped shapes beside a refused key",
      toolResult(rows(32_000, { "~": '["a"]', "~0": 1 }), { $meta: {} }),
    ],
    [
      "an array over 8,192 items",
      toolResult(Array.from({ length: 8_193 }, () => 1)),
    ],
    ["a result nested past Convex's depth", toolResult(nested(11))],
    // The rest of the message leaves less than the whole cap.
    [
      "a large providerOptions",
      toolResult("y".repeat(760 * 1024), {
        meta: { note: "x".repeat(300 * 1024) },
      }),
    ],
    // Options on the output, beside the value the cut measures.
    [
      "large output options",
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "kb__search",
            output: {
              type: "text",
              value: "y".repeat(740 * 1024),
              providerOptions: { meta: { note: "x".repeat(350 * 1024) } },
            },
          },
        ],
      },
    ],
    // A provider-executed result rides the assistant message.
    [
      "a provider-executed result",
      {
        role: "assistant",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "web_search",
            output: {
              type: "json",
              value: rows(90_000, { a: 1 }),
            },
          },
        ],
      },
    ],
  ])(
    "keeps a step with %s under Convex's document limit",
    async (_, message) => {
      const { runtime } = await import("../src/shared/convex/runtime.ts");
      const originalMutate = runtime.mutate.bind(runtime);
      const sizes: number[] = [];
      runtime.mutate = (async (
        _name: string,
        args: Parameters<typeof runtime.mutate<"appendConversationEvent">>[1],
      ) => {
        convexToJson(args);
        sizes.push(...args.events.map((row) => getConvexSize(row.event)));
        for (const row of args.events) {
          const shape = shapeOf(row);
          expect(shape.depth).toBeLessThanOrEqual(16);
          expect(shape.items).toBeLessThanOrEqual(8_192);
        }

        return null;
      }) as typeof runtime.mutate;
      try {
        const session = await newSession({});
        await session.persistModelMessages([message]);
      } finally {
        runtime.mutate = originalMutate;
      }

      expect(sizes).toHaveLength(1);
      expect(sizes[0]).toBeLessThan(1024 * 1024 - 4096);
    },
  );

  it("keeps a result whose JSON is over its share but whose Convex size fits", async () => {
    const { runtime } = await import("../src/shared/convex/runtime.ts");
    const originalMutate = runtime.mutate.bind(runtime);
    const stored: unknown[] = [];
    runtime.mutate = (async (
      _name: string,
      args: Parameters<typeof runtime.mutate<"appendConversationEvent">>[1],
    ) => {
      stored.push(...args.events.map((row) => row.event.message));

      return null;
    }) as typeof runtime.mutate;
    // 1.2 MB as JSON, 200 KB to Convex: every `false` is one byte.
    const message = toolResult(rows(200_000, false));
    try {
      const session = await newSession({});
      await session.persistModelMessages([message]);
    } finally {
      runtime.mutate = originalMutate;
    }

    expect(stored).toEqual([message]);
  });

  it("splits a history too big for one mutation into ordered writes", async () => {
    const { Session } = await import("../src/harness/session.ts");
    const { runtime } = await import("../src/shared/convex/runtime.ts");
    const originalMutate = runtime.mutate.bind(runtime);
    const mutate = mock(
      async (_name: string, _args: Record<string, unknown>) => null,
    );
    runtime.mutate = mutate as typeof runtime.mutate;
    try {
      const session = new Session({
        eventId: "event",
        conversationKey: "conversation",
        accountId: "acct",
        agentId: "agent",
        agentConfig: {},
        ownerGeneration: 3,
      });
      const answer = "x".repeat(2 * 1_024 * 1_024);
      const cursors = await session.persistModelMessages(
        Array.from({ length: 6 }, () => ({
          role: "assistant" as const,
          content: [{ type: "text" as const, text: answer }],
        })),
      );

      expect(mutate.mock.calls.length).toBeGreaterThan(1);
      const written = mutate.mock.calls.flatMap((call): string[] =>
        (call[1].events as { cursor: string }[]).map(
          (entry): string => entry.cursor,
        ),
      );
      expect(written).toEqual(cursors);
    } finally {
      runtime.mutate = originalMutate;
    }
  });

  it("reports how much of a split write was saved before an append failed", async () => {
    const { Session } = await import("../src/harness/session.ts");
    const { runtime } = await import("../src/shared/convex/runtime.ts");
    const originalMutate = runtime.mutate.bind(runtime);
    const mutate = mock(
      async (_name: string, _args: Record<string, unknown>) => null,
    );
    mutate
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("convex down"));
    runtime.mutate = mutate as typeof runtime.mutate;
    try {
      const session = new Session({
        eventId: "event",
        conversationKey: "conversation",
        accountId: "acct",
        agentId: "agent",
        agentConfig: {},
      });
      const answer = "x".repeat(2 * 1_024 * 1_024);
      const saved: number[] = [];

      await expect(
        session.persistModelMessages(
          Array.from({ length: 6 }, () => ({
            role: "user" as const,
            content: [{ type: "text" as const, text: answer }],
          })),
          {
            onSaved: (count): void => {
              saved.push(count);
            },
          },
        ),
      ).rejects.toThrow("convex down");
      const firstAppend = mutate.mock.calls[0]?.[1].events as unknown[];
      expect(saved).toEqual([firstAppend.length]);
      expect(firstAppend.length).toBeLessThan(6);
    } finally {
      runtime.mutate = originalMutate;
    }
  });

  it("drops reasoning nobody sends back rather than storing dead weight", async () => {
    const { createStoredEventFromModelMessage } =
      await import("../src/harness/session.ts");

    const event = createStoredEventFromModelMessage(
      assistantWithReasoning,
      "event",
      { model: "anthropic/claude-opus-5", retainsReasoning: false },
    );

    expect(event).toEqual({
      version: 1,
      sourceEventId: "event",
      model: "anthropic/claude-opus-5",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "answer" }],
      },
    });
  });
});

describe("stored item projection", () => {
  const openaiAgentConfig: AgentConfig = {
    provider: { openai: { apiKey: "openai-key" } },
    model: { provider: "openai", modelId: "gpt-5.6-luna" },
  };
  const assistantContent: Exclude<actualAi.AssistantContent, string> = [
    {
      type: "reasoning",
      text: "",
      providerOptions: { openai: { itemId: "rs_1" } },
    },
    {
      type: "text",
      text: "answer",
      providerOptions: { openai: { itemId: "msg_1" } },
    },
  ];
  const assistantMessage: actualAi.AssistantModelMessage = {
    role: "assistant",
    content: assistantContent,
  };

  async function projectedMessages(
    model: string | undefined,
  ): Promise<actualAi.ModelMessage[]> {
    const history = await stubHistory([
      {
        cursor: "1",
        event: {
          version: 1,
          sourceEventId: "event",
          ...(model !== undefined ? { model: model } : {}),
          message: assistantMessage,
        },
      },
    ]);
    try {
      const session = await newSession(openaiAgentConfig);

      return (await session.createTurnContext()).messages;
    } finally {
      history.restore();
    }
  }

  it("replays reasoning and item ids back to the model that produced them", async () => {
    expect(await projectedMessages("openai/gpt-5.6-luna")).toEqual([
      assistantMessage,
    ] as actualAi.ModelMessage[]);
  });

  it("drops both when the agent has since moved to another model", async () => {
    expect(await projectedMessages("anthropic/claude-opus-5")).toEqual([
      {
        role: "assistant",
        content: [
          { type: "text", text: "answer", providerOptions: { openai: {} } },
        ],
      },
    ] as actualAi.ModelMessage[]);
  });

  it("drops both on a row stored before producers were recorded", async () => {
    expect(await projectedMessages(undefined)).toEqual([
      {
        role: "assistant",
        content: [
          { type: "text", text: "answer", providerOptions: { openai: {} } },
        ],
      },
    ] as actualAi.ModelMessage[]);
  });

  it("drops an abandoned approval's tool call together with its reasoning", async () => {
    const agentConfigs: AgentConfig[] = [
      openaiAgentConfig,
      compactingAgentConfig,
    ];
    for (const agentConfig of agentConfigs) {
      const history = await stubHistory([
        {
          cursor: "1",
          event: {
            version: 1,
            sourceEventId: "event",
            model: `${agentConfig.model?.provider}/${agentConfig.model?.modelId}`,
            message: {
              role: "assistant",
              content: [
                ...assistantContent,
                {
                  type: "tool-call",
                  toolCallId: "call-1",
                  toolName: "bash",
                  input: { shell: "rm file.txt" },
                  providerOptions: { openai: { itemId: "fc_1" } },
                },
                {
                  type: "tool-approval-request",
                  approvalId: "approval-1",
                  toolCallId: "call-1",
                },
              ],
            },
          },
        },
        {
          cursor: "2",
          event: {
            version: 1,
            sourceEventId: "event",
            message: { role: "user", content: "never mind" },
          },
        },
      ]);
      try {
        const session = await newSession({
          ...agentConfig,
          session: undefined,
        });

        expect((await session.createTurnContext()).messages).toEqual([
          {
            role: "assistant",
            content: [
              { type: "text", text: "answer", providerOptions: { openai: {} } },
            ],
          },
          { role: "user", content: "never mind", createdAt: "2" },
        ] as actualAi.ModelMessage[]);
      } finally {
        history.restore();
      }
    }
  });
});

describe("context prepare", () => {
  it("stitches history paged backward into cursor order", async () => {
    const { runtime } = await import("../src/shared/convex/runtime.ts");
    const originalQuery = runtime.query.bind(runtime);
    const rows = userRows(4);
    const reads: unknown[] = [];
    runtime.query = (async (name: string, args: { beforeCursor?: string }) => {
      if (name !== "listConversationEvents") return null;
      reads.push(args.beforeCursor);

      return args.beforeCursor === undefined
        ? { page: rows.slice(2), isDone: false, continueCursor: "2" }
        : { page: rows.slice(0, 2), isDone: true, continueCursor: null };
    }) as typeof runtime.query;
    try {
      const session = await newSession({ skills: { enabled: false } });
      const turnContext = await session.createTurnContext();

      expect(reads).toEqual([undefined, "2"]);
      expect(turnContext.messages.map((message) => message.content)).toEqual([
        "message 0",
        "message 1",
        "message 2",
        "message 3",
      ]);
    } finally {
      runtime.query = originalQuery;
    }
  });

  it("starts an inherited conversation from the chat, and again when it resumes", async (): Promise<void> => {
    const { runtime } = await import("../src/shared/convex/runtime.ts");
    const { createStoredEventFromModelMessage } =
      await import("../src/harness/session.ts");
    const originalQuery = runtime.query.bind(runtime);
    const originalMutate = runtime.mutate.bind(runtime);
    const chat = [
      { ...userRows(1)[0]!, cursor: "2026-01-01T00:00:00.000Z#chat#0000" },
      { ...userRows(1)[0]!, cursor: "9999-01-01T00:00:00.000Z#late#0000" },
    ];
    let own: StoredConversationEventPage["page"] = [];
    runtime.query = (async (
      name: string,
      args: ConversationReadArgs & { conversationKey: string },
    ) =>
      name === "listConversationEvents"
        ? backwardPage(args.conversationKey === "chat" ? chat : own, args)
        : null) as typeof runtime.query;
    runtime.mutate = (async (
      name: string,
      args: { events: StoredConversationEventPage["page"] },
    ) => {
      if (name === "appendConversationEvent") own = [...own, ...args.events];

      return null;
    }) as typeof runtime.mutate;
    try {
      const { Session } = await import("../src/harness/session.ts");
      const session = new Session({
        eventId: "event",
        conversationKey: "job",
        accountId: "acct",
        agentId: "agent",
        agentConfig: { skills: { enabled: false } },
        hasHistory: false,
        historyFrom: "chat",
      });
      const first = await session.createTurnContext(
        [],
        [{ role: "user", content: "the job" }],
      );
      const later = await newSession({ skills: { enabled: false } }, "job");
      const resumed = await later.createTurnContext();

      for (const turn of [first, resumed]) {
        expect(turn.messages.map((message) => message.content)).toEqual([
          "message 0",
          "the job",
        ]);
      }
      expect(own).toHaveLength(1);
      expect(later.historyFrom).toBe("chat");
      // A message that names a conversation itself never sets the pointer.
      expect(
        createStoredEventFromModelMessage(
          { role: "user", content: "hi", historyFrom: "chat" } as ModelMessage,
          "event",
        ),
      ).not.toHaveProperty("historyFrom");
    } finally {
      runtime.query = originalQuery;
      runtime.mutate = originalMutate;
    }
  });

  it("asks for history from the latest compaction summary on", async () => {
    const history = await stubHistory([
      {
        cursor: "0",
        event: {
          version: 1,
          sourceEventId: "event",
          message: {
            role: "system",
            content: "<session-compaction-summary>Earlier: the user likes tea.",
          },
        },
      },
      ...userRows(2).map((row, index) => ({ ...row, cursor: `${index + 1}` })),
    ]);
    try {
      const session = await newSession({ skills: { enabled: false } });
      const turnContext = await session.createTurnContext();

      expect(history.reads).toEqual([
        expect.objectContaining({
          fromSystemPrefix: "<session-compaction-summary>",
        }),
      ]);
      expect(turnContext.messages).toHaveLength(2);
      expect(
        turnContext.system.some((message) =>
          message.content.includes("likes tea"),
        ),
      ).toBe(true);
    } finally {
      history.restore();
    }
  });

  it("times each load and reads memory and skills once for the whole run", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    process.env.SKILLS_BUCKET_NAME = "skills";
    const memoryIndex = "# Memory Index\n- [Deploys](deploys.md) — how we ship";
    const skillMarkdown =
      "---\nname: review\ndescription: Review a change\n---\nRead the diff.";
    readS3TextMock.mockImplementation(async (_bucket: string, key: string) =>
      key.endsWith("SKILL.md") ? skillMarkdown : memoryIndex,
    );
    const history = await stubHistory(userRows(3));
    try {
      const session = await newSession({
        workspaces: [{ name: "default", workspaceId: "ws_a" }],
        skills: { enabled: true, allowed: ["acct/review"] },
      });
      const turnContext = await session.createTurnContext();

      expect(turnContext.messages).toHaveLength(3);
      expect(turnContext.timings?.phases.historyRows).toBe(3);
      // One S3 read for the memory index, one for the skill.
      expect(readS3TextMock).toHaveBeenCalledTimes(2);

      // prepareStep rebuilds the prompt before every step from the same reads, without S3.
      const refreshed = await session.loadRefreshedSystemPromptParts({
        systemContextSnapshot: turnContext.systemContextSnapshot,
        ephemeralSystem: [{ role: "system", content: "Reply in Dutch." }],
      });

      expect(readS3TextMock).toHaveBeenCalledTimes(2);
      expect(refreshed.system).toEqual([
        ...turnContext.system,
        { role: "system", content: "Reply in Dutch." },
      ]);
      expect(refreshed.storedSystemEnd).toBe(turnContext.system.length - 1);
      expect(
        refreshed.system.some((message) =>
          message.content.includes("how we ship"),
        ),
      ).toBe(true);
    } finally {
      history.restore();
    }
  });

  it("keeps the system prompt byte-identical across a step that loads a skill", async () => {
    process.env.SKILLS_BUCKET_NAME = "skills";
    readS3TextMock.mockImplementation(
      async () =>
        "---\nname: review\ndescription: Review a change\n---\nRead the diff.",
    );
    const history = await stubHistory(userRows(2));
    try {
      const session = await newSession({
        skills: { enabled: true, allowed: ["acct/review"] },
      });
      const turnContext = await session.createTurnContext();
      const steps: string[] = [];
      const prepareStep = async (): Promise<void> => {
        const refreshed = await session.loadRefreshedSystemPromptParts({
          systemContextSnapshot: turnContext.systemContextSnapshot,
        });
        steps.push(JSON.stringify(refreshed.system));
      };

      await prepareStep();
      const loaded = await session.loadSkillPrompt(
        ["acct/review"],
        "acct/review",
      );
      await prepareStep();

      expect(steps[1]).toBe(steps[0]);
      expect(loaded.prompt).toContain("Read the diff.");
    } finally {
      history.restore();
    }
  });

  it("carries a loaded skill into the next pass, whose history is pruned", async () => {
    process.env.SKILLS_BUCKET_NAME = "skills";
    readS3TextMock.mockImplementation(
      async () =>
        "---\nname: review\ndescription: Review a change\n---\nRead the diff.",
    );
    const history = await stubHistory(userRows(2));
    try {
      const session = await newSession({
        skills: { enabled: true, allowed: ["acct/review"] },
      });
      const first = await session.createTurnContext();
      await session.loadSkillPrompt(["acct/review"], "acct/review");
      const next = await session.createTurnContext(first.ephemeralSystem);
      const again = await session.createTurnContext(next.ephemeralSystem);

      expect(JSON.stringify(first.system)).not.toContain("Read the diff.");
      expect(
        next.ephemeralSystem.filter((message) =>
          message.content.includes("Read the diff."),
        ),
      ).toHaveLength(1);
      expect(JSON.stringify(next.system)).toContain("Read the diff.");
      expect(again.ephemeralSystem).toEqual(next.ephemeralSystem);
    } finally {
      history.restore();
    }
  });

  it("re-reads history before a step only after the session writes a system row", async () => {
    const history = await stubHistory(userRows(2));
    const { runtime } = await import("../src/shared/convex/runtime.ts");
    const stubbedQuery = runtime.query.bind(runtime);
    const originalMutate = runtime.mutate.bind(runtime);
    const reads: string[] = [];
    runtime.query = (async (name, args) => {
      reads.push(name);

      return stubbedQuery(name, args);
    }) as typeof runtime.query;
    runtime.mutate = (async () => null) as typeof runtime.mutate;
    try {
      const session = await newSession({ skills: { enabled: false } });
      const turnContext = await session.createTurnContext();
      const prepareReads = reads.length;

      await session.loadRefreshedSystemPromptParts({
        systemContextSnapshot: turnContext.systemContextSnapshot,
      });
      expect(reads).toHaveLength(prepareReads);

      await session.persistModelMessages([
        { role: "system", content: "steer" },
      ]);
      await session.loadRefreshedSystemPromptParts({
        systemContextSnapshot: turnContext.systemContextSnapshot,
      });
      expect(reads.slice(prepareReads)).toEqual(["listConversationEvents"]);
    } finally {
      runtime.mutate = originalMutate;
      history.restore();
    }
  });

  it.each([
    ["before", false],
    ["after", true],
  ])(
    "keeps the turn's input once when the history read lands %s its write",
    async (_when: string, readSeesWrite: boolean): Promise<void> => {
      const { runtime } = await import("../src/shared/convex/runtime.ts");
      const originalQuery = runtime.query.bind(runtime);
      const originalMutate = runtime.mutate.bind(runtime);
      const written: StoredConversationEventPage["page"] = [];
      const wrote = Promise.withResolvers<void>();
      runtime.mutate = (async (
        _name: string,
        args: { events: [] },
      ): Promise<null> => {
        written.push(...args.events);
        wrote.resolve();

        return null;
      }) as typeof runtime.mutate;
      runtime.query = (async (
        name: string,
      ): Promise<StoredConversationEventPage | null> => {
        if (name !== "listConversationEvents") return null;
        if (readSeesWrite) await wrote.promise;

        return {
          page: [...userRows(2), ...written],
          isDone: true,
          continueCursor: null,
        };
      }) as typeof runtime.query;
      try {
        const session = await newSession({ skills: { enabled: false } });
        const turnContext = await session.createTurnContext(
          [{ role: "system", content: "one turn only" }],
          [
            { role: "user", content: "new question" },
            { role: "system", content: "ephemeral", persist: false },
          ],
        );

        expect(written).toHaveLength(1);
        expect(turnContext.messages.map((message) => message.content)).toEqual([
          "message 0",
          "message 1",
          "new question",
        ]);
        expect(turnContext.ephemeralSystem).toEqual([
          { role: "system", content: "ephemeral" },
          { role: "system", content: "one turn only" },
        ]);
      } finally {
        runtime.query = originalQuery;
        runtime.mutate = originalMutate;
      }
    },
  );

  it("keeps cursor order when a newer context row lands before the turn's input", async (): Promise<void> => {
    const { runtime } = await import("../src/shared/convex/runtime.ts");
    const originalQuery = runtime.query.bind(runtime);
    const originalMutate = runtime.mutate.bind(runtime);
    // Written without the lease after the input's cursor was minted, before its write landed.
    const newer: StoredConversationEventPage["page"][number] = {
      cursor: "9999-12-31T00:00:00.000Z#context#0000",
      event: {
        version: 1,
        sourceEventId: "context",
        message: { role: "user", content: "channel chatter" },
      },
    };
    runtime.mutate = (async (): Promise<null> => null) as typeof runtime.mutate;
    runtime.query = (async (
      name: string,
    ): Promise<StoredConversationEventPage | null> =>
      name === "listConversationEvents"
        ? { page: [...userRows(2), newer], isDone: true, continueCursor: null }
        : null) as typeof runtime.query;
    try {
      const session = await newSession({ skills: { enabled: false } });
      const turnContext = await session.createTurnContext(
        [],
        [{ role: "user", content: "new question" }],
      );

      expect(turnContext.messages.map((message) => message.content)).toEqual([
        "message 0",
        "message 1",
        "new question",
        "channel chatter",
      ]);
    } finally {
      runtime.query = originalQuery;
      runtime.mutate = originalMutate;
    }
  });

  // Context is rebuilt from rows, so the turn's own image bytes are put back by cursor.
  it("shows the turn's own base64 image while its row drops it", async (): Promise<void> => {
    const { runtime } = await import("../src/shared/convex/runtime.ts");
    const originalMutate = runtime.mutate.bind(runtime);
    const page = userRows(1);
    const history = await stubHistory(page);
    runtime.mutate = (async (
      _name: string,
      args: { events: [] },
    ): Promise<null> => {
      page.push(...args.events);

      return null;
    }) as typeof runtime.mutate;
    const content: UserContent = [
      { type: "text", text: "what does the button say?" },
      { type: "image", image: "aGVsbG8=", mediaType: "image/jpeg" },
    ];
    try {
      const session = await newSession({ skills: { enabled: false } });
      const turnContext = await session.createTurnContext(
        [],
        [{ role: "user", content: content }],
      );

      expect(page.slice(1).map((row) => row.event.message.content)).toEqual([
        [{ type: "text", text: "what does the button say?" }],
      ]);
      expect(turnContext.messages.map((message) => message.content)).toEqual([
        "message 0",
        content,
      ]);
    } finally {
      history.restore();
      runtime.mutate = originalMutate;
    }
  });

  it("never compacts while preparing a turn, however long the history", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    const history = await stubHistory(userRows(50));
    try {
      const session = await newSession({
        ...compactingAgentConfig,
        skills: { enabled: false },
      });
      const turnContext = await session.createTurnContext();

      // Compaction only follows a finished turn, never the start of one.
      expect(generateTextMock).not.toHaveBeenCalled();
      expect(turnContext.messages).toHaveLength(50);
    } finally {
      history.restore();
    }
  });
});

describe("ordinary agent approvals", () => {
  async function approvalSession(): Promise<Session> {
    const { Session } = await import("../src/harness/session.ts");

    return new Session({
      eventId: "answer",
      conversationKey: "conversation",
      accountId: "acct",
      agentId: "agent",
      agentConfig: { skills: { enabled: false } },
      ownerGeneration: 3,
    });
  }

  const request = row({
    role: "assistant",
    content: ["call-1", "call-2"].flatMap((id) => [
      toolCall(id),
      {
        type: "tool-approval-request" as const,
        approvalId: id,
        toolCallId: id,
      },
    ]),
  });
  const reply = (id: string, approved = true): actualAi.ToolModelMessage => ({
    role: "tool",
    content: [
      { type: "tool-approval-response", approvalId: id, approved: approved },
    ],
  });

  it.each([
    ["a result", row(toolResult("done"))],
    [
      "a denial",
      row({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolName: "bash",
            toolCallId: "call-1",
            output: { type: "execution-denied" },
          },
        ],
      }),
    ],
    ["a newer message", row({ role: "user", content: "move on" })],
  ] as const)("refuses a replay after %s", async (_, later) => {
    const history = await stubHistory([request, later]);
    try {
      const session = await approvalSession();
      await expect(
        session.createTurnContext([], [reply("call-1")]),
      ).rejects.toThrow("approval");
    } finally {
      history.restore();
    }
  });

  it("requires one tool message per submission and accepts multiple decisions in it", async () => {
    const history = await stubHistory([request]);
    try {
      const session = await approvalSession();
      const yes = reply("call-1");
      const no = reply("call-2", false);
      await expect(session.createTurnContext([], [yes, no])).rejects.toThrow(
        "one tool message",
      );
      const batch = {
        role: "tool" as const,
        content: [...yes.content, ...no.content],
      };
      const turn = await session.createTurnContext([], [batch]);
      expect(
        turn.messages.filter((message) => message.role === "tool"),
      ).toEqual([batch]);
    } finally {
      history.restore();
    }
  });

  it("refuses duplicate IDs in one submission", async () => {
    const history = await stubHistory([request]);
    try {
      const session = await approvalSession();
      await expect(
        session.createTurnContext(
          [],
          [
            {
              role: "tool",
              content: [...reply("call-1").content, ...reply("call-1").content],
            },
          ],
        ),
      ).rejects.toThrow("This approval was already answered.");
    } finally {
      history.restore();
    }
  });

  it("allows a separate answer and retry without a result", async () => {
    const history = await stubHistory([
      request,
      row(reply("call-1")),
      row(toolResult("done")),
      row(reply("call-2")),
    ]);
    try {
      const session = await approvalSession();
      const turn = await session.createTurnContext(
        [],
        [reply("call-2", false)],
      );
      expect(turn.messages.at(-1)).toEqual(reply("call-2", false));
      expect(JSON.stringify(turn.messages)).toContain("tool-approval-request");
    } finally {
      history.restore();
    }
  });
});

describe("harness turn history", () => {
  const cases: Array<[string, StoredConversationEventPage["page"]]> = [
    [
      "a new message after a reply cut off at its tool call",
      [
        ...longHarnessConversation(),
        row({ role: "user", content: "the ask the cut reply never answered" }),
        row({ role: "assistant", content: [toolCall("cut")] }),
        row({ role: "user", content: "new question" }),
      ],
    ],
    [
      "an approval answer",
      [
        ...longHarnessConversation(),
        row({ role: "user", content: "delete the branch" }),
        row({
          role: "assistant",
          content: [
            toolCall("pending"),
            {
              type: "tool-approval-request",
              approvalId: "approval",
              toolCallId: "pending",
            },
          ],
        }),
        row({
          role: "tool",
          content: [
            {
              type: "tool-approval-response",
              approvalId: "approval",
              approved: true,
            },
          ],
        }),
      ],
    ],
  ];

  it("names only the approvals a person can still answer", async (): Promise<void> => {
    const at = (
      daysAgo: number,
      message: ModelMessage,
    ): StoredConversationEventPage["page"][number] => ({
      ...row(message),
      cursor: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
    });
    const ask = at(3, { role: "user", content: "delete the branch" });
    const request = (
      daysAgo: number,
    ): StoredConversationEventPage["page"][number] =>
      at(daysAgo, {
        role: "assistant",
        content: [
          toolCall("pending"),
          {
            type: "tool-approval-request",
            approvalId: "approval",
            toolCallId: "pending",
          },
        ],
      });
    const denial = at(0.3, {
      role: "tool",
      content: [
        {
          type: "tool-approval-response",
          approvalId: "approval",
          approved: false,
        },
      ],
    });
    const summary = at(0.2, {
      role: "system",
      content:
        "<session-compaction-summary>\nEarlier.\n</session-compaction-summary>",
    });
    const refused = at(0.1, { role: "user", content: "never mind" });
    const next = at(0, { role: "user", content: "still there?" });
    const open = async (
      rows: StoredConversationEventPage["page"],
      delivery?: AsyncToolDelivery,
    ): Promise<TurnContextSnapshot> =>
      (
        await turnFromStore(
          rows,
          { harness: { type: "opencode" }, skills: { enabled: false } },
          false,
          [],
          delivery,
        )
      ).turn;
    const api: AsyncToolDelivery = { kind: "async" };
    const waiting = [ask, request(0.5), refused, next];

    const turn = await open(waiting, api);
    expect(turn.openApprovalIds).toEqual(["approval"]);
    // What a turn that starts over sends: nothing said since the last reply is lost.
    expect(
      harnessInput(turn.messages).map((message) => message.content),
    ).toEqual(["delete the branch", "never mind", "still there?"]);

    // Answered after a refused message: the request is still there for its answer.
    const answered = await open(
      [ask, request(0.5), refused, { ...denial, cursor: next.cursor }],
      api,
    );
    expect(answered.messages.map(({ role }) => role)).toEqual([
      "assistant",
      "user",
      "tool",
    ]);

    for (const [rows, delivery] of [
      [[ask, request(0.5), denial, refused], api],
      [[ask, refused], api],
      [[ask, request(0.5), summary, refused], api],
      [[ask, request(2), refused], api],
      [waiting, { kind: "channel", channelName: "slack", source: {} }],
      // A subagent: its parent cannot answer.
      [waiting, undefined],
    ] as const) {
      expect((await open([...rows], delivery)).openApprovalIds).toEqual([]);
    }
  });

  it.each(cases)(
    "reads a bounded tail of a long conversation for %s",
    async (_name, rows): Promise<void> => {
      const { latestUserText } = await import("../src/harness/harness.ts");
      const config: AgentConfig = {
        harness: { type: "pi" },
        skills: { enabled: false },
      };
      const full = await turnFromStore(rows, config, true);
      const bounded = await turnFromStore(rows, config, false);

      expect(full.served).toBe(rows.length);
      expect(bounded.served).toBeLessThan(40);
      expect(bounded.turn.system).toEqual(full.turn.system);
      expect(bounded.turn.systemContextSnapshot).toEqual(
        full.turn.systemContextSnapshot,
      );
      expect(harnessInput(bounded.turn.messages)).toEqual(
        harnessInput(full.turn.messages),
      );
      expect(latestUserText(bounded.turn.messages)).toBe(
        latestUserText(full.turn.messages),
      );
    },
  );

  it("keeps a context note that only the system read saw", async (): Promise<void> => {
    const config: AgentConfig = {
      harness: { type: "pi" },
      skills: { enabled: false },
    };
    const rows = [
      ...longHarnessConversation(),
      row({ role: "user", content: "new question" }),
    ];
    const late = row({
      role: "system",
      content: "context note written mid-read",
    });
    const full = await turnFromStore([...rows, late], config, true);
    const bounded = await turnFromStore(rows, config, false, [late]);

    expect(bounded.turn.system).toEqual(full.turn.system);
    expect(bounded.turn.systemContextSnapshot).toEqual(
      full.turn.systemContextSnapshot,
    );
  });
});

describe("auto-compaction threshold", () => {
  it("is on by default at 500k input tokens", async (): Promise<void> => {
    const { shouldAutoCompact } = await import("../src/harness/compaction.ts");

    expect(shouldAutoCompact({}, 499_999)).toBe(false);
    expect(shouldAutoCompact({}, 500_000)).toBe(true);
    expect(shouldAutoCompact({ session: {} }, 2_000_000)).toBe(true);
  });

  it("follows the agent's switch and threshold", async () => {
    const { shouldAutoCompact } = await import("../src/harness/compaction.ts");
    const off = { session: { autoCompaction: { enabled: false } } };
    const low = { session: { autoCompaction: { maxContextLength: 1_000 } } };

    expect(shouldAutoCompact(off, 10_000_000)).toBe(false);
    expect(shouldAutoCompact(low, 999)).toBe(false);
    expect(shouldAutoCompact(low, 1_000)).toBe(true);
  });

  it("compacts a turn refused for context length unless turned off", async (): Promise<void> => {
    const { shouldAutoCompact } = await import("../src/harness/compaction.ts");

    expect(shouldAutoCompact({}, undefined, true)).toBe(true);
    expect(
      shouldAutoCompact(
        { session: { autoCompaction: { enabled: false } } },
        undefined,
        true,
      ),
    ).toBe(false);
  });

  it("never compacts when the provider reported no input tokens", async () => {
    const { shouldAutoCompact } = await import("../src/harness/compaction.ts");

    expect(shouldAutoCompact(compactingAgentConfig, undefined)).toBe(false);
  });
});

describe("auto-compaction after a turn", () => {
  it("summarizes the stored history once the last call crossed the threshold", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    const history = await stubHistory(userRows(3));
    const { runtime } = await import("../src/shared/convex/runtime.ts");
    const originalMutate = runtime.mutate.bind(runtime);
    const writes: string[] = [];
    runtime.mutate = (async (name: string) => {
      writes.push(name);

      return ["cursor"];
    }) as typeof runtime.mutate;
    try {
      const session = await newSession(compactingAgentConfig);

      expect(await session.compactConversation("")).toEqual({
        messageCount: 3,
        modelCalls: 1,
        modelProvider: "google",
        modelId: "gemini-test",
        usage: {
          ...SUMMARY_USAGE,
          reasoningTokens: 0,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
        },
      });
      expect(generateTextMock).toHaveBeenCalledTimes(1);
      expect(writes).toContain("appendConversationEvent");
    } finally {
      runtime.mutate = originalMutate;
      history.restore();
    }
  });

  it("summarizes a harness conversation whose approval still waits", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    const history = await stubHistory([
      row({ role: "user", content: "delete the branch" }),
      row({
        role: "assistant",
        content: [
          toolCall("pending"),
          {
            type: "tool-approval-request",
            approvalId: "approval",
            toolCallId: "pending",
          },
        ],
      }),
    ]);
    const { runtime } = await import("../src/shared/convex/runtime.ts");
    const { isCompactionSummaryMessage } =
      await import("../src/harness/compaction.ts");
    const mutate = spyOn(runtime, "mutate").mockResolvedValue(null);
    try {
      const session = await newSession({
        ...compactingAgentConfig,
        harness: { type: "opencode" },
      });

      expect(await session.compactConversation("")).toMatchObject({
        modelCalls: 1,
      });
      const written = mutate.mock.calls.flatMap(([name, args]) =>
        name === "appendConversationEvent" && "events" in args && args.events
          ? args.events.map(({ event }) => event.message)
          : [],
      );
      expect(written.map(isCompactionSummaryMessage)).toEqual([true]);
    } finally {
      mutate.mockRestore();
      history.restore();
    }
  });

  it("keeps a sensitive conversation sensitive through its summary", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    const rows = userRows(3);
    rows[1] = { ...rows[1]!, event: { ...rows[1]!.event, sensitive: true } };
    const history = await stubHistory(rows);
    const { runtime } = await import("../src/shared/convex/runtime.ts");
    const originalMutate = runtime.mutate.bind(runtime);
    const stored: { sensitive?: true }[] = [];
    runtime.mutate = (async (
      _name: string,
      args: Parameters<typeof runtime.mutate<"appendConversationEvent">>[1],
    ) => {
      stored.push(...args.events.map((row) => row.event));

      return ["cursor"];
    }) as typeof runtime.mutate;
    try {
      const session = await newSession(compactingAgentConfig);
      await session.compactConversation("");

      expect(session.holdsSensitiveContent).toBe(true);
      expect(stored.map((event) => event.sensitive)).toEqual([true]);
    } finally {
      runtime.mutate = originalMutate;
      history.restore();
    }
  });

  it("holds sensitive content on a turn whose history has a marked row", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    const rows = userRows(2);
    const plain = await stubHistory(rows);
    const unmarked = await newSession({});
    await unmarked.createTurnContext().finally(plain.restore);
    rows[0] = { ...rows[0]!, event: { ...rows[0]!.event, sensitive: true } };
    const marked = await stubHistory(rows);
    const session = await newSession({});
    await session.createTurnContext().finally(marked.restore);

    expect(unmarked.holdsSensitiveContent).toBe(false);
    expect(session.holdsSensitiveContent).toBe(true);
  });

  it("marks what a session stores only once it holds sensitive content", async () => {
    const { runtime } = await import("../src/shared/convex/runtime.ts");
    const originalMutate = runtime.mutate.bind(runtime);
    const stored: { sensitive?: true }[] = [];
    runtime.mutate = (async (
      _name: string,
      args: Parameters<typeof runtime.mutate<"appendConversationEvent">>[1],
    ) => {
      stored.push(...args.events.map((row) => row.event));

      return null;
    }) as typeof runtime.mutate;
    try {
      const session = await newSession({});
      await session.persistModelMessages([{ role: "user", content: "hi" }]);
      session.holdsSensitiveContent = true;
      await session.persistModelMessages([{ role: "user", content: "and" }]);
    } finally {
      runtime.mutate = originalMutate;
    }

    expect(stored.map((event) => event.sensitive)).toEqual([undefined, true]);
  });

  it("holds sensitive content once it stores a message marked sensitive", async () => {
    const { runtime } = await import("../src/shared/convex/runtime.ts");
    const originalMutate = runtime.mutate.bind(runtime);
    const stored: { sensitive?: true; message: unknown }[] = [];
    runtime.mutate = (async (
      _name: string,
      args: Parameters<typeof runtime.mutate<"appendConversationEvent">>[1],
    ) => {
      stored.push(...args.events.map((row) => row.event));

      return null;
    }) as typeof runtime.mutate;
    const session = await newSession({});
    try {
      await session.persistModelMessages([
        { role: "user", content: "a late answer", sensitive: true },
      ]);
    } finally {
      runtime.mutate = originalMutate;
    }

    expect(session.holdsSensitiveContent).toBe(true);
    expect(stored).toEqual([
      expect.objectContaining({
        sensitive: true,
        message: { role: "user", content: "a late answer" },
      }),
    ]);
  });

  it("leaves a conversation that is never stored alone", async () => {
    const { Session } = await import("../src/harness/session.ts");
    const ephemeral = new Session({
      eventId: "event",
      conversationKey: "conversation",
      accountId: "acct",
      agentId: "agent",
      agentConfig: compactingAgentConfig,
      persist: false,
    });

    expect(await ephemeral.compactConversation("")).toBeNull();
    expect(generateTextMock).not.toHaveBeenCalled();
  });

  it("skips a model call when nothing was said since the last summary", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    const history = await stubHistory([
      {
        cursor: "1",
        event: {
          version: 1,
          sourceEventId: "event",
          message: {
            role: "system",
            content:
              "<session-compaction-summary>\nEarlier summary.\n</session-compaction-summary>",
          },
        },
      },
    ]);
    try {
      const session = await newSession(compactingAgentConfig);

      expect(await session.compactConversation("")).toBeNull();
      expect(generateTextMock).not.toHaveBeenCalled();
    } finally {
      history.restore();
    }
  });

  it("skips a conversation waiting on a tool approval", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    const history = await stubHistory([
      {
        cursor: "1",
        event: {
          version: 1,
          sourceEventId: "event",
          message: { role: "user", content: "delete a file" },
        },
      },
      {
        cursor: "2",
        event: {
          version: 1,
          sourceEventId: "event",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                toolCallId: "tool-call-1",
                toolName: "bash",
                input: { shell: "rm file.txt" },
              },
              {
                type: "tool-approval-request",
                approvalId: "approval-1",
                toolCallId: "tool-call-1",
              },
            ],
          },
        },
      },
      {
        cursor: "3",
        event: {
          version: 1,
          sourceEventId: "event",
          message: {
            role: "tool",
            content: [
              {
                type: "tool-approval-response",
                approvalId: "approval-1",
                approved: true,
              },
            ],
          },
        },
      },
    ]);
    try {
      const session = await newSession(compactingAgentConfig);

      expect(await session.compactConversation("")).toBeNull();
      expect(generateTextMock).not.toHaveBeenCalled();
    } finally {
      history.restore();
    }
  });

  it("commits idle compaction with expected cursor and generation, and drops on race", async () => {
    process.env.FILESYSTEM_BUCKET_NAME = "filesystem";
    const rows = userRows(2);
    const history = await stubHistory(rows);
    const { runtime } = await import("../src/shared/convex/runtime.ts");
    const originalMutate = runtime.mutate.bind(runtime);
    const calls: Array<{ name: string; args: unknown }> = [];
    let allowCommit = true;
    runtime.mutate = (async (name: string, args: unknown) => {
      calls.push({ name: name, args: args });

      return allowCommit;
    }) as typeof runtime.mutate;
    try {
      const session = await newSession(compactingAgentConfig);
      const expectedLastCursor = rows[1]!.cursor;
      generateTextMock.mockClear();
      expect(
        await session.compactIdleConversation({
          expectedOwnerGeneration: 4,
          expectedLastCursor: rows[0]!.cursor,
        }),
      ).toBeNull();
      expect(generateTextMock).not.toHaveBeenCalled();
      const committed = await session.compactIdleConversation({
        expectedOwnerGeneration: 4,
        expectedLastCursor: expectedLastCursor,
      });
      expect(committed?.committed).toBe(true);
      expect(committed?.messageCount).toBe(2);
      expect(calls[0]?.name).toBe("appendIdleCompactionEvent");
      expect(calls[0]?.args).toEqual(
        expect.objectContaining({
          expectedOwnerGeneration: 4,
          expectedLastCursor: rows.at(-1)?.cursor,
        }),
      );

      allowCommit = false;
      const dropped = await session.compactIdleConversation({
        expectedOwnerGeneration: 4,
        expectedLastCursor: expectedLastCursor,
      });
      expect(dropped?.committed).toBe(false);
      expect(dropped?.modelCalls).toBe(1);
      runtime.mutate = async (): Promise<never> => {
        throw new Error("storage unavailable");
      };
      await expect(
        session.compactIdleConversation({
          expectedLastCursor: expectedLastCursor,
        }),
      ).rejects.toMatchObject({
        message: "storage unavailable",
        spent: { modelCalls: 1 },
      });

      const aborted = new AbortController();
      aborted.abort();
      generateTextMock.mockClear();
      expect(
        await session.compactIdleConversation({
          expectedOwnerGeneration: 4,
          expectedLastCursor: expectedLastCursor,
          abortSignal: aborted.signal,
        }),
      ).toBeNull();
      expect(generateTextMock).not.toHaveBeenCalled();
    } finally {
      runtime.mutate = originalMutate;
      history.restore();
    }
  });
});

describe("conversation summary", () => {
  it("uses the agent's own model", async () => {
    const { summarizeConversation, isCompactionSummaryMessage } =
      await import("../src/harness/compaction.ts");

    const result = await summarizeConversation({
      conversationKey: "conversation",
      priorSummaries: [],
      messages: [
        { role: "user", content: "old user content" },
        { role: "assistant", content: "old assistant content" },
      ],
      agentConfig: compactingAgentConfig,
    });

    expect(isCompactionSummaryMessage(result!.message)).toBe(true);
    expect(createGoogleMock).toHaveBeenCalledWith({
      apiKey: "google-key",
      fetch: expect.any(Function),
    });
    expect(googleModelMock).toHaveBeenCalledWith("gemini-test");
    expect(generateTextMock).toHaveBeenCalledTimes(1);
  });

  it("summarizes on demand regardless of config, folding instructions in", async () => {
    const { summarizeConversation, isCompactionSummaryMessage } =
      await import("../src/harness/compaction.ts");

    const result = await summarizeConversation({
      conversationKey: "conversation",
      priorSummaries: [],
      messages: [
        { role: "assistant", content: "assistant content" },
        { role: "user", content: "trailing user message" },
      ],
      agentConfig: {
        provider: { google: { apiKey: "google-key" } },
        model: { provider: "google" as const, modelId: "gemini-test" },
        session: { autoCompaction: { enabled: false } },
      },
      instructions: "keep the deploy decisions",
    });

    expect(result).toBeDefined();
    expect(isCompactionSummaryMessage(result!.message)).toBe(true);
    const options = generateTextMock.mock.calls[0]?.[0] as
      | { messages: Array<{ content: string }> }
      | undefined;
    expect(options?.messages[0]?.content).toContain("trailing user message");
    expect(options?.messages[0]?.content).toContain(
      "keep the deploy decisions",
    );
  });

  it("folds previous summaries into the next one", async () => {
    const { summarizeConversation } =
      await import("../src/harness/compaction.ts");

    await summarizeConversation({
      conversationKey: "conversation",
      priorSummaries: [
        {
          role: "system",
          content:
            "<session-compaction-summary>\nEarlier summary.\n</session-compaction-summary>",
        },
      ],
      messages: [{ role: "assistant", content: "new assistant content" }],
      agentConfig: compactingAgentConfig,
    });

    const options = generateTextMock.mock.calls[0]?.[0] as
      | { messages: Array<{ content: string }> }
      | undefined;
    expect(options?.messages[0]?.content).toContain("Earlier summary.");
    expect(options?.messages[0]?.content).toContain("new assistant content");
  });

  it("summarizes every message when the model refuses the whole history", async (): Promise<void> => {
    const { summarizeConversation } =
      await import("../src/harness/compaction.ts");
    const requests: string[] = [];
    generateTextMock.mockImplementation(
      async (options: { messages: Array<{ content: string }> }) => {
        const content = options.messages[0]?.content ?? "";
        requests.push(content);
        if (content.length > 25_000) {
          throw new APICallError({
            message: "This model's maximum context length is 8192 tokens.",
            url: "https://provider.test/v1",
            requestBodyValues: {},
            statusCode: 400,
          });
        }

        const covers = [
          content.includes("oldest-") ? "[oldest]" : "",
          content.includes("newest-context") ? "[newest]" : "",
        ].join("");

        return {
          text: `summary of ${content.length} characters ${covers}`,
          usage: SUMMARY_USAGE,
        };
      },
    );

    try {
      const summary = await summarizeConversation({
        conversationKey: "conversation",
        priorSummaries: [
          {
            role: "system",
            content:
              "<session-compaction-summary>\nEarlier summary.\n</session-compaction-summary>",
          },
        ],
        messages: [
          { role: "user", content: `oldest-${"x".repeat(20_000)}` },
          { role: "assistant", content: `middle-${"y".repeat(10_000)}` },
          { role: "user", content: "newest-context" },
        ],
        agentConfig: compactingAgentConfig,
        instructions: "keep the deploy decisions",
      });

      for (const marker of [
        "Earlier summary.",
        "oldest-",
        "middle-",
        "newest-context",
      ]) {
        expect(requests.some((request) => request.includes(marker))).toBe(true);
      }
      expect(
        requests.every((request) =>
          request.endsWith("keep the deploy decisions"),
        ),
      ).toBe(true);
      expect(summary?.message.content).toContain("summary of");
      // Every answered summary call is metered; a refused one is not.
      const answered = requests.filter(
        (request) => request.length <= 25_000,
      ).length;
      expect(summary?.modelCalls).toBe(answered);
      expect(summary?.usage.totalTokens).toBe(
        answered * SUMMARY_USAGE.totalTokens,
      );
      const merge = requests.find((request) =>
        request.startsWith("Older part:"),
      );
      expect(merge).toMatch(
        /^Older part:\n[^\n]*\[oldest\][\s\S]*Newer part:\n[^\n]*\[newest\]/,
      );
    } finally {
      generateTextMock.mockReset();
      generateTextMock.mockImplementation(async () => ({
        text: "Earlier context summary.",
        usage: SUMMARY_USAGE,
      }));
    }
  });

  it("fails the compaction when the two half summaries still do not fit", async (): Promise<void> => {
    const { summarizeConversation } =
      await import("../src/harness/compaction.ts");
    generateTextMock.mockImplementation(
      async (options: { messages: Array<{ content: string }> }) => {
        const content = options.messages[0]?.content ?? "";
        const wholeHistory =
          content.includes("Message 1") && content.includes("Message 2");
        if (wholeHistory || content.startsWith("Older part:")) {
          throw new APICallError({
            message: "prompt is too long: 210000 tokens > 200000 maximum",
            url: "https://provider.test/v1",
            requestBodyValues: {},
            statusCode: 400,
          });
        }

        return { text: "half", usage: SUMMARY_USAGE };
      },
    );

    try {
      const failure: unknown = await summarizeConversation({
        conversationKey: "conversation",
        priorSummaries: [],
        messages: [
          { role: "user", content: "first" },
          { role: "assistant", content: "second" },
        ],
        agentConfig: compactingAgentConfig,
      }).catch((error: unknown): unknown => error);

      expect(failure).toMatchObject({
        message: expect.stringContaining("prompt is too long"),
        spent: {
          modelCalls: 2,
          usage: { totalTokens: 2 * SUMMARY_USAGE.totalTokens },
        },
      });
    } finally {
      generateTextMock.mockReset();
      generateTextMock.mockImplementation(async () => ({
        text: "Earlier context summary.",
        usage: SUMMARY_USAGE,
      }));
    }
  });

  it("surfaces a passing rate limit instead of splitting the history", async (): Promise<void> => {
    const { summarizeConversation } =
      await import("../src/harness/compaction.ts");
    generateTextMock.mockImplementation(async () => {
      throw new APICallError({
        message:
          "Rate limit reached for gpt-4o on tokens per min (TPM): Limit 30000, Used 29000. Please try again in 2s.",
        url: "https://provider.test/v1",
        requestBodyValues: {},
        statusCode: 429,
      });
    });

    try {
      await expect(
        summarizeConversation({
          conversationKey: "conversation",
          priorSummaries: [],
          messages: [
            { role: "user", content: "first" },
            { role: "assistant", content: "second" },
          ],
          agentConfig: compactingAgentConfig,
        }),
      ).rejects.toThrow("Rate limit reached");
      expect(generateTextMock).toHaveBeenCalledTimes(1);
    } finally {
      generateTextMock.mockReset();
      generateTextMock.mockImplementation(async () => ({
        text: "Earlier context summary.",
        usage: SUMMARY_USAGE,
      }));
    }
  });

  it("strips reasoning before building the summary request", async () => {
    const { summarizeConversation } =
      await import("../src/harness/compaction.ts");

    await summarizeConversation({
      conversationKey: "conversation",
      priorSummaries: [],
      messages: [
        { role: "user", content: "old request" },
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "private scratch work" },
            { type: "text", text: "visible assistant answer" },
          ],
        },
      ],
      agentConfig: compactingAgentConfig,
    });

    const options = generateTextMock.mock.calls[0]?.[0] as
      | { messages: Array<{ content: string }> }
      | undefined;
    expect(options?.messages[0]?.content).not.toContain("private scratch work");
    expect(options?.messages[0]?.content).toContain("visible assistant answer");
  });

  it("returns nothing when there is nothing to summarize", async () => {
    const { summarizeConversation } =
      await import("../src/harness/compaction.ts");

    expect(
      await summarizeConversation({
        conversationKey: "conversation",
        priorSummaries: [],
        messages: [],
        agentConfig: compactingAgentConfig,
      }),
    ).toBeNull();
    expect(generateTextMock).not.toHaveBeenCalled();
  });
});

// Imported per call so the module mocks above are installed first.
async function newSession(
  agentConfig: AgentConfig,
  conversationKey: string = "conversation",
  delivery?: AsyncToolDelivery,
): Promise<Session> {
  const { Session } = await import("../src/harness/session.ts");

  return new Session({
    eventId: "event",
    conversationKey: conversationKey,
    accountId: "acct",
    agentId: "agent",
    agentConfig: agentConfig,
    ...(delivery ? { delivery: delivery } : {}),
  });
}

async function stubHistory(
  page: StoredConversationEventPage["page"],
): Promise<{ reads: unknown[]; restore: () => void }> {
  const { runtime } = await import("../src/shared/convex/runtime.ts");
  const originalQuery = runtime.query.bind(runtime);
  const reads: unknown[] = [];
  runtime.query = (async (name: string, args: unknown) => {
    if (name !== "listConversationEvents") return null;
    reads.push(args);

    return { page: page, isDone: true, continueCursor: null };
  }) as typeof runtime.query;

  return {
    reads: reads,
    restore: (): void => {
      runtime.query = originalQuery;
    },
  };
}

// What a harness turn sends: the users since the last reply, or the reply a tool message answers.
function harnessInput(messages: ModelMessage[]): ModelMessage[] {
  const last = messages.at(-1);
  if (last?.role === "tool") {
    return [
      messages.findLast(
        (message, index): boolean =>
          index < messages.length - 1 && message.role === "assistant",
      ),
      last,
    ].filter((message): message is ModelMessage => message !== undefined);
  }
  const lastReply = messages.findLastIndex(
    (message): boolean => message.role === "assistant",
  );

  return messages.slice(lastReply + 1);
}

// About 2,000 rows of tool-using turns with a context note now and then, never compacted.
function longHarnessConversation(): StoredConversationEventPage["page"] {
  return Array.from({ length: 495 }, (_, turn) => [
    ...(turn % 50 === 0
      ? [row({ role: "system", content: `context note ${turn}` })]
      : []),
    row({ role: "user", content: `ask ${turn}` }),
    row({ role: "assistant", content: [toolCall(`call-${turn}`)] }),
    row({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: `call-${turn}`,
          toolName: "bash",
          output: { type: "text", value: `output ${turn}` },
        },
      ],
    }),
    row({ role: "assistant", content: `answer ${turn}` }),
  ]).flat();
}

let rowSequence = 0;
function row(message: ModelMessage): StoredRow {
  rowSequence += 1;

  return {
    cursor: String(rowSequence).padStart(6, "0"),
    event: {
      version: 1,
      sourceEventId: "event",
      message: message,
    } as StoredRow["event"],
  };
}

// `listConversationEvents` over rows in memory; `ignoreBounds` serves the one full read of before.
// `systemReadOnly` rows land between the two bounded reads, so only the system read sees them.
async function turnFromStore(
  rows: StoredConversationEventPage["page"],
  config: AgentConfig,
  ignoreBounds: boolean,
  systemReadOnly: StoredConversationEventPage["page"] = [],
  delivery?: AsyncToolDelivery,
): Promise<{ served: number; turn: TurnContextSnapshot }> {
  const { runtime } = await import("../src/shared/convex/runtime.ts");
  const originalQuery = runtime.query.bind(runtime);
  let served = 0;
  runtime.query = (async (
    name: string,
    args: ConversationReadArgs,
  ): Promise<StoredConversationEventPage | null> => {
    if (name !== "listConversationEvents") return null;
    const page = !ignoreBounds
      ? backwardPage(
          args.role === "system" ? [...rows, ...systemReadOnly] : rows,
          args,
        )
      : args.role === undefined
        ? backwardPage(rows, { ...args, stopAtRole: undefined })
        : { page: [], isDone: true, continueCursor: null };
    served += page.page.length;

    return page;
  }) as typeof runtime.query;
  try {
    const session = await newSession(config, "conversation", delivery);
    const turn = await session.createTurnContext();

    return { served: served, turn: turn };
  } finally {
    runtime.query = originalQuery;
  }
}

function backwardPage(
  rows: StoredConversationEventPage["page"],
  args: ConversationReadArgs,
): StoredConversationEventPage {
  const page: StoredConversationEventPage["page"] = [];
  const newestFirst = rows
    .filter(
      ({ cursor, event }): boolean =>
        (args.beforeCursor === undefined || cursor < args.beforeCursor) &&
        (args.role === undefined || event.message.role === args.role),
    )
    .reverse();
  for (const candidate of newestFirst) {
    if (page.length === 512) {
      return {
        page: page.reverse(),
        isDone: false,
        continueCursor: page[0]?.cursor ?? null,
      };
    }
    page.push(candidate);
    const { message } = candidate.event;
    if (
      message.role === args.stopAtRole ||
      (message.role === "system" &&
        message.content.startsWith(args.fromSystemPrefix ?? "\u0000"))
    ) {
      break;
    }
  }

  return { page: page.reverse(), isDone: true, continueCursor: null };
}

function toolCall(toolCallId: string): ToolCallPart {
  return {
    type: "tool-call",
    toolCallId: toolCallId,
    toolName: "bash",
    input: { command: "ls" },
  };
}

function userRows(count: number): StoredConversationEventPage["page"] {
  return Array.from({ length: count }, (_, index) => ({
    cursor: String(index),
    event: {
      version: 1,
      sourceEventId: "event",
      message: { role: "user", content: `message ${index}` },
    },
  }));
}

function toolResult(
  value: JSONValue,
  providerOptions?: ToolResultPart["providerOptions"],
): ModelMessage {
  const output: ToolResultPart["output"] =
    typeof value === "string"
      ? { type: "text", value: value }
      : { type: "json", value: value };

  return {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "call-1",
        toolName: "kb__search",
        output: output,
        ...(providerOptions ? { providerOptions: providerOptions } : {}),
      },
    ],
  };
}

function nested(levels: number): JSONValue {
  let value: JSONValue = 1;
  for (let level = 0; level < levels; level += 1) value = { a: value };

  return value;
}

// `count` copies of `item`, in arrays short enough for Convex.
function rows(count: number, item: JSONValue): JSONValue[][] {
  return Array.from({ length: Math.ceil(count / 5_000) }, (_, chunk) =>
    Array.from({ length: Math.min(5_000, count - chunk * 5_000) }, () => item),
  );
}

// How deep `value` nests and its longest array, as Convex limits a document.
function shapeOf(value: unknown): { depth: number; items: number } {
  if (typeof value !== "object" || value === null)
    return { depth: 0, items: 0 };
  const items = Array.isArray(value) ? value : Object.values(value);

  return items.map(shapeOf).reduce(
    (shape, item) => ({
      depth: Math.max(shape.depth, item.depth + 1),
      items: Math.max(shape.items, item.items),
    }),
    { depth: 1, items: Array.isArray(value) ? value.length : 0 },
  );
}
