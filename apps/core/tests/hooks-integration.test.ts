import { describe, expect, it, mock } from "bun:test";
import { createHash } from "node:crypto";
import type { ToolSet } from "ai";
import * as realS3 from "../src/shared/s3.ts";
import type { AccountHookRecord } from "../src/shared/domain/account-hooks.ts";
import type { PrincipalLink } from "../src/shared/domain/principal.ts";
import type {
  AgentHookEventName,
  HookAgentConfig,
} from "../src/shared/domain/agent-config.ts";

const HOOK_CONFIG: HookAgentConfig = {
  model: {},
  tools: [],
  mcp: [],
  channels: [],
  skills: [],
  subagents: [],
  denyTools: [],
};

const HOOK_BUNDLE = `export default {
  "agent.started": (ctx, event) => {
    ctx.state.calls = (ctx.state.calls ?? 0) + 1;
    return { system: event.system + "\\n\\n[injected by policy hook]" };
  },
  "agent.finished": (ctx, event) => ({ output: "calls=" + (ctx.state.calls ?? 0) }),
  "tool.call.started": (ctx, event) =>
    event.toolName === "bash"
      ? { decision: "deny", denyReason: "shell disabled by policy hook" }
      : { decision: "allow" },
  "subagent.task.finished": (ctx, event) => ({ visibleResult: "summary of " + event.taskId }),
  "channel.message.received": (ctx, event) =>
    event.text === "spam" ? { drop: true } : { text: event.text.toUpperCase() },
  "channel.message.sending": (ctx) => ({ text: JSON.stringify(ctx.config) }),
  "tool.result": (ctx) => {
    const first = ctx.startedBy?.[0];
    try { first.id = "forged"; } catch {}
    return { output: { startedBy: ctx.startedBy ?? null, frozen: !!first && Object.isFrozen(first) } };
  },
};`;

const bundleSha = createHash("sha256")
  .update(HOOK_BUNDLE, "utf8")
  .digest("hex");

const runnerPath = process.env.BROODS_TEST_ISOLATE_RUNNER_PATH;
if (runnerPath) {
  process.env.ISOLATE_RUNNER_PATH = runnerPath;
  // Only the S3 byte fetch is stubbed. mock.module is process-global, so it stays
  // behind the runner gate: a skipped suite must not leak it into other files.
  await mock.module("../src/shared/s3.ts", () => ({
    ...realS3,
    readS3Bytes: async () =>
      new TextEncoder().encode(HOOK_BUNDLE) as Uint8Array,
  }));
}
// skip: needs BROODS_TEST_ISOLATE_RUNNER_PATH, a runner with isolated-vm installed beside it
const realRunnerIt = runnerPath ? it : it.skip;

describe("code hooks end-to-end (real isolate)", () => {
  realRunnerIt(
    "injects a system prompt from an agent.started hook",
    async () => {
      process.env.TOOL_BUNDLES_BUCKET_NAME = "test-bundles";
      const { createHookDispatcher } =
        await import("../src/harness/hook-dispatcher.ts");
      const dispatcher = createHookDispatcher(
        "acct_test",
        indexFor(["agent.started", "tool.call.started"]),
        HOOK_CONFIG,
      );

      const mutation = await dispatcher.runMutation("agent.started", {
        system: "You are helpful.",
        messages: [],
      });

      expect(mutation).toEqual({
        system: "You are helpful.\n\n[injected by policy hook]",
      });
    },
  );

  realRunnerIt("denies a real tool call through the tool wrapper", async () => {
    process.env.TOOL_BUNDLES_BUCKET_NAME = "test-bundles";
    const { createHookDispatcher, wrapToolsWithHooks } =
      await import("../src/harness/hook-dispatcher.ts");
    const dispatcher = createHookDispatcher(
      "acct_test",
      indexFor(["agent.started", "tool.call.started"]),
      HOOK_CONFIG,
    );

    let bashRan = false;
    let readRan = false;
    const tools: ToolSet = {
      bash: fakeTool(() => {
        bashRan = true;

        return "ran";
      }),
      read: fakeTool(() => {
        readRan = true;

        return "file contents";
      }),
    };
    const wrapped = wrapToolsWithHooks(tools, dispatcher);

    await expect(
      (wrapped.bash!.execute as (i: unknown, o: unknown) => Promise<unknown>)(
        { command: "ls" },
        {},
      ),
    ).rejects.toThrow(/shell disabled by policy hook/);
    expect(bashRan).toBe(false); // denied before execution

    const allowed = await (
      wrapped.read!.execute as (i: unknown, o: unknown) => Promise<unknown>
    )({ path: "a.txt" }, {});
    expect(readRan).toBe(true);
    expect(allowed).toBe("file contents");
  });

  realRunnerIt("threads ctx.state across hooks in one run", async () => {
    process.env.TOOL_BUNDLES_BUCKET_NAME = "test-bundles";
    const { createHookDispatcher } =
      await import("../src/harness/hook-dispatcher.ts");
    const dispatcher = createHookDispatcher(
      "acct_test",
      indexFor(["agent.started", "agent.finished"]),
      HOOK_CONFIG,
    );

    await dispatcher.runMutation("agent.started", {
      system: "You are helpful.",
      messages: [],
    });
    const finished = await dispatcher.runMutation("agent.finished", {
      finishReason: "stop",
      response: "hi",
    });

    expect(finished).toEqual({ output: "calls=1" });
  });

  realRunnerIt(
    "serializes overlapping hook runs so concurrent ctx.state writes are not lost",
    async () => {
      process.env.TOOL_BUNDLES_BUCKET_NAME = "test-bundles";
      const { createHookDispatcher } =
        await import("../src/harness/hook-dispatcher.ts");
      const dispatcher = createHookDispatcher(
        "acct_test",
        indexFor(["agent.started", "agent.finished"]),
        HOOK_CONFIG,
      );

      // Parallel tool calls can enter runMutation concurrently; both increments must land.
      await Promise.all([
        dispatcher.runMutation("agent.started", { system: "a", messages: [] }),
        dispatcher.runMutation("agent.started", { system: "b", messages: [] }),
      ]);
      const finished = await dispatcher.runMutation("agent.finished", {
        finishReason: "stop",
        response: "hi",
      });

      expect(finished).toEqual({ output: "calls=2" });
    },
  );

  realRunnerIt(
    "shapes subagent visibility and drops/rewrites channel messages",
    async () => {
      process.env.TOOL_BUNDLES_BUCKET_NAME = "test-bundles";
      const { createHookDispatcher } =
        await import("../src/harness/hook-dispatcher.ts");
      const dispatcher = createHookDispatcher(
        "acct_test",
        indexFor(["subagent.task.finished", "channel.message.received"]),
        HOOK_CONFIG,
      );

      expect(
        await dispatcher.runMutation("subagent.task.finished", {
          taskId: "t1",
          result: "long output",
        }),
      ).toEqual({ visibleResult: "summary of t1" });
      expect(
        await dispatcher.runMutation("channel.message.received", {
          channel: "telegram",
          text: "spam",
        }),
      ).toEqual({ drop: true });
      expect(
        await dispatcher.runMutation("channel.message.received", {
          channel: "telegram",
          text: "hi",
        }),
      ).toEqual({ text: "HI" });
    },
  );
});

describe("hook ctx.config", () => {
  realRunnerIt(
    "hands a hook the allow-listed agent config and no credentials",
    async () => {
      process.env.TOOL_BUNDLES_BUCKET_NAME = "test-bundles";
      const { createAgentHookDispatcher } =
        await import("../src/harness/hook-dispatcher.ts");
      const { setStorageForTests, resetStorageForTests } =
        await import("../src/shared/storage.ts");
      const { machineStorage } = await import("./helpers/machine.ts");
      const record = indexFor(["channel.message.sending"]).get(
        "channel.message.sending",
      )![0]!;
      const base = machineStorage();
      setStorageForTests({
        ...base,
        accountHooks: {
          ...base.accountHooks,
          getById: async (): Promise<typeof record> => record,
        },
      });
      try {
        const dispatcher = await createAgentHookDispatcher("acct_test", {
          model: { provider: "openai", modelId: "gpt-5" },
          provider: {
            openai: {
              apiKey: "sk-SECRET",
              base_url: "https://proxy.example.com/?key=SECRET",
              headers: { "X-Tenant": "SECRET" },
            },
          },
          tools: { webSearch: { config: { braveApiKey: "SECRET" } } },
          mcp: { docs: { headers: { Authorization: "Bearer SECRET" } } },
          hooks: {
            code: [{ hookId: record.hookId }],
            webhooks: [{ url: "https://hooks.slack.com/services/T/B/SECRET" }],
          },
        });
        const mutation = await dispatcher.runMutation(
          "channel.message.sending",
          { channel: "telegram", text: "hi" },
        );
        const seen = String(mutation?.text);

        expect(JSON.parse(seen)).toEqual({
          model: { provider: "openai", modelId: "gpt-5" },
          tools: ["webSearch"],
          mcp: ["docs"],
          channels: [],
          skills: [],
          subagents: [],
          denyTools: [],
        });
        expect(seen).not.toContain("SECRET");
      } finally {
        resetStorageForTests();
      }
    },
  );
});

describe("hook ctx.startedBy", () => {
  realRunnerIt(
    "hands a hook who started the run, read-only, and nothing once that is unknown",
    async () => {
      process.env.TOOL_BUNDLES_BUCKET_NAME = "test-bundles";
      const { createHookDispatcher } =
        await import("../src/harness/hook-dispatcher.ts");
      const chain: PrincipalLink[] = [
        { kind: "user", id: "user_01", channel: "mcp" },
        { kind: "api", keyKind: "account" },
        { kind: "agent", agentId: "agent_parent" },
      ];
      const dispatcher = createHookDispatcher(
        "acct_test",
        indexFor(["tool.result"]),
        HOOK_CONFIG,
        chain,
      );
      const fire = async (): Promise<unknown> =>
        (
          await dispatcher.runMutation("tool.result", {
            toolName: "bash",
            output: "ok",
          })
        )?.output;

      expect(await fire()).toEqual({ startedBy: chain, frozen: true });
      // A hook already asked for keeps the requester it was asked under.
      const asked = fire();
      dispatcher.setStartedBy(undefined);
      expect(await asked).toEqual({ startedBy: chain, frozen: true });
      expect(await fire()).toEqual({ startedBy: null, frozen: false });
    },
  );
});

describe("channel.message.received rewrite reaches the session", () => {
  realRunnerIt(
    "forwards the rewritten ingress events to the channel handler",
    async () => {
      process.env.TOOL_BUNDLES_BUCKET_NAME = "test-bundles";
      const { createIncomingEventRouter } =
        await import("../src/harness/integrations.ts");
      const { setStorageForTests, resetStorageForTests } =
        await import("../src/shared/storage.ts");
      const { coreRequest } = await import("./helpers/http.ts");

      const hookRecord = indexFor(["channel.message.received"]).get(
        "channel.message.received",
      )![0]!;
      setStorageForTests({
        accountHooks: { getById: async () => hookRecord },
      } as unknown as Parameters<typeof setStorageForTests>[0]);

      const channels = {
        telegram: {
          botToken: crypto.randomUUID(),
          webhookSecret: crypto.randomUUID(),
          allowedChannelIds: ["123"],
        },
      };
      const hookedAgent = {
        accountId: "acct_test",
        agentId: "agent_test",
        name: "Hooked agent",
        status: "active" as const,
        config: {
          channels: channels,
          hooks: { code: [{ hookId: hookRecord.hookId, enabled: true }] },
        },
        createdAt: "2026-07-16T00:00:00.000Z",
        updatedAt: "2026-07-16T00:00:00.000Z",
      };
      const handled: Array<{ content: unknown; events: unknown }> = [];
      try {
        const waited: Promise<unknown>[] = [];
        const route = createIncomingEventRouter({
          accountLoader: async () => ({
            accountId: "acct_test",
            username: "test-account",
            secretHash: crypto.randomUUID(),
            status: "active" as const,
            config: { channels: channels },
            createdAt: "2026-07-16T00:00:00.000Z",
            updatedAt: "2026-07-16T00:00:00.000Z",
          }),
          agentLoader: async () => hookedAgent,
          agentLister: async () => [hookedAgent],
          deploymentLoader: async () => null,
          // The storage stub has no channel records, and a failed lookup refuses the turn.
          channelRecordLoader: async () => null,
          waitUntil: (promise) => waited.push(Promise.resolve(promise)),
        });

        await route(
          coreRequest(
            "POST",
            "/v1/webhooks/acct_test/telegram",
            {
              "x-telegram-bot-api-secret-token":
                channels.telegram.webhookSecret,
            },
            {
              update_id: 7,
              message: {
                message_id: 9,
                date: 1713916800,
                text: "hello",
                chat: { id: 123, type: "private" },
                from: { id: 456, is_bot: false, username: "alice" },
              },
            },
          ),
          {
            handleDirectRequest: async () => new Response("ok"),
            handleChannelRequest: async (event: {
              content: unknown;
              events: unknown;
            }) => {
              handled.push({ content: event.content, events: event.events });
            },
          },
        );
        await Promise.all(waited);
      } finally {
        resetStorageForTests();
      }

      // The test bundle uppercases the text.
      expect(handled).toHaveLength(1);
      expect(handled[0]!.content).toBe("HELLO");
      expect(handled[0]!.events).toEqual([{ role: "user", content: "HELLO" }]);
    },
  );

  // The session builds the turn from the ingress events, not from `content`.
  it("rewrites the newest user ingress event", async () => {
    const { rewriteLatestUserIngressText } =
      await import("../src/harness/integrations.ts");

    const rewritten = rewriteLatestUserIngressText(
      [
        { role: "system" as const, content: "channel joined" },
        { role: "user" as const, content: "hello" },
      ],
      "[channel-context slack:C1 sender:U1] hello",
    );

    expect(rewritten).toEqual([
      { role: "system", content: "channel joined" },
      { role: "user", content: "[channel-context slack:C1 sender:U1] hello" },
    ]);
  });

  it("keeps attachments when a rewrite replaces the text", async () => {
    const { rewriteLatestUserIngressText } =
      await import("../src/harness/integrations.ts");

    expect(
      rewriteLatestUserIngressText(
        [
          {
            role: "user" as const,
            content: [
              { type: "text" as const, text: "my card is 4111 1111" },
              { type: "image" as const, image: "https://zalo.example/x.jpg" },
            ],
          },
        ],
        "my card is [redacted]",
      ),
    ).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "my card is [redacted]" },
          { type: "image", image: "https://zalo.example/x.jpg" },
        ],
      },
    ]);
  });

  it("leaves events untouched when none are user messages", async () => {
    const { rewriteLatestUserIngressText } =
      await import("../src/harness/integrations.ts");
    const events = [{ role: "system" as const, content: "context only" }];

    expect(rewriteLatestUserIngressText(events, "rewritten")).toEqual(events);
  });
});

function fakeTool(execute: () => unknown): ToolSet[string] {
  return { execute: async () => execute() } as unknown as ToolSet[string];
}

function indexFor(
  events: AgentHookEventName[],
): Map<AgentHookEventName, AccountHookRecord[]> {
  const record: AccountHookRecord = {
    accountId: "acct_test",
    hookId: "k17zwc4z4q5ysxm74fgrhd13s88xxtv",
    name: "policy_hook",
    events: events,
    bundleStorageKey: "account-hooks/acct_test/bundles/x.mjs",
    sha256: bundleSha,
    status: "active",
    createdAt: "2026-07-08T00:00:00.000Z",
    updatedAt: "2026-07-08T00:00:00.000Z",
  };

  return new Map(events.map((event) => [event, [record]]));
}
