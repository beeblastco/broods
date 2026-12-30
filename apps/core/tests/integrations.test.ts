import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { RolePrincipal } from "@broods/convex/model/apiAuthorization";
import type { UserToken } from "@broods/convex/model/userToken";
import {
  createIncomingEventRouter,
  listRunnableAgents,
  type AsyncDirectInboundEvent,
  type ChannelInboundEvent,
  type DirectInboundEvent,
  type IntegrationRoutingOptions,
  type StatusInboundEvent,
} from "../src/harness/integrations.ts";
import {
  createSubagentTaskId,
  scopedDirectConversationKey,
  scopedDirectEventId,
} from "../src/shared/runtime-keys.ts";
import type { AuthContext, StageTicketScope } from "../src/shared/auth.ts";
import { setStorageForTests, type Storage } from "../src/shared/storage.ts";
import { coreRequest } from "./helpers/http.ts";

const STAGE_TICKET: StageTicketScope = {
  projectId: "proj_1",
  stageId: "stage_1",
  sandboxWrite: false,
  readOnly: false,
  admin: false,
  expiresAt: 1_900_000_000_000,
};
const CHILD_RUN_ID = `run_${"b".repeat(32)}`;
const TEST_RUN_ID = `run_${"a".repeat(32)}`;

const TEST_ACCOUNT = {
  accountId: "acct_test",
  username: "test-account",
  description: "Test account",
  secretHash: "hash",
  status: "active" as const,
  config: {
    model: {
      provider: "google" as const,
      modelId: "gemini-test",
    },
    provider: {
      google: {
        apiKey: "google-key",
      },
    },
    sandboxes: ["sb_1"],
    workspaces: [{ name: "notes", workspaceId: "ws_a" }],
    channels: {
      slack: {
        botToken: "xoxb-secret",
        signingSecret: "signing-secret",
      },
    },
  },
  createdAt: "2026-04-24T00:00:00.000Z",
  updatedAt: "2026-04-24T00:00:00.000Z",
};

const TEST_AGENT = {
  accountId: "acct_test",
  agentId: "agent_test",
  name: "Test agent",
  status: "active" as const,
  config: { ...TEST_ACCOUNT.config, publicAccess: true },
  createdAt: "2026-04-24T00:00:00.000Z",
  updatedAt: "2026-04-24T00:00:00.000Z",
};

const TEST_AGENT_PRIVATE = {
  ...TEST_AGENT,
  agentId: "agent_private",
  name: "Private agent",
  config: TEST_ACCOUNT.config,
};

const USER_TURN = {
  eventId: "one",
  conversationKey: "chat_1",
  events: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
};

const ORIGINAL_PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL;

beforeEach(() => {
  process.env.PUBLIC_BASE_URL = "https://gateway.broods.app";
});

afterEach(() => {
  if (ORIGINAL_PUBLIC_BASE_URL === undefined)
    delete process.env.PUBLIC_BASE_URL;
  else process.env.PUBLIC_BASE_URL = ORIGINAL_PUBLIC_BASE_URL;
});

describe("direct API ingress", () => {
  it("gives observability scope to a stage ticket, agent socket scope to the embeddable key too", async () => {
    const scopeFor = async (
      stageTicket: boolean,
      socket: "agent-socket" | "observability" = "observability",
    ): Promise<ResponseShape> =>
      await routeIncomingEvent(
        createEvent(
          {},
          { authorization: "Bearer token" },
          {
            rawPath: `/v1/internal/${socket}-scope`,
            addDefaultAgentId: false,
          },
        ),
        createHandlers(),
        {
          authResolver: async (): Promise<AuthContext> => ({
            kind: "deployment",
            account: TEST_ACCOUNT,
            endpointId: "env-endpoint",
            projectSlug: "demo",
            stageSlug: "development",
            ...(stageTicket ? { stageTicket: STAGE_TICKET } : {}),
          }),
        },
      );

    expect((await scopeFor(false)).statusCode).toBe(401);
    const ticket = await scopeFor(true);
    expect(ticket.statusCode).toBe(200);
    expect(JSON.parse(ticket.body ?? "{}")).toMatchObject({
      projectSlug: "demo",
      stageSlug: "development",
      endpointIds: ["env-endpoint"],
      expiresAt: STAGE_TICKET.expiresAt,
    });
    // The agent socket runs every turn through the run paths, which hold the
    // key to public agents of its stage, so the key gets its stage's scope.
    const key = await scopeFor(false, "agent-socket");
    expect(key.statusCode).toBe(200);
    expect(JSON.parse(key.body ?? "{}")).toEqual({
      accountId: TEST_ACCOUNT.accountId,
      projectSlug: "demo",
      stageSlug: "development",
      endpointIds: ["env-endpoint"],
    });
    expect(
      JSON.parse((await scopeFor(true, "agent-socket")).body ?? "{}"),
    ).toMatchObject({ expiresAt: STAGE_TICKET.expiresAt });
  });

  it("returns 401 when the account bearer token is missing", async () => {
    const response = await routeIncomingEvent(
      createEvent({
        eventId: "one",
        conversationKey: "alpha",
        events: [
          {
            role: "user",
            content: [{ type: "text", text: "hello" }],
          },
        ],
      }),
      createHandlers(),
    );

    expect(response.statusCode).toBe(401);
    expect(responseJson(response)).toMatchObject({
      error: { message: "Unauthorized" },
    });
  });

  it("answers a GET on a webhook URL so a provider console sees it live", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        undefined,
        {},
        {
          method: "GET",
          rawPath: "/v1/webhooks/acct_1/slack",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(200);
    expect(responseJson(response)).toEqual({ status: "ok", method: "POST" });
  });

  it("returns 404 for a GET on a path core does not serve", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        undefined,
        {},
        {
          method: "GET",
          rawPath: "/v1/nothing-here",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(404);
  });

  it("returns 405 for unsupported request methods", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        undefined,
        {},
        {
          method: "PUT",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(405);
    expect(response.headers?.allow).toBe("GET, POST");
    expect(responseJson(response)).toMatchObject({
      error: { code: "method_not_allowed" },
    });
  });

  it("accepts an env-scoped runtime key on the public endpoint path and selects the agent by id", async () => {
    const handledEvents: DirectInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(
        {
          agentId: "agent_test",
          eventId: "one",
          conversationKey: "chat_1",
          publicDeploymentIngress: {
            accountId: "acct_other",
            endpointId: "endpoint-other",
            projectSlug: "project-other",
            stageSlug: "stage-other",
          },
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        {
          authorization: "Bearer bsk_example",
        },
        {
          rawPath: "/v1/projects/demo/stages/development/agents/env-endpoint",
          addDefaultAgentId: false,
        },
      ),
      createHandlers({
        handleDirectRequest: capture(
          handledEvents,
          200,
          "ok",
          "text/plain; charset=utf-8",
        ),
      }),
      {
        authResolver: deploymentAuth(),
      },
    );

    expect(response.statusCode).toBe(200);
    expect(handledEvents).toHaveLength(1);
    expect(handledEvents[0]?.agentId).toBe("agent_test");
    expect(handledEvents[0]?.publicConversationKey).toBe("chat_1");
    expect(handledEvents[0]?.publicDeploymentIngress).toEqual(
      deploymentIngress(),
    );
    expect(handledEvents[0]?.events).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "hello" }],
      },
    ]);
  });

  it("preserves websocket connection ids for the NATS worker path", async () => {
    const handledEvents: DirectInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(
        {
          agentId: "agent_test",
          eventId: "one",
          conversationKey: "chat_1",
          connectionId: "conn_123",
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        {
          authorization: "Bearer bsk_example",
        },
        {
          rawPath: "/v1/projects/demo/stages/development/agents/env-endpoint",
          addDefaultAgentId: false,
        },
      ),
      createHandlers({
        handleDirectRequest: async (event) => {
          handledEvents.push(event);

          return {
            statusCode: 202,
            headers: { "Content-Type": "application/json" },
            body: "{}",
          };
        },
      }),
      {
        authResolver: deploymentAuth(),
      },
    );

    expect(response.statusCode).toBe(202);
    expect(handledEvents[0]?.connectionId).toBe("conn_123");
    expect(handledEvents[0]?.publicDeploymentIngress).toEqual(
      deploymentIngress(),
    );
  });

  it("passes a stage ticket's continue request through with the scoped key as given and no events", async () => {
    const handledEvents: DirectInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(
        {
          agentId: "agent_test",
          eventId: "continue-1",
          conversationKey: "acct:acct_test:agent:agent_test:tg:42",
          continue: true,
        },
        { authorization: "Bearer bsk_example" },
        {
          rawPath: "/v1/projects/demo/stages/development/agents/env-endpoint",
          addDefaultAgentId: false,
        },
      ),
      createHandlers({
        handleDirectRequest: capture(handledEvents, 202, "{}"),
      }),
      {
        authResolver: deploymentAuth(STAGE_TICKET),
      },
    );

    expect(response.statusCode).toBe(202);
    expect(handledEvents[0]).toMatchObject({
      continuation: true,
      conversationKey: "acct:acct_test:agent:agent_test:tg:42",
      publicConversationKey: "tg:42",
      events: [],
      endpointId: "env-endpoint",
    });
  });

  it("lets a stage ticket continue a private agent's channel session", async () => {
    const handledEvents: DirectInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(
        {
          agentId: "agent_private",
          eventId: "continue-1",
          conversationKey: "acct:acct_test:agent:agent_private:tg:42",
          continue: true,
        },
        { authorization: "Bearer bdts_test" },
        {
          rawPath: "/v1/projects/demo/stages/development/agents/env-endpoint",
          addDefaultAgentId: false,
        },
      ),
      createHandlers({
        handleDirectRequest: capture(handledEvents, 202, "{}"),
      }),
      {
        authResolver: async (headers): Promise<AuthContext | null> =>
          headers.authorization === "Bearer bdts_test"
            ? {
                kind: "deployment",
                account: TEST_ACCOUNT,
                endpointId: "env-endpoint",
                projectSlug: "demo",
                stageSlug: "development",
                stageTicket: STAGE_TICKET,
              }
            : null,
      },
    );

    expect(response.statusCode).toBe(202);
    expect(handledEvents[0]).toMatchObject({
      agentId: "agent_private",
      continuation: true,
      conversationKey: "acct:acct_test:agent:agent_private:tg:42",
    });
  });

  it("refuses a scoped continue key that is malformed or names another agent", async () => {
    const handlers = createHandlers({
      handleDirectRequest: async () => ({ statusCode: 202, body: "{}" }),
    });
    for (const conversationKey of [
      "acct:acct_test:agent:agent_test:",
      "acct:acct_test:agent:agent_other:tg:42",
      "acct:acct_other:agent:agent_test:tg:42",
    ]) {
      const response = await routeIncomingEvent(
        createEvent(
          {
            eventId: "continue-1",
            conversationKey: conversationKey,
            continue: true,
          },
          { authorization: "Bearer secret" },
          { rawPath: "/v1/runs" },
        ),
        handlers,
      );
      expect(response.statusCode).toBe(404);
    }

    const withOverrides = await routeIncomingEvent(
      createEvent(
        {
          eventId: "continue-1",
          conversationKey: "chat_1",
          continue: true,
          system: "be brief",
        },
        { authorization: "Bearer secret" },
        { rawPath: "/v1/runs" },
      ),
      handlers,
    );
    expect(withOverrides.statusCode).toBe(400);
  });

  it("scopes a public continue key like a run and refuses continue with events", async () => {
    const handledEvents: DirectInboundEvent[] = [];
    const handlers = createHandlers({
      handleDirectRequest: capture(handledEvents, 202, "{}"),
    });

    const accepted = await routeIncomingEvent(
      createEvent(
        { eventId: "continue-1", conversationKey: "chat_1", continue: true },
        { authorization: "Bearer secret" },
        { rawPath: "/v1/runs" },
      ),
      handlers,
    );
    expect(accepted.statusCode).toBe(202);
    expect(handledEvents[0]).toMatchObject({
      continuation: true,
      conversationKey: "acct:acct_test:agent:agent_test:api:chat_1",
      publicConversationKey: "chat_1",
    });

    const rejected = await routeIncomingEvent(
      createEvent(
        {
          eventId: "continue-2",
          conversationKey: "chat_1",
          continue: true,
          events: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        },
        { authorization: "Bearer secret" },
        { rawPath: "/v1/runs" },
      ),
      handlers,
    );
    expect(rejected.statusCode).toBe(400);
    expect(handledEvents).toHaveLength(1);
  });

  it("does not accept public deployment provenance from an account-auth request body", async () => {
    const handledEvents: DirectInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "one",
          conversationKey: "chat_1",
          publicDeploymentIngress: deploymentIngress(),
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        { authorization: "Bearer secret" },
      ),
      createHandlers({
        handleDirectRequest: capture(
          handledEvents,
          200,
          "ok",
          "text/plain; charset=utf-8",
        ),
      }),
    );

    expect(response.statusCode).toBe(200);
    expect(handledEvents[0]?.publicDeploymentIngress).toBeUndefined();
  });

  it("rejects an env-scoped runtime key when the scoped path endpoint does not match", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          agentId: "agent_test",
          eventId: "one",
          conversationKey: "chat_1",
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        {
          authorization: "Bearer bsk_example",
        },
        {
          rawPath:
            "/v1/projects/demo/stages/development/agents/some-other-endpoint",
          addDefaultAgentId: false,
        },
      ),
      createHandlers(),
      {
        authResolver: deploymentAuth(),
      },
    );

    expect(response.statusCode).toBe(401);
  });

  it("refuses the public runtime key for an agent that has not opted into public access", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          agentId: "agent_private",
          eventId: "one",
          conversationKey: "chat_1",
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        {
          authorization: "Bearer bsk_example",
        },
        {
          rawPath: "/v1/projects/demo/stages/development/agents/env-endpoint",
          addDefaultAgentId: false,
        },
      ),
      createHandlers(),
      {
        authResolver: deploymentAuth(),
      },
    );

    expect(response.statusCode).toBe(403);
    expect(responseJson(response)).toMatchObject({
      error: { code: "public_access_disabled" },
    });
  });

  it("answers a runtime key naming an agent of another stage like an unknown agent", async () => {
    const response = await runtimeKeyRequest(USER_TURN, {
      deploymentLoader: async () => ({
        accountId: TEST_ACCOUNT.accountId,
        endpointId: "other-endpoint",
        projectSlug: "demo",
        stageSlug: "production",
      }),
    });

    expect(response.statusCode).toBe(404);
    expect(responseJson(response)).toMatchObject({
      error: { message: "Agent not found" },
    });
  });

  it("refuses system messages and model overrides from a runtime key until the agent allows them", async () => {
    for (const body of [
      { ...USER_TURN, model: { maxOutputTokens: 64 } },
      { ...USER_TURN, system: { role: "system", content: "Be terse." } },
      {
        ...USER_TURN,
        events: [{ role: "system", content: "Be terse." }, ...USER_TURN.events],
      },
    ]) {
      const refused = await runtimeKeyRequest(body);
      expect(refused.statusCode).toBe(403);
      expect(responseJson(refused)).toMatchObject({
        error: { code: "run_overrides_disabled", param: "allowRunOverrides" },
      });

      const allowed = await runtimeKeyRequest(body, {
        agentLoader: async () => ({
          ...TEST_AGENT,
          config: { ...TEST_AGENT.config, allowRunOverrides: true },
        }),
      });
      expect(allowed.statusCode).toBe(200);
    }
  });

  it("accepts tool limits and model selection under allowRunOverrides when no policy is set", async (): Promise<void> => {
    for (const change of [
      { model: { provider: "anthropic", modelId: "small" } },
      { tools: { activeTools: ["read"] } },
    ]) {
      const response = await runtimeKeyRequest(
        { ...USER_TURN, ...change },
        {
          agentLoader: async () => ({
            ...TEST_AGENT,
            config: { ...TEST_AGENT.config, allowRunOverrides: true },
          }),
        },
      );
      expect(response.statusCode).toBe(200);
    }
  });
  it("refuses per-run providerOptions for a harness agent", async () => {
    const response = await runtimeKeyRequest(
      {
        ...USER_TURN,
        model: { providerOptions: { openai: { reasoningEffort: "high" } } },
      },
      {
        agentLoader: async () => ({
          ...TEST_AGENT,
          config: {
            ...TEST_AGENT.config,
            allowRunOverrides: true,
            harness: { type: "codex", permissionMode: "allow-all" },
            sandboxes: ["sandbox_1"],
          },
        }),
      },
    );

    expect(response.statusCode).toBe(400);
    expect(JSON.stringify(responseJson(response))).toContain(
      "model.providerOptions is not supported with config.harness",
    );
  });

  it("refuses per-run requireHook or needsApproval for a harness agent", async (): Promise<void> => {
    for (const tools of [
      { requireHook: ["bash"] },
      { needsApproval: ["bash"] },
    ]) {
      const response = await runtimeKeyRequest(
        { ...USER_TURN, tools: tools },
        {
          agentLoader: async () => ({
            ...TEST_AGENT,
            config: {
              ...TEST_AGENT.config,
              allowRunOverrides: true,
              harness: { type: "codex", permissionMode: "allow-all" },
              sandboxes: ["sandbox_1"],
            },
          }),
        },
      );

      expect(response.statusCode).toBe(400);
      expect(JSON.stringify(responseJson(response))).toContain(
        "not supported with config.harness",
      );
    }
  });

  it("lets a runtime key continue an API conversation but not a channel session", async () => {
    const channel = await runtimeKeyRequest({
      eventId: "continue-1",
      conversationKey: "acct:acct_test:agent:agent_test:tg:42",
      continue: true,
    });
    expect(channel.statusCode).toBe(404);
    expect(responseJson(channel)).toMatchObject({
      error: { message: "Conversation not found" },
    });

    const api = await runtimeKeyRequest({
      eventId: "continue-1",
      conversationKey: "acct:acct_test:agent:agent_test:api:chat_1",
      continue: true,
    });
    expect(api.statusCode).toBe(200);
  });

  it("keeps run overrides open to a member's stage ticket", async () => {
    const response = await runtimeKeyRequest(
      {
        ...USER_TURN,
        system: { role: "system", content: "Be terse." },
        model: { maxOutputTokens: 64 },
      },
      {},
      true,
    );

    expect(response.statusCode).toBe(200);
  });

  it("rejects a non-boolean background flag instead of coercing it", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          background: "yes",
          eventId: "one",
          conversationKey: "alpha",
          events: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        },
        { authorization: "Bearer secret" },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(400);
    expect(responseJson(response)).toMatchObject({
      error: {
        message: expect.stringMatching(/background/),
        type: "invalid_request_error",
      },
    });
  });

  it("keeps direct API disabled for a path that matches no run shape", async () => {
    // The retired slug-first URL parses as no run shape; a gate keyed on shapes would dispatch it.
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "one",
          conversationKey: "alpha",
          events: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        },
        { authorization: "Bearer secret" },
        { rawPath: "/v1/demo/agents/development/env_123" },
      ),
      createHandlers(),
      { directApiEnabled: false },
    );

    expect(response.statusCode).toBe(404);
    expect(responseJson(response)).toMatchObject({
      error: { message: "Direct API is disabled" },
    });
  });

  it("returns 404 for direct sync and async POST when direct API is disabled", async () => {
    const body = {
      eventId: "one",
      conversationKey: "alpha",
      events: [
        {
          role: "user",
          content: [{ type: "text", text: "hello" }],
        },
      ],
    };

    const syncResponse = await routeIncomingEvent(
      createEvent(body, { authorization: "Bearer secret" }),
      createHandlers(),
      { directApiEnabled: false },
    );
    const asyncResponse = await routeIncomingEvent(
      createEvent(
        { ...body, background: true },
        { authorization: "Bearer secret" },
      ),
      createHandlers(),
      { directApiEnabled: false },
    );

    expect(syncResponse.statusCode).toBe(404);
    expect(responseJson(syncResponse)).toMatchObject({
      error: { message: "Direct API is disabled" },
    });
    expect(asyncResponse.statusCode).toBe(404);
    expect(responseJson(asyncResponse)).toMatchObject({
      error: { message: "Direct API is disabled" },
    });
  });

  it("returns 401 when the bearer token is malformed", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "one",
          conversationKey: "alpha",
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        {
          authorization: "Bearer secret extra",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(401);
    expect(responseJson(response)).toMatchObject({
      error: { message: "Unauthorized" },
    });
  });

  it("returns 401 when the bearer token does not match", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "one",
          conversationKey: "alpha",
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        {
          authorization: "Bearer secrets",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(401);
    expect(responseJson(response)).toMatchObject({
      error: { message: "Unauthorized" },
    });
  });

  it("returns 400 for invalid direct API JSON", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        undefined,
        {
          authorization: "Bearer secret",
        },
        {
          rawBody: "{",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(400);
    expect(
      (responseJson(response) as { error: { message: string } }).error.message,
    ).toContain("Invalid request JSON:");
  });

  it("returns 400 when eventId or conversationKey is missing", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "one",
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        {
          authorization: "Bearer secret",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(400);
    expect(responseJson(response)).toMatchObject({
      error: {
        message: "Request body must include eventId and conversationKey",
      },
    });
  });

  it("requires an agentId for direct API requests", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          agentId: undefined,
          eventId: "one",
          conversationKey: "alpha",
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        {
          authorization: "Bearer secret",
        },
        {
          addDefaultAgentId: false,
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(400);
    expect(responseJson(response)).toMatchObject({
      error: { message: "Request body must include agentId" },
    });
  });

  it("returns 404 when the requested agent does not exist", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          agentId: "missing-agent",
          eventId: "one",
          conversationKey: "alpha",
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        {
          authorization: "Bearer secret",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(404);
    expect(responseJson(response)).toMatchObject({
      error: { message: "Agent not found" },
    });
  });

  it("rejects reserved direct event prefixes", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "gh:issue",
          conversationKey: "alpha",
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        {
          authorization: "Bearer secret",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(400);
    expect(responseJson(response)).toMatchObject({
      error: { message: "eventId uses a reserved internal prefix" },
    });
  });

  it("rejects server-issued subagent task ids as direct ingress event ids", async () => {
    const taskId = createSubagentTaskId(
      scopedDirectEventId(
        TEST_ACCOUNT.accountId,
        TEST_AGENT.agentId,
        "parent-one",
      ),
      "019833ce-7f5d-7000-8000-000000000001",
    );
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: taskId,
          conversationKey: "alpha",
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        {
          authorization: "Bearer bsk_example",
        },
      ),
      createHandlers(),
      {
        authResolver: deploymentAuth(),
      },
    );

    expect(response.statusCode).toBe(400);
    expect(responseJson(response)).toMatchObject({
      error: { message: "eventId uses a reserved internal prefix" },
    });
  });

  it("rejects reserved direct conversation prefixes", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "one",
          conversationKey: "gh:owner/repo:issue:1",
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        {
          authorization: "Bearer secret",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(400);
    expect(responseJson(response)).toMatchObject({
      error: {
        message: "conversationKey uses a reserved channel or internal prefix",
      },
    });
  });

  it("returns 400 when the events field is not an array", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "one",
          conversationKey: "alpha",
          events: "hello",
        },
        {
          authorization: "Bearer secret",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(400);
    expect(responseJson(response)).toMatchObject({
      error: { message: "Request body field 'events' must be an array" },
    });
  });

  it("returns 400 when the events array is empty", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "one",
          conversationKey: "alpha",
          events: [],
        },
        {
          authorization: "Bearer secret",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(400);
    expect(responseJson(response)).toMatchObject({
      error: {
        message:
          "Request body must include a non-empty events or answers array",
      },
    });
  });

  it("returns 400 when answers carry run overrides the resumed run would drop", async (): Promise<void> => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "one",
          conversationKey: "alpha",
          answers: [{ statusId: "status_1", answers: { q1: ["yes"] } }],
          system: { role: "system", content: "Be brief." },
        },
        {
          authorization: "Bearer secret",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(400);
    expect(responseJson(response)).toMatchObject({
      error: {
        message:
          "Request body cannot combine continue or answers with system, model or tool overrides",
      },
    });
  });

  it("returns 400 when a direct event is not an object", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "one",
          conversationKey: "alpha",
          events: ["hello"],
        },
        {
          authorization: "Bearer secret",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(400);
    expect(responseJson(response)).toMatchObject({
      error: { message: "Each direct event must be an object" },
    });
  });

  it("returns 400 when persist is set on a non-system event", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "one",
          conversationKey: "alpha",
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
              persist: false,
            },
          ],
        },
        {
          authorization: "Bearer secret",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(400);
    expect(responseJson(response)).toMatchObject({
      error: { message: "Only system-role events may set persist" },
    });
  });

  it("rejects persisted system events", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "one",
          conversationKey: "alpha",
          events: [
            {
              role: "system",
              content: "persist me",
              persist: true,
            },
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        {
          authorization: "Bearer secret",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(400);
    expect(responseJson(response)).toMatchObject({
      error: { message: "Direct API system events cannot be persisted" },
    });
  });

  it("normalizes direct events before handing them to the application handler", async () => {
    const handledEvents: DirectInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "one",
          conversationKey: "alpha",
          events: [
            {
              role: "system",
              content: "be brief",
              persist: false,
            },
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        {
          authorization: "Bearer secret",
        },
      ),
      createHandlers({
        handleDirectRequest: capture(
          handledEvents,
          200,
          "ok",
          "text/plain; charset=utf-8",
        ),
      }),
    );

    expect(response.statusCode).toBe(200);
    expect(handledEvents).toHaveLength(1);
    const directEvent = handledEvents[0];
    if (directEvent == null) {
      throw new Error("Expected direct event to be handled");
    }
    expect(directEvent.eventId).toBe("acct:acct_test:agent:agent_test:api:one");
    expect(directEvent.accountId).toBe("acct_test");
    expect(directEvent.agentId).toBe("agent_test");
    expect(directEvent.agentConfig).toEqual({
      model: {
        provider: "google",
        modelId: "gemini-test",
      },
      provider: {
        google: {
          apiKey: "google-key",
        },
      },
      sandboxes: ["sb_1"],
      workspaces: [{ name: "notes", workspaceId: "ws_a" }],
      publicAccess: true,
    });
    expect(directEvent.publicEventId).toBe("one");
    expect(directEvent.requestedMode).toBe("steer");
    expect(directEvent.idempotencyKey).toBe("one");
    expect(directEvent.conversationKey).toBe(
      "acct:acct_test:agent:agent_test:api:alpha",
    );
    expect(directEvent.publicConversationKey).toBe("alpha");
    expect(directEvent.events).toEqual([
      {
        role: "system",
        content: "be brief",
        persist: false,
      },
      {
        role: "user",
        content: [{ type: "text", text: "hello" }],
      },
    ]);
  });

  it("parses explicit ingress mode and idempotency identity", async () => {
    const handledEvents: DirectInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "steer-1",
          conversationKey: "alpha",
          mode: "steer",
          idempotencyKey: "client-operation-1",
          events: [{ role: "user", content: "change direction" }],
        },
        { authorization: "Bearer secret" },
      ),
      createHandlers({
        handleDirectRequest: capture(handledEvents, 202, "{}"),
      }),
    );

    expect(response.statusCode).toBe(202);
    expect(handledEvents[0]).toMatchObject({
      requestedMode: "steer",
      idempotencyKey: "client-operation-1",
      publicEventId: "steer-1",
      publicConversationKey: "alpha",
    });
  });

  it("rejects an idempotency key that is not a string", async () => {
    const handledEvents: DirectInboundEvent[] = [];
    const handlers = createHandlers({
      handleDirectRequest: capture(handledEvents, 202, "{}"),
    });
    const numeric = await routeIncomingEvent(
      createEvent(
        {
          eventId: "numeric-key",
          conversationKey: "alpha",
          idempotencyKey: 42,
          events: [{ role: "user", content: "hello" }],
        },
        { authorization: "Bearer secret" },
      ),
      handlers,
    );
    const object = await routeIncomingEvent(
      createEvent(
        {
          eventId: "object-key",
          conversationKey: "alpha",
          idempotencyKey: { id: 42 },
          events: [{ role: "user", content: "hello" }],
        },
        { authorization: "Bearer secret" },
      ),
      handlers,
    );

    expect(numeric.statusCode).toBe(400);
    expect(numeric.body).toContain("idempotencyKey must be a string");
    expect(object.statusCode).toBe(400);
    expect(handledEvents).toHaveLength(0);
  });

  it("passes top-level system as ephemeral AI SDK system messages", async () => {
    const handledEvents: DirectInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "system-override",
          conversationKey: "alpha",
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
          system: {
            role: "system",
            content: "one-turn instruction",
            providerOptions: {
              anthropic: { cacheControl: { type: "ephemeral" } },
            },
          },
        },
        {
          authorization: "Bearer secret",
        },
      ),
      createHandlers({
        handleDirectRequest: capture(
          handledEvents,
          200,
          "ok",
          "text/plain; charset=utf-8",
        ),
      }),
    );

    expect(response.statusCode).toBe(200);
    expect(handledEvents[0]?.ephemeralSystem).toEqual([
      {
        role: "system",
        content: "one-turn instruction",
        providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
      },
    ]);
  });

  it("rejects the params wrapper on direct API requests", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "params-wrapper",
          conversationKey: "alpha",
          events: [
            { role: "user", content: [{ type: "text", text: "hello" }] },
          ],
          params: { model: { temperature: 0 } },
        },
        {
          authorization: "Bearer secret",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(400);
    expect(response.body).toContain("Request body params is not supported");
  });

  it("accepts direct tool approval response events", async () => {
    const handledEvents: DirectInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "approval-one",
          conversationKey: "alpha",
          events: [
            {
              role: "tool",
              content: [
                {
                  type: "tool-approval-response",
                  approvalId: "approval-1",
                  approved: true,
                  reason: "confirmed",
                },
              ],
            },
          ],
        },
        {
          authorization: "Bearer secret",
        },
      ),
      createHandlers({
        handleDirectRequest: capture(
          handledEvents,
          200,
          "ok",
          "text/plain; charset=utf-8",
        ),
      }),
    );

    expect(response.statusCode).toBe(200);
    expect(handledEvents[0]?.events).toEqual([
      {
        role: "tool",
        content: [
          {
            type: "tool-approval-response",
            approvalId: "approval-1",
            approved: true,
            reason: "confirmed",
          },
        ],
      },
    ]);
  });

  it("rejects direct tool events that are not approval responses", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "tool-result",
          conversationKey: "alpha",
          events: [
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: "tool-call-1",
                  toolName: "bash",
                  output: { type: "text", value: "done" },
                },
              ],
            },
          ],
        },
        {
          authorization: "Bearer secret",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(400);
    expect(responseJson(response)).toMatchObject({
      error: {
        message:
          "Direct API tool events may include only tool-approval-response parts",
      },
    });
  });

  it("rejects empty direct tool events", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "empty-tool",
          conversationKey: "alpha",
          events: [
            {
              role: "tool",
              content: [],
            },
          ],
        },
        {
          authorization: "Bearer secret",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(400);
    expect(responseJson(response)).toMatchObject({
      error: {
        message:
          "Direct API tool events may include only tool-approval-response parts",
      },
    });
  });

  it("routes async direct API requests with a status URL", async () => {
    const handledEvents: AsyncDirectInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(
        {
          background: true,
          eventId: "one",
          conversationKey: "alpha",
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        {
          authorization: "Bearer secret",
          host: "example.lambda-url.aws",
          "x-forwarded-proto": "https",
        },
        {
          rawPath: "/v1/runs",
        },
      ),
      createHandlers({
        handleAsyncRequest: async (event) => {
          handledEvents.push(event);

          return {
            statusCode: 202,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ statusUrl: event.statusUrl }),
          };
        },
      }),
    );

    expect(response.statusCode).toBe(202);
    expect(handledEvents).toHaveLength(1);
    expect(handledEvents[0]?.eventId).toBe(
      "acct:acct_test:agent:agent_test:api:one",
    );
    expect(handledEvents[0]?.statusUrl).toBe(
      `https://gateway.broods.app/v1/runs/${handledEvents[0]?.runId}`,
    );
    expect(handledEvents[0]?.publicDeploymentIngress).toBeUndefined();
  });

  it("routes async direct API requests with an env-scoped runtime key", async () => {
    const handledEvents: AsyncDirectInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(
        {
          agentId: "agent_test",
          background: true,
          eventId: "one",
          conversationKey: "alpha",
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        {
          authorization: "Bearer bsk_example",
          host: "example.lambda-url.aws",
          "x-forwarded-proto": "https",
        },
        {
          rawPath: "/v1/runs",
          addDefaultAgentId: false,
        },
      ),
      createHandlers({
        handleAsyncRequest: async (event) => {
          handledEvents.push(event);

          return {
            statusCode: 202,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ statusUrl: event.statusUrl }),
          };
        },
      }),
      {
        authResolver: deploymentAuth(),
      },
    );

    expect(response.statusCode).toBe(202);
    expect(handledEvents).toHaveLength(1);
    expect(handledEvents[0]?.eventId).toBe(
      "acct:acct_test:agent:agent_test:api:one",
    );
    expect(handledEvents[0]?.statusUrl).toBe(
      `https://gateway.broods.app/v1/runs/${handledEvents[0]?.runId}`,
    );
    expect(handledEvents[0]?.publicDeploymentIngress).toEqual(
      deploymentIngress(),
    );
  });

  it("routes scoped async direct API requests with an env-scoped runtime key", async () => {
    const handledEvents: AsyncDirectInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(
        {
          agentId: "agent_test",
          background: true,
          eventId: "one",
          conversationKey: "alpha",
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        {
          authorization: "Bearer bsk_example",
          host: "gateway.broods.app",
          "x-forwarded-proto": "https",
        },
        {
          rawPath: "/v1/projects/demo/stages/development/agents/env-endpoint",
          addDefaultAgentId: false,
        },
      ),
      createHandlers({
        handleAsyncRequest: async (event) => {
          handledEvents.push(event);

          return {
            statusCode: 202,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ statusUrl: event.statusUrl }),
          };
        },
      }),
      {
        authResolver: deploymentAuth(),
      },
    );

    expect(response.statusCode).toBe(202);
    expect(handledEvents).toHaveLength(1);
    expect(handledEvents[0]?.endpointId).toBe("env-endpoint");
    expect(handledEvents[0]?.projectSlug).toBe("demo");
    expect(handledEvents[0]?.stageSlug).toBe("development");
    expect(handledEvents[0]?.statusUrl).toBe(
      `https://gateway.broods.app/v1/runs/${handledEvents[0]?.runId}`,
    );
  });

  it("rejects per-request webhook callback config for direct API requests", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          eventId: "one",
          conversationKey: "alpha",
          webhookUrl: "https://callbacks.example/hook",
          events: [
            {
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
        },
        {
          authorization: "Bearer secret",
          "x-webhook-secret": "webhook-secret",
        },
      ),
      createHandlers(),
    );

    expect(response.statusCode).toBe(400);
    expect(responseJson(response)).toMatchObject({
      error: {
        message:
          "Per-request webhook callbacks are no longer supported; configure config.hooks.webhook on the agent",
      },
    });
  });

  it("routes status requests through direct API auth", async () => {
    const handledEvents: StatusInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(
        undefined,
        {
          authorization: "Bearer secret",
        },
        {
          method: "GET",
          rawPath: `/v1/runs/${TEST_RUN_ID}`,
          rawQueryString: "agentId=agent_test",
        },
      ),
      createHandlers({
        handleStatusRequest: async (event) => {
          handledEvents.push(event);

          return {
            statusCode: 200,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: "processing" }),
          };
        },
      }),
    );

    expect(response.statusCode).toBe(200);
    expect(handledEvents).toMatchObject([
      {
        accountId: "acct_test",
        agentId: "agent_test",
        eventId: "acct:acct_test:agent:agent_test:api:one",
        publicEventId: "one",
      },
    ]);
  });

  it("answers 404 for a run id that resolves to nothing", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        undefined,
        { authorization: "Bearer secret" },
        { method: "GET", rawPath: `/v1/runs/${TEST_RUN_ID}` },
      ),
      createHandlers({
        handleStatusRequest: async () => {
          throw new Error("an unresolved run must not reach the handler");
        },
      }),
      { ingressStatusLoader: async () => null },
    );

    expect(response.statusCode).toBe(404);
    expect(responseJson(response)).toMatchObject({
      error: { code: "run_not_found" },
    });
  });

  it("refuses a run id this API did not issue", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        undefined,
        { authorization: "Bearer secret" },
        { method: "GET", rawPath: "/v1/runs/one" },
      ),
      createHandlers({
        handleStatusRequest: async () => {
          throw new Error("a malformed run id must not reach the handler");
        },
      }),
      {
        ingressStatusLoader: async () => {
          throw new Error("a malformed run id must not reach storage");
        },
      },
    );

    expect(response.statusCode).toBe(400);
  });

  it("resolves a subagent run to its child agent and scoped event id", async () => {
    const parentEventId = scopedDirectEventId(
      TEST_ACCOUNT.accountId,
      TEST_AGENT.agentId,
      "parent-one",
    );
    const taskId = createSubagentTaskId(
      parentEventId,
      "019833ce-7f5d-7000-8000-000000000001",
    );
    const childAgentId = `virtual_subagent_${taskId}`;
    const handledEvents: StatusInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(
        undefined,
        {
          authorization: "Bearer secret",
        },
        {
          method: "GET",
          rawPath: `/v1/runs/${CHILD_RUN_ID}`,
        },
      ),
      createHandlers({
        handleStatusRequest: async (event) => {
          handledEvents.push(event);

          return {
            statusCode: 200,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: "processing" }),
          };
        },
      }),
      {
        ingressStatusLoader: async () =>
          ingressStatus(
            scopedDirectEventId(TEST_ACCOUNT.accountId, childAgentId, taskId),
            "subagent-child",
            childAgentId,
            CHILD_RUN_ID,
          ),
      },
    );

    expect(response.statusCode).toBe(200);
    expect(handledEvents).toMatchObject([
      {
        accountId: TEST_ACCOUNT.accountId,
        agentId: childAgentId,
        runId: CHILD_RUN_ID,
        eventId: scopedDirectEventId(
          TEST_ACCOUNT.accountId,
          childAgentId,
          taskId,
        ),
        publicEventId: taskId,
      },
    ]);
  });

  it("routes status requests through env-scoped runtime key auth", async () => {
    const handledEvents: StatusInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(
        undefined,
        {
          authorization: "Bearer bsk_example",
        },
        {
          method: "GET",
          rawPath: `/v1/runs/${TEST_RUN_ID}`,
          rawQueryString: "agentId=agent_test",
        },
      ),
      createHandlers({
        handleStatusRequest: async (event) => {
          handledEvents.push(event);

          return {
            statusCode: 200,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: "processing" }),
          };
        },
      }),
      {
        authResolver: deploymentAuth(),
        ingressStatusLoader: async () =>
          ingressStatus(
            scopedDirectEventId(
              TEST_ACCOUNT.accountId,
              TEST_AGENT.agentId,
              "one",
            ),
            "alpha",
          ),
      },
    );

    expect(response.statusCode).toBe(200);
    expect(handledEvents).toMatchObject([
      {
        accountId: "acct_test",
        agentId: "agent_test",
        eventId: "acct:acct_test:agent:agent_test:api:one",
        publicEventId: "one",
      },
    ]);
  });

  it("refuses deployment-key status reads for agents without public access", async () => {
    const handledEvents: StatusInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(
        undefined,
        {
          authorization: "Bearer bsk_example",
        },
        {
          method: "GET",
          rawPath: `/v1/runs/${TEST_RUN_ID}`,
        },
      ),
      createHandlers({
        handleStatusRequest: async (event) => {
          handledEvents.push(event);

          return {
            statusCode: 200,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: "processing" }),
          };
        },
      }),
      {
        authResolver: deploymentAuth(),
        ingressStatusLoader: async () =>
          ingressStatus(
            scopedDirectEventId(
              TEST_ACCOUNT.accountId,
              TEST_AGENT_PRIVATE.agentId,
              "one",
            ),
            "alpha",
            TEST_AGENT_PRIVATE.agentId,
          ),
      },
    );

    expect(response.statusCode).toBe(403);
    expect(responseJson(response)).toMatchObject({
      error: { code: "public_access_disabled" },
    });
    expect(handledEvents).toEqual([]);
  });

  it("lets a read-only stage ticket read a run but start none and list no agent", async () => {
    const handledEvents: DirectInboundEvent[] = [];
    const readOnly: AuthContext = {
      kind: "deployment",
      account: TEST_ACCOUNT,
      endpointId: "env-endpoint",
      projectSlug: "demo",
      stageSlug: "development",
      stageTicket: { ...STAGE_TICKET, readOnly: true },
    };
    const handlers = createHandlers({
      handleDirectRequest: capture(handledEvents, 202, "{}"),
      handleStatusRequest: async () => ({ statusCode: 200, body: "{}" }),
    });
    const options: IntegrationRoutingOptions = {
      authResolver: async (): Promise<AuthContext> => readOnly,
      ingressStatusLoader: async () =>
        ingressStatus(
          scopedDirectEventId(
            TEST_ACCOUNT.accountId,
            TEST_AGENT_PRIVATE.agentId,
            "one",
          ),
          "alpha",
          TEST_AGENT_PRIVATE.agentId,
        ),
    };

    const run = await routeIncomingEvent(
      createEvent(
        {
          agentId: "agent_private",
          eventId: "continue-1",
          conversationKey: "acct:acct_test:agent:agent_private:tg:42",
          continue: true,
        },
        { authorization: "Bearer bdts_test" },
        {
          rawPath: "/v1/projects/demo/stages/development/agents/env-endpoint",
          addDefaultAgentId: false,
        },
      ),
      handlers,
      options,
    );
    expect(run.statusCode).toBe(403);
    expect(responseJson(run)).toMatchObject({
      error: { code: "read_only_session" },
    });
    expect(handledEvents).toEqual([]);

    const status = await routeIncomingEvent(
      createEvent(
        undefined,
        { authorization: "Bearer bdts_test" },
        { method: "GET", rawPath: `/v1/runs/${TEST_RUN_ID}` },
      ),
      handlers,
      options,
    );
    expect(status.statusCode).toBe(200);

    setStorageForTests({
      agents: { listForEndpoint: async () => [TEST_AGENT_PRIVATE] },
    } as unknown as Storage);
    try {
      expect(await listRunnableAgents(readOnly)).toEqual([]);
      expect(
        await listRunnableAgents({ ...readOnly, stageTicket: STAGE_TICKET }),
      ).toEqual([TEST_AGENT_PRIVATE]);
    } finally {
      setStorageForTests(null);
    }
  });

  it("lets a stage ticket read back a run on a private agent of its stage", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        undefined,
        { authorization: "Bearer ticket" },
        { method: "GET", rawPath: `/v1/runs/${TEST_RUN_ID}` },
      ),
      createHandlers({
        handleStatusRequest: async () => ({
          statusCode: 200,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "processing" }),
        }),
      }),
      {
        authResolver: async (): Promise<AuthContext> => ({
          kind: "deployment",
          account: TEST_ACCOUNT,
          endpointId: "env-endpoint",
          projectSlug: "demo",
          stageSlug: "development",
          stageTicket: STAGE_TICKET,
        }),
        ingressStatusLoader: async () =>
          ingressStatus(
            scopedDirectEventId(
              TEST_ACCOUNT.accountId,
              TEST_AGENT_PRIVATE.agentId,
              "one",
            ),
            "alpha",
            TEST_AGENT_PRIVATE.agentId,
          ),
      },
    );

    expect(response.statusCode).toBe(200);
  });

  it.each(["channel", "cron/internal", "account-auth direct"])(
    "refuses deployment-key status access to %s ingress without public deployment provenance",
    async (source) => {
      const eventId = scopedDirectEventId(
        TEST_ACCOUNT.accountId,
        TEST_AGENT.agentId,
        "one",
      );
      const response = await deploymentStatusRequest(
        TEST_RUN_ID,
        createHandlers({
          handleStatusRequest: async () => {
            throw new Error("unauthorized status must not reach the handler");
          },
        }),
        {
          ingressStatusLoader: async () => ({
            ...ingressStatus(eventId, `${source}-conversation`),
            publicDeploymentIngress: undefined,
          }),
        },
      );

      expect(response.statusCode).toBe(403);
      expect(responseJson(response)).toMatchObject({
        error: { code: "status_access_denied" },
      });
    },
  );

  it.each([
    ["accountId", "acct_other"],
    ["endpointId", "endpoint-other"],
    ["projectSlug", "project-other"],
    ["stageSlug", "stage-other"],
  ] as const)(
    "requires the public deployment ingress %s to match exactly",
    async (field, value) => {
      const eventId = scopedDirectEventId(
        TEST_ACCOUNT.accountId,
        TEST_AGENT.agentId,
        "one",
      );
      const response = await deploymentStatusRequest(
        TEST_RUN_ID,
        createHandlers({
          handleStatusRequest: async () => {
            throw new Error("unauthorized status must not reach the handler");
          },
        }),
        {
          ingressStatusLoader: async () => ({
            ...ingressStatus(eventId, "parent-conversation"),
            publicDeploymentIngress: deploymentIngress({ [field]: value }),
          }),
        },
      );

      expect(response.statusCode).toBe(403);
      expect(responseJson(response)).toMatchObject({
        error: { code: "status_access_denied" },
      });
    },
  );

  it.each([
    { childKind: "virtual", label: "virtual" },
    { childKind: "private", label: "private predefined" },
  ] as const)(
    "authorizes $label child status through its durable public parent scope",
    async ({ childKind }) => {
      const parentEventId = scopedDirectEventId(
        TEST_ACCOUNT.accountId,
        TEST_AGENT.agentId,
        "parent-one",
      );
      const taskId = createSubagentTaskId(
        parentEventId,
        "019833ce-7f5d-7000-8000-000000000001",
      );
      const childAgentId =
        childKind === "virtual"
          ? `virtual_subagent_${taskId}`
          : TEST_AGENT_PRIVATE.agentId;
      const childEventId = scopedDirectEventId(
        TEST_ACCOUNT.accountId,
        childAgentId,
        taskId,
      );
      const childConversationKey = scopedDirectConversationKey(
        TEST_ACCOUNT.accountId,
        childAgentId,
        "subagent-child",
      );
      const handledEvents: StatusInboundEvent[] = [];

      const response = await deploymentStatusRequest(
        CHILD_RUN_ID,
        createHandlers({
          handleStatusRequest: async (event) => {
            handledEvents.push(event);

            return {
              statusCode: 200,
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                status: "processing",
                conversationKey: "subagent-child",
              }),
            };
          },
        }),
        {
          asyncAgentResultLoader: async () => ({
            accountId: TEST_ACCOUNT.accountId,
            eventId: childEventId,
            conversationKey: childConversationKey,
            status: "processing",
            createdAt: "2026-07-24T00:00:00.000Z",
            updatedAt: "2026-07-24T00:00:00.000Z",
            expiresAt: 1,
          }),
          ingressStatusLoader: async () =>
            ingressStatus(
              childEventId,
              "subagent-child",
              childAgentId,
              CHILD_RUN_ID,
            ),
          ingressStatusByEventIdLoader: async () =>
            ingressStatus(parentEventId, "parent-conversation"),
        },
      );

      expect(response.statusCode).toBe(200);
      expect(handledEvents).toMatchObject([
        {
          accountId: TEST_ACCOUNT.accountId,
          agentId: childAgentId,
          eventId: childEventId,
          publicEventId: taskId,
        },
      ]);
    },
  );

  it("lets a stage ticket read a subagent of a private parent, never the runtime key", async () => {
    const fixture = subagentStatusFixture({
      parentEventId: scopedDirectEventId(
        TEST_ACCOUNT.accountId,
        TEST_AGENT_PRIVATE.agentId,
        "parent-one",
      ),
    });
    const read = (stageTicket: boolean): Promise<ResponseShape> =>
      deploymentStatusRequest(
        CHILD_RUN_ID,
        createHandlers({
          handleStatusRequest: async () => ({
            statusCode: 200,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: "processing" }),
          }),
        }),
        {
          asyncAgentResultLoader: async () => fixture.childResult,
          ingressStatusLoader: async () =>
            ingressStatus(
              fixture.childResult.eventId,
              "subagent-child",
              fixture.childAgentId,
              CHILD_RUN_ID,
            ),
          ingressStatusByEventIdLoader: async () =>
            ingressStatus(
              fixture.parentEventId,
              "parent-conversation",
              TEST_AGENT_PRIVATE.agentId,
            ),
        },
        stageTicket,
      );

    expect((await read(false)).statusCode).toBe(403);
    expect((await read(true)).statusCode).toBe(200);
  });

  it("rejects subagent status when the durable parent lacks public deployment provenance", async () => {
    const fixture = subagentStatusFixture();
    const response = await deploymentStatusRequest(
      CHILD_RUN_ID,
      createHandlers({
        handleStatusRequest: async () => {
          throw new Error("unauthorized status must not reach the handler");
        },
      }),
      {
        asyncAgentResultLoader: async () => fixture.childResult,
        ingressStatusLoader: async () =>
          ingressStatus(
            fixture.childResult.eventId,
            "subagent-child",
            fixture.childAgentId,
            CHILD_RUN_ID,
          ),
        ingressStatusByEventIdLoader: async () => ({
          ...ingressStatus(fixture.parentEventId, "parent-conversation"),
          publicDeploymentIngress: undefined,
        }),
      },
    );

    expect(response.statusCode).toBe(403);
    expect(responseJson(response)).toMatchObject({
      error: { code: "status_access_denied" },
    });
  });

  it.each([
    ["accountId", "acct_other"],
    ["endpointId", "endpoint-other"],
    ["projectSlug", "project-other"],
    ["stageSlug", "stage-other"],
  ] as const)(
    "rejects subagent status when the parent ingress %s does not match",
    async (field, value) => {
      const fixture = subagentStatusFixture();
      const response = await deploymentStatusRequest(
        CHILD_RUN_ID,
        createHandlers({
          handleStatusRequest: async () => {
            throw new Error("unauthorized status must not reach the handler");
          },
        }),
        {
          asyncAgentResultLoader: async () => fixture.childResult,
          ingressStatusLoader: async () =>
            ingressStatus(
              fixture.childResult.eventId,
              "subagent-child",
              fixture.childAgentId,
              CHILD_RUN_ID,
            ),
          ingressStatusByEventIdLoader: async () => ({
            ...ingressStatus(fixture.parentEventId, "parent-conversation"),
            publicDeploymentIngress: deploymentIngress({ [field]: value }),
          }),
        },
      );

      expect(response.statusCode).toBe(403);
      expect(responseJson(response)).toMatchObject({
        error: { code: "status_access_denied" },
      });
    },
  );

  it("rejects subagent status when the parent belongs to another endpoint", async () => {
    const fixture = subagentStatusFixture();
    const response = await deploymentStatusRequest(
      CHILD_RUN_ID,
      createHandlers({
        handleStatusRequest: async () => {
          throw new Error("unauthorized status must not reach the handler");
        },
      }),
      {
        asyncAgentResultLoader: async () => fixture.childResult,
        deploymentLoader: async () => ({
          accountId: TEST_ACCOUNT.accountId,
          endpointId: "other-endpoint",
          projectSlug: "demo",
          stageSlug: "development",
        }),
        ingressStatusLoader: async () =>
          ingressStatus(
            fixture.childResult.eventId,
            "subagent-child",
            fixture.childAgentId,
            CHILD_RUN_ID,
          ),
        ingressStatusByEventIdLoader: async () =>
          ingressStatus(fixture.parentEventId, "parent-conversation"),
      },
    );

    expect(response.statusCode).toBe(403);
    expect(responseJson(response)).toMatchObject({
      error: { code: "status_access_denied" },
    });
  });

  it("rejects subagent status with cross-account parent correlation", async () => {
    const fixture = subagentStatusFixture({
      parentEventId: scopedDirectEventId(
        "acct_other",
        TEST_AGENT.agentId,
        "parent-one",
      ),
    });
    const response = await deploymentStatusRequest(
      CHILD_RUN_ID,
      createHandlers({
        handleStatusRequest: async () => {
          throw new Error("unauthorized status must not reach the handler");
        },
      }),
      {
        asyncAgentResultLoader: async () => fixture.childResult,
        ingressStatusLoader: async () =>
          ingressStatus(
            fixture.childResult.eventId,
            "subagent-child",
            fixture.childAgentId,
            CHILD_RUN_ID,
          ),
        ingressStatusByEventIdLoader: async () => {
          throw new Error(
            "cross-account parent must be rejected before its lookup",
          );
        },
      },
    );

    expect(response.statusCode).toBe(403);
    expect(responseJson(response)).toMatchObject({
      error: { code: "status_access_denied" },
    });
  });

  it("rejects a fabricated subagent task without its exact durable child row", async () => {
    const fixture = subagentStatusFixture();
    const response = await deploymentStatusRequest(
      CHILD_RUN_ID,
      createHandlers({
        handleStatusRequest: async () => {
          throw new Error("unauthorized status must not reach the handler");
        },
      }),
      {
        asyncAgentResultLoader: async () => null,
        ingressStatusLoader: async () =>
          ingressStatus(
            fixture.childResult.eventId,
            "subagent-child",
            fixture.childAgentId,
            CHILD_RUN_ID,
          ),
        ingressStatusByEventIdLoader: async () => {
          throw new Error(
            "a missing child row must be rejected before the parent lookup",
          );
        },
      },
    );

    expect(response.statusCode).toBe(403);
    expect(responseJson(response)).toMatchObject({
      error: { code: "status_access_denied" },
    });
  });

  it("rejects a child row whose conversation is scoped to another agent", async () => {
    const fixture = subagentStatusFixture();
    const response = await deploymentStatusRequest(
      CHILD_RUN_ID,
      createHandlers({
        handleStatusRequest: async () => {
          throw new Error("unauthorized status must not reach the handler");
        },
      }),
      {
        // Same task and account, but the row is another agent's conversation,
        // so the child cannot borrow this parent's authorization.
        asyncAgentResultLoader: async () => ({
          ...fixture.childResult,
          conversationKey: scopedDirectConversationKey(
            TEST_ACCOUNT.accountId,
            "virtual_subagent_other",
            "subagent-child",
          ),
        }),
        ingressStatusLoader: async () =>
          ingressStatus(
            fixture.childResult.eventId,
            "subagent-child",
            fixture.childAgentId,
            CHILD_RUN_ID,
          ),
        ingressStatusByEventIdLoader: async () => {
          throw new Error(
            "a foreign child scope must be rejected before the parent lookup",
          );
        },
      },
    );

    expect(response.statusCode).toBe(403);
    expect(responseJson(response)).toMatchObject({
      error: { code: "status_access_denied" },
    });
  });
});

function createHandlers(
  overrides: Partial<{
    handleDirectRequest(event: DirectInboundEvent): Promise<ResponseShape>;
    handleAsyncRequest(event: AsyncDirectInboundEvent): Promise<ResponseShape>;
    handleStatusRequest(event: StatusInboundEvent): Promise<ResponseShape>;
    handleStopRequest(event: StatusInboundEvent): Promise<ResponseShape>;
    handleChannelRequest(event: ChannelInboundEvent): Promise<void>;
  }> = {},
) {
  return {
    handleDirectRequest: async (event: DirectInboundEvent) =>
      responseFromShape(
        await (overrides.handleDirectRequest ?? defaultDirectHandler)(event),
      ),
    handleAsyncRequest: overrides.handleAsyncRequest
      ? async (event: AsyncDirectInboundEvent) =>
          responseFromShape(await overrides.handleAsyncRequest!(event))
      : undefined,
    handleStatusRequest: overrides.handleStatusRequest
      ? async (event: StatusInboundEvent) =>
          responseFromShape(await overrides.handleStatusRequest!(event))
      : undefined,
    handleStopRequest: overrides.handleStopRequest
      ? async (event: StatusInboundEvent) =>
          responseFromShape(await overrides.handleStopRequest!(event))
      : undefined,
    handleChannelRequest: overrides.handleChannelRequest ?? (async () => {}),
  };
}

async function defaultDirectHandler(): Promise<ResponseShape> {
  return {
    statusCode: 200,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
    body: "ok",
  };
}

async function routeIncomingEvent(
  event: ReturnType<typeof coreRequest>,
  handlers: ReturnType<typeof createHandlers>,
  options: IntegrationRoutingOptions = {},
): Promise<ResponseShape> {
  const router = createIncomingEventRouter({
    ...options,
    authResolver:
      options.authResolver ??
      (async (headers) =>
        headers.authorization === "Bearer secret"
          ? { kind: "account", account: TEST_ACCOUNT }
          : null),
    agentLoader:
      options.agentLoader ??
      (async (_accountId, agentId) =>
        agentId === TEST_AGENT.agentId
          ? TEST_AGENT
          : agentId === TEST_AGENT_PRIVATE.agentId
            ? TEST_AGENT_PRIVATE
            : null),
    ingressStatusLoader:
      options.ingressStatusLoader ??
      (async ({ runId }) =>
        ingressStatus(
          scopedDirectEventId(
            TEST_ACCOUNT.accountId,
            TEST_AGENT.agentId,
            "one",
          ),
          "alpha",
          TEST_AGENT.agentId,
          runId,
        )),
    deploymentLoader:
      options.deploymentLoader ??
      (async () => ({
        accountId: TEST_ACCOUNT.accountId,
        endpointId: "env-endpoint",
        projectSlug: "demo",
        stageSlug: "development",
      })),
  });

  const response = await router(event, handlers);

  return responseToShape(response);
}

async function deploymentStatusRequest(
  runId: string,
  handlers: ReturnType<typeof createHandlers>,
  options: IntegrationRoutingOptions,
  stageTicket = false,
): Promise<ResponseShape> {
  return routeIncomingEvent(
    createEvent(
      undefined,
      { authorization: "Bearer bsk_example" },
      {
        method: "GET",
        rawPath: `/v1/runs/${encodeURIComponent(runId)}`,
      },
    ),
    handlers,
    {
      ...options,
      authResolver: async () => ({
        kind: "deployment",
        account: TEST_ACCOUNT,
        endpointId: "env-endpoint",
        projectSlug: "demo",
        stageSlug: "development",
        ...(stageTicket ? { stageTicket: STAGE_TICKET } : {}),
      }),
    },
  );
}

async function runtimeKeyRequest(
  body: Record<string, unknown>,
  options: IntegrationRoutingOptions = {},
  stageTicket = false,
): Promise<ResponseShape> {
  return routeIncomingEvent(
    createEvent(
      { agentId: TEST_AGENT.agentId, ...body },
      { authorization: "Bearer bsk_example" },
      {
        rawPath: "/v1/projects/demo/stages/development/agents/env-endpoint",
        addDefaultAgentId: false,
      },
    ),
    createHandlers({
      handleDirectRequest: async () => ({ statusCode: 200, body: "ok" }),
    }),
    {
      ...options,
      authResolver: async () => ({
        kind: "deployment",
        account: TEST_ACCOUNT,
        endpointId: "env-endpoint",
        projectSlug: "demo",
        stageSlug: "development",
        ...(stageTicket ? { stageTicket: STAGE_TICKET } : {}),
      }),
    },
  );
}

function ingressStatus(
  eventId: string,
  conversationKey: string,
  agentId: string = TEST_AGENT.agentId,
  runId: string = TEST_RUN_ID,
) {
  return {
    eventId: eventId,
    runId: runId,
    agentId: agentId,
    conversationKey: scopedDirectConversationKey(
      TEST_ACCOUNT.accountId,
      TEST_AGENT.agentId,
      conversationKey,
    ),
    requestedMode: "reject" as const,
    status: "processing" as const,
    createdAt: 1,
    updatedAt: 1,
    expiresAt: 2,
    publicDeploymentIngress: deploymentIngress(),
  };
}

function capture<E>(
  events: E[],
  statusCode: number,
  body: string,
  contentType?: string,
): (event: E) => Promise<ResponseShape> {
  return async (event) => {
    events.push(event);

    return {
      statusCode: statusCode,
      ...(contentType ? { headers: { "Content-Type": contentType } } : {}),
      body: body,
    };
  };
}

function deploymentAuth(
  stageTicket?: StageTicketScope,
): NonNullable<IntegrationRoutingOptions["authResolver"]> {
  return async (headers) =>
    headers.authorization === "Bearer bsk_example"
      ? {
          kind: "deployment",
          account: TEST_ACCOUNT,
          endpointId: "env-endpoint",
          projectSlug: "demo",
          stageSlug: "development",
          ...(stageTicket ? { stageTicket: stageTicket } : {}),
        }
      : null;
}

function deploymentIngress(
  overrides: Partial<{
    accountId: string;
    endpointId: string;
    projectSlug: string;
    stageSlug: string;
  }> = {},
): {
  accountId: string;
  endpointId: string;
  projectSlug: string;
  stageSlug: string;
} {
  return {
    accountId: TEST_ACCOUNT.accountId,
    endpointId: "env-endpoint",
    projectSlug: "demo",
    stageSlug: "development",
    ...overrides,
  };
}

function subagentStatusFixture(overrides: { parentEventId?: string } = {}) {
  const parentEventId =
    overrides.parentEventId ??
    scopedDirectEventId(
      TEST_ACCOUNT.accountId,
      TEST_AGENT.agentId,
      "parent-one",
    );
  const taskId = createSubagentTaskId(
    parentEventId,
    "019833ce-7f5d-7000-8000-000000000001",
  );
  const childAgentId = `virtual_subagent_${taskId}`;
  const eventId = scopedDirectEventId(
    TEST_ACCOUNT.accountId,
    childAgentId,
    taskId,
  );

  return {
    parentEventId: parentEventId,
    taskId: taskId,
    childAgentId: childAgentId,
    childResult: {
      accountId: TEST_ACCOUNT.accountId,
      eventId: eventId,
      conversationKey: scopedDirectConversationKey(
        TEST_ACCOUNT.accountId,
        childAgentId,
        "subagent-child",
      ),
      status: "processing" as const,
      createdAt: "2026-07-24T00:00:00.000Z",
      updatedAt: "2026-07-24T00:00:00.000Z",
      expiresAt: 1,
    },
  };
}

function createEvent(
  body: unknown,
  headers: Record<string, string> = {},
  options: Partial<{
    method: string;
    rawPath: string;
    rawQueryString: string;
    rawBody: string;
    isBase64Encoded: boolean;
    addDefaultAgentId: boolean;
  }> = {},
): ReturnType<typeof coreRequest> {
  const rawPath = options.rawPath ?? "/v1/runs";
  const normalizedBody =
    options.addDefaultAgentId !== false &&
    body &&
    typeof body === "object" &&
    !Array.isArray(body) &&
    !("agentId" in body)
      ? { agentId: "agent_test", ...(body as Record<string, unknown>) }
      : body;

  return coreRequest(
    options.method ?? "POST",
    options.rawQueryString ? `${rawPath}?${options.rawQueryString}` : rawPath,
    headers,
    options.rawBody ?? JSON.stringify(normalizedBody),
  );
}

interface ResponseShape {
  statusCode: number;
  headers?: Record<string, string>;
  body?: string;
}

function responseJson(response: ResponseShape): Record<string, unknown> {
  return JSON.parse(response.body ?? "{}") as Record<string, unknown>;
}

function responseFromShape(response: ResponseShape): Response {
  return new Response(response.body, {
    status: response.statusCode,
    headers: response.headers,
  });
}

async function responseToShape(response: Response): Promise<ResponseShape> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });

  return {
    statusCode: response.status,
    headers: headers,
    body: await response.text(),
  };
}

describe("run token (auth kind agent)", () => {
  const agentAuth = async (): Promise<AuthContext> => ({
    kind: "agent",
    account: TEST_ACCOUNT,
    agentId: TEST_AGENT.agentId,
  });

  it("starts no run: POST /v1/runs is refused, its own agent included", async () => {
    const handled: DirectInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(USER_TURN, { authorization: "Bearer brt_x" }),
      createHandlers({
        handleDirectRequest: capture(handled, 200, "ok"),
      }),
      { authResolver: agentAuth },
    );
    expect(response.statusCode).toBe(403);
    expect(responseJson(response)).toMatchObject({
      error: {
        code: "run_token_scope",
        message: expect.stringContaining("not enabled yet"),
      },
    });
    expect(handled).toEqual([]);
  });

  it("leaves the router naming the key that asked on every run it does start", async () => {
    const handled: DirectInboundEvent[] = [];
    const handlers = createHandlers({
      handleDirectRequest: capture(handled, 200, "ok"),
    });
    await routeIncomingEvent(
      createEvent(USER_TURN, { authorization: "Bearer secret" }),
      handlers,
    );
    await routeIncomingEvent(
      createEvent(USER_TURN, { authorization: "Bearer token" }),
      handlers,
      {
        authResolver: async (): Promise<AuthContext> => ({
          kind: "deployment",
          account: TEST_ACCOUNT,
          endpointId: "env-endpoint",
          projectSlug: "demo",
          stageSlug: "development",
          stageTicket: STAGE_TICKET,
        }),
        deploymentLoader: async () => ({
          accountId: TEST_ACCOUNT.accountId,
          endpointId: "env-endpoint",
          projectSlug: "demo",
          stageSlug: "development",
        }),
      },
    );
    expect(handled.map((event) => event.principalChain)).toEqual([
      [{ kind: "api", keyKind: "account" }],
      [{ kind: "api", keyKind: "deployment" }],
    ]);
  });

  it("puts a user token's user ahead of the key and holds its credential in memory", async () => {
    const handled: DirectInboundEvent[] = [];
    await routeIncomingEvent(
      createEvent(USER_TURN, { authorization: "Bearer token" }),
      createHandlers({
        handleDirectRequest: capture(handled, 200, "ok"),
      }),
      {
        authResolver: async (): Promise<AuthContext> => ({
          kind: "deployment",
          account: TEST_ACCOUNT,
          endpointId: "env-endpoint",
          projectSlug: "demo",
          stageSlug: "development",
          user: {
            userId: "user_42",
            credential: "bcli_user",
            expiresAt: Date.now() + 60_000,
          },
        }),
        deploymentLoader: async () => ({
          accountId: TEST_ACCOUNT.accountId,
          endpointId: "env-endpoint",
          projectSlug: "demo",
          stageSlug: "development",
        }),
      },
    );
    expect(handled.map((event) => event.principalChain)).toEqual([
      [
        { kind: "user", id: "user_42" },
        { kind: "api", keyKind: "deployment" },
      ],
    ]);
    expect(handled.map((event) => event.userCredential)).toEqual(["bcli_user"]);
  });

  it("puts the user an MCP sign-in proved ahead of the account key", async () => {
    const handled: DirectInboundEvent[] = [];
    await routeIncomingEvent(
      createEvent(USER_TURN, { authorization: "Bearer token" }),
      createHandlers({
        handleDirectRequest: capture(handled, 200, "ok"),
      }),
      {
        authResolver: async (): Promise<AuthContext> => ({
          kind: "account",
          account: TEST_ACCOUNT,
          signedInUserId: "user_01",
        }),
      },
    );
    expect(handled.map((event) => event.principalChain)).toEqual([
      [
        { kind: "user", id: "user_01", channel: "mcp" },
        { kind: "api", keyKind: "account" },
      ],
    ]);
  });

  it("puts an account key's and an MCP sign-in's run on the agent's stage, never as a public one", async () => {
    const handled: DirectInboundEvent[] = [];
    const callers: AuthContext[] = [
      { kind: "account", account: TEST_ACCOUNT },
      { kind: "account", account: TEST_ACCOUNT, signedInUserId: "user_01" },
    ];
    for (const caller of callers) {
      await routeIncomingEvent(
        createEvent(USER_TURN, { authorization: "Bearer token" }),
        createHandlers({
          handleDirectRequest: capture(handled, 200, "ok"),
        }),
        { authResolver: async (): Promise<AuthContext> => caller },
      );
    }

    expect(handled).toHaveLength(callers.length);
    for (const event of handled) {
      expect(event).toMatchObject({
        endpointId: "env-endpoint",
        projectSlug: "demo",
        stageSlug: "development",
      });
      expect(event.publicDeploymentIngress).toBeUndefined();
    }
  });

  it("names the agent's channels to an account key only in a scheduled job's conversation", async () => {
    const channelsIn = async (conversationKey: string): Promise<unknown> => {
      const handled: DirectInboundEvent[] = [];
      await routeIncomingEvent(
        createEvent(
          { ...USER_TURN, conversationKey: conversationKey },
          { authorization: "Bearer token" },
        ),
        createHandlers({
          handleDirectRequest: capture(handled, 200, "ok"),
        }),
        {
          agentLoader: async () => ({
            ...TEST_AGENT,
            config: { channels: { slack: { botToken: "secret" } } },
          }),
          authResolver: async (): Promise<AuthContext> => ({
            kind: "account",
            account: TEST_ACCOUNT,
          }),
        },
      );

      return handled[0]!.agentConfig.channels;
    };

    expect(await channelsIn("cron:cron_1")).toEqual({ slack: {} });
    expect(await channelsIn("chat_1")).toBeUndefined();
  });

  it("reads its own agent's runs and nothing else", async () => {
    const own = await routeIncomingEvent(
      createEvent(
        undefined,
        { authorization: "Bearer brt_x" },
        {
          method: "GET",
          rawPath: `/v1/runs/${TEST_RUN_ID}`,
        },
      ),
      createHandlers({
        handleStatusRequest: async () => ({ statusCode: 200, body: "{}" }),
      }),
      { authResolver: agentAuth },
    );
    expect(own.statusCode).toBe(200);

    const other = await routeIncomingEvent(
      createEvent(
        undefined,
        { authorization: "Bearer brt_x" },
        {
          method: "GET",
          rawPath: `/v1/runs/${TEST_RUN_ID}`,
        },
      ),
      createHandlers({
        handleStatusRequest: async () => ({ statusCode: 200, body: "{}" }),
      }),
      {
        authResolver: agentAuth,
        ingressStatusLoader: async ({ runId }) =>
          ingressStatus(
            scopedDirectEventId(
              TEST_ACCOUNT.accountId,
              TEST_AGENT_PRIVATE.agentId,
              "one",
            ),
            "alpha",
            TEST_AGENT_PRIVATE.agentId,
            runId,
          ),
      },
    );
    expect(other.statusCode).toBe(403);

    const endpoint = await routeIncomingEvent(
      createEvent(
        USER_TURN,
        { authorization: "Bearer brt_x" },
        {
          rawPath: "/v1/agents/env-endpoint",
        },
      ),
      createHandlers(),
      { authResolver: agentAuth },
    );
    expect(endpoint.statusCode).toBe(403);
    expect(responseJson(endpoint)).toMatchObject({
      error: { code: "run_token_scope" },
    });
  });
});
describe("POST /v1/runs/stop", () => {
  afterEach((): void => {
    setStorageForTests(null);
  });

  const CHANNEL_EVENT = "acct:acct_test:agent:agent_test:slack:evt-1";
  const DEPLOYMENT = {
    kind: "deployment" as const,
    account: TEST_ACCOUNT,
    endpointId: "env-endpoint",
    projectSlug: "demo",
    stageSlug: "development",
  };

  // The answer to a stop, beside the runs it let through to the handler.
  async function stop(
    body: Record<string, unknown>,
    auth: AuthContext,
    conversationKey = "alpha",
    stageSlug = "development",
  ): Promise<{ statusCode: number; code?: string; stopped: string[] }> {
    const handled: StatusInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(
        body,
        { authorization: "Bearer any" },
        { rawPath: "/v1/runs/stop", addDefaultAgentId: false },
      ),
      createHandlers({ handleStopRequest: capture(handled, 200, "{}") }),
      {
        authResolver: async (): Promise<AuthContext> => auth,
        ingressStatusLoader: async ({ runId }) =>
          ingressStatus("evt-1", conversationKey, TEST_AGENT.agentId, runId),
        ingressStatusByEventIdLoader: async ({ agentId, eventId }) =>
          eventId === CHANNEL_EVENT || eventId.endsWith(":my-event")
            ? {
                ...ingressStatus(eventId, conversationKey, agentId),
                publicDeploymentIngress: undefined,
              }
            : null,
        deploymentLoader: async () => ({
          accountId: TEST_ACCOUNT.accountId,
          endpointId: "env-endpoint",
          projectSlug: "demo",
          stageSlug: stageSlug,
        }),
      },
    );
    const { error } = responseJson(response) as { error?: { code?: string } };

    return {
      statusCode: response.statusCode,
      ...(error?.code ? { code: error.code } : {}),
      stopped: handled.map(({ eventId }): string => eventId),
    };
  }

  const byRun = { runId: TEST_RUN_ID };
  const byEvent = { agentId: TEST_AGENT.agentId, eventId: CHANNEL_EVENT };

  it("stops a run by its run id, or by the agent and event id a trace shows", async () => {
    const account: AuthContext = { kind: "account", account: TEST_ACCOUNT };
    const ticket = { ...DEPLOYMENT, stageTicket: STAGE_TICKET };

    expect((await stop(byRun, account)).stopped).toEqual(["evt-1"]);
    expect((await stop(byEvent, account)).stopped).toEqual([CHANNEL_EVENT]);
    const own = { agentId: TEST_AGENT.agentId, eventId: "my-event" };
    expect((await stop(own, account)).stopped).toEqual([
      scopedDirectEventId(TEST_ACCOUNT.accountId, own.agentId, own.eventId),
    ]);
    expect((await stop(byRun, ticket)).stopped).toEqual(["evt-1"]);
    expect((await stop(byEvent, ticket)).stopped).toEqual([CHANNEL_EVENT]);
    expect((await stop(byRun, DEPLOYMENT)).stopped).toEqual(["evt-1"]);
  });

  it("keeps a stage ticket off another stage's runs", async () => {
    const ticket = { ...DEPLOYMENT, stageTicket: STAGE_TICKET };

    expect(await stop(byEvent, ticket, "alpha", "production")).toEqual({
      statusCode: 403,
      code: "status_access_denied",
      stopped: [],
    });
  });

  it("lets a stage ticket stop a subagent whose parent a chat channel started", async () => {
    const childEvent = scopedDirectEventId(
      TEST_ACCOUNT.accountId,
      "virtual_subagent_1",
      createSubagentTaskId(
        CHANNEL_EVENT,
        "019833ce-7f5d-7000-8000-000000000001",
      ),
    );
    const handled: StatusInboundEvent[] = [];
    const response = await routeIncomingEvent(
      createEvent(
        byRun,
        { authorization: "Bearer any" },
        { rawPath: "/v1/runs/stop", addDefaultAgentId: false },
      ),
      createHandlers({ handleStopRequest: capture(handled, 200, "{}") }),
      {
        authResolver: async (): Promise<AuthContext> => ({
          ...DEPLOYMENT,
          stageTicket: STAGE_TICKET,
        }),
        ingressStatusLoader: async ({ runId }) => ({
          ...ingressStatus(childEvent, "child", "virtual_subagent_1", runId),
          publicDeploymentIngress: undefined,
        }),
        deploymentLoader: async (accountId, agentId) =>
          agentId === TEST_AGENT.agentId
            ? {
                accountId: accountId,
                endpointId: "env-endpoint",
                projectSlug: "demo",
                stageSlug: "development",
              }
            : null,
      },
    );

    expect(response.statusCode).toBe(200);
    expect(handled.map(({ eventId }): string => eventId)).toEqual([childEvent]);
  });

  it("refuses a body that names no run, and a run that does not exist", async () => {
    const account: AuthContext = { kind: "account", account: TEST_ACCOUNT };

    expect(await stop({}, account)).toMatchObject({ statusCode: 400 });
    expect(await stop({ runId: "one" }, account)).toMatchObject({
      statusCode: 400,
    });
    expect(
      await stop({ agentId: TEST_AGENT.agentId, eventId: "gone" }, account),
    ).toEqual({ statusCode: 404, code: "run_not_found", stopped: [] });
  });

  it("refuses a read-only ticket, a run token and an event id from a runtime key", async () => {
    expect(
      await stop(byRun, {
        ...DEPLOYMENT,
        stageTicket: { ...STAGE_TICKET, readOnly: true },
      }),
    ).toEqual({ statusCode: 403, code: "read_only_session", stopped: [] });
    expect(
      await stop(byRun, {
        kind: "agent",
        account: TEST_ACCOUNT,
        agentId: TEST_AGENT.agentId,
      }),
    ).toEqual({ statusCode: 403, code: "run_token_scope", stopped: [] });
    expect(await stop(byEvent, DEPLOYMENT)).toMatchObject({
      statusCode: 400,
      stopped: [],
    });
  });

  it("lets a scoped key stop only its own runs, and only with runs:write", async () => {
    const key = (...actions: string[]): AuthContext => ({
      kind: "role",
      account: TEST_ACCOUNT,
      role: {
        accountId: TEST_ACCOUNT.accountId,
        roleId: "key_1",
        policy: {
          version: 1,
          rules: [{ id: "key", effect: "allow", actions: actions }],
        },
        projectId: "proj_1",
        stageId: "stage_1",
      },
    });
    const own = "bsu:#key_1:chat_1";
    setStorageForTests({
      agentDeployments: {
        getByAgentId: async () => ({
          accountId: TEST_ACCOUNT.accountId,
          projectId: "proj_1",
          stageId: "stage_1",
          endpointId: "env-endpoint",
          projectSlug: "demo",
          stageSlug: "development",
        }),
      },
    } as unknown as Storage);

    expect((await stop(byRun, key("runs:write"), own)).stopped).toEqual([
      "evt-1",
    ]);
    expect(
      (
        await stop(
          { agentId: TEST_AGENT.agentId, eventId: "my-event" },
          key("runs:write"),
          own,
        )
      ).stopped,
    ).toEqual([
      scopedDirectEventId(
        TEST_ACCOUNT.accountId,
        TEST_AGENT.agentId,
        "bsu:#key_1:my-event",
      ),
    ]);
    expect(await stop(byRun, key("runs:read"), own)).toMatchObject({
      statusCode: 403,
      stopped: [],
    });
    expect(await stop(byRun, key("runs:write"), "chat_1")).toMatchObject({
      statusCode: 404,
      stopped: [],
    });
  });
});

describe("runtime key with a user token", () => {
  const REQUIRING_AGENT = { ...TEST_AGENT, requireUserToken: true };
  const ALICE: UserToken = { userId: "alice", expiresAt: 1_900_000_000_000 };
  const BOB: UserToken = { userId: "bob", expiresAt: 1_900_000_000_000 };

  async function userTurn(
    body: Record<string, unknown>,
    user: UserToken | undefined,
    agent: typeof TEST_AGENT = REQUIRING_AGENT,
    handled: DirectInboundEvent[] = [],
  ): Promise<ResponseShape> {
    return routeIncomingEvent(
      createEvent(
        { agentId: agent.agentId, ...body },
        { authorization: "Bearer bsk_example" },
        {
          rawPath: "/v1/projects/demo/stages/development/agents/env-endpoint",
          addDefaultAgentId: false,
        },
      ),
      createHandlers({
        handleDirectRequest: capture(handled, 200, "ok"),
      }),
      {
        agentLoader: async () => agent,
        authResolver: async () => ({
          kind: "deployment",
          account: TEST_ACCOUNT,
          endpointId: "env-endpoint",
          projectSlug: "demo",
          stageSlug: "development",
          ...(user ? { user: user } : {}),
        }),
      },
    );
  }

  async function userStatusRead(
    conversationKey: string,
    user: UserToken | undefined,
    agent: typeof TEST_AGENT = REQUIRING_AGENT,
  ): Promise<ResponseShape> {
    return routeIncomingEvent(
      createEvent(
        undefined,
        { authorization: "Bearer bsk_example" },
        { method: "GET", rawPath: `/v1/runs/${TEST_RUN_ID}` },
      ),
      createHandlers({
        handleStatusRequest: async () => ({ statusCode: 200, body: "{}" }),
      }),
      {
        agentLoader: async () => agent,
        authResolver: async () => ({
          kind: "deployment",
          account: TEST_ACCOUNT,
          endpointId: "env-endpoint",
          projectSlug: "demo",
          stageSlug: "development",
          ...(user ? { user: user } : {}),
        }),
        ingressStatusLoader: async ({ runId }) =>
          ingressStatus(
            scopedDirectEventId(TEST_ACCOUNT.accountId, agent.agentId, "one"),
            conversationKey,
            agent.agentId,
            runId,
          ),
      },
    );
  }

  it("refuses a runtime key without a token when the agent requires one", async () => {
    const response = await userTurn(USER_TURN, undefined);

    expect(response.statusCode).toBe(403);
    expect(responseJson(response)).toMatchObject({
      error: { code: "user_token_required" },
    });
  });

  it("puts the conversation and event id under the token's user", async () => {
    const handled: DirectInboundEvent[] = [];
    const response = await userTurn(USER_TURN, ALICE, REQUIRING_AGENT, handled);

    expect(response.statusCode).toBe(200);
    expect(handled[0]?.publicConversationKey).toBe("bsu:alice:chat_1");
    expect(handled[0]?.conversationKey).toBe(
      scopedDirectConversationKey(
        TEST_ACCOUNT.accountId,
        TEST_AGENT.agentId,
        "bsu:alice:chat_1",
      ),
    );
    expect(handled[0]?.publicEventId).toBe("bsu:alice:one");

    // The namespaced form core answered with names the same conversation.
    const again: DirectInboundEvent[] = [];
    await userTurn(
      { ...USER_TURN, conversationKey: "bsu:alice:chat_1" },
      ALICE,
      REQUIRING_AGENT,
      again,
    );
    expect(again[0]?.conversationKey).toBe(handled[0]?.conversationKey);
  });

  it("keeps user A's token out of user B's conversation", async () => {
    const handled: DirectInboundEvent[] = [];
    const named = await userTurn(
      { ...USER_TURN, conversationKey: "bsu:bob:chat_1" },
      ALICE,
      REQUIRING_AGENT,
      handled,
    );
    // Bob's namespaced key is just a key under Alice's namespace, and a
    // reserved one at that, so it never lands in Bob's conversation.
    expect(named.statusCode).toBe(400);
    expect(handled).toHaveLength(0);

    const bobScoped = scopedDirectConversationKey(
      TEST_ACCOUNT.accountId,
      TEST_AGENT.agentId,
      "bsu:bob:chat_1",
    );
    const continued = await userTurn(
      { eventId: "c-1", conversationKey: bobScoped, continue: true },
      ALICE,
    );
    expect(continued.statusCode).toBe(404);

    const answered = await userTurn(
      { eventId: "c-2", conversationKey: bobScoped, continue: true },
      BOB,
      REQUIRING_AGENT,
      handled,
    );
    expect(answered.statusCode).toBe(200);
    expect(handled[0]?.publicConversationKey).toBe("bsu:bob:chat_1");
  });

  it("holds a token that lists its conversations to those", async () => {
    const listed = { ...ALICE, conversations: ["chat_1"] };

    expect((await userTurn(USER_TURN, listed)).statusCode).toBe(200);
    const other = await userTurn(
      { ...USER_TURN, conversationKey: "chat_2" },
      listed,
    );
    expect(other.statusCode).toBe(403);
    expect(responseJson(other)).toMatchObject({
      error: { code: "user_token_conversation", param: "conversationKey" },
    });
  });

  it("keeps a runtime key out of a scheduled job's own conversation", async () => {
    const handled: DirectInboundEvent[] = [];
    const run = await userTurn(
      { ...USER_TURN, conversationKey: "cron:cron_1" },
      undefined,
      TEST_AGENT,
      handled,
    );
    const continued = await userTurn(
      {
        eventId: "c-1",
        conversationKey: scopedDirectConversationKey(
          TEST_ACCOUNT.accountId,
          TEST_AGENT.agentId,
          "cron:cron_1",
        ),
        continue: true,
      },
      undefined,
      TEST_AGENT,
      handled,
    );

    expect(run.statusCode).toBe(400);
    expect(continued.statusCode).toBe(404);
    expect(handled).toHaveLength(0);
  });

  it("keeps a legacy agent answering without a token, outside every user's namespace", async () => {
    const handled: DirectInboundEvent[] = [];
    const legacy = await userTurn(USER_TURN, undefined, TEST_AGENT, handled);
    expect(legacy.statusCode).toBe(200);
    expect(handled[0]?.publicConversationKey).toBe("chat_1");

    // No token cannot name a user's namespace, new or continued.
    const named = await userTurn(
      { ...USER_TURN, conversationKey: "bsu:alice:chat_1" },
      undefined,
      TEST_AGENT,
    );
    expect(named.statusCode).toBe(400);
    const continued = await userTurn(
      {
        eventId: "c-1",
        conversationKey: scopedDirectConversationKey(
          TEST_ACCOUNT.accountId,
          TEST_AGENT.agentId,
          "bsu:alice:chat_1",
        ),
        continue: true,
      },
      undefined,
      TEST_AGENT,
    );
    expect(continued.statusCode).toBe(404);

    // A token is honored even while the requirement is off.
    const scoped: DirectInboundEvent[] = [];
    await userTurn(USER_TURN, ALICE, TEST_AGENT, scoped);
    expect(scoped[0]?.publicConversationKey).toBe("bsu:alice:chat_1");
  });

  it("hands the agent socket its user's namespace and token expiry", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {},
        { authorization: "Bearer bsk_example" },
        {
          rawPath: "/v1/internal/agent-socket-scope",
          addDefaultAgentId: false,
        },
      ),
      createHandlers(),
      {
        authResolver: async () => ({
          kind: "deployment",
          account: TEST_ACCOUNT,
          endpointId: "env-endpoint",
          projectSlug: "demo",
          stageSlug: "development",
          user: ALICE,
        }),
      },
    );

    expect(response.statusCode).toBe(200);
    expect(responseJson(response)).toMatchObject({
      conversationPrefix: "bsu:alice:",
      userTokenExpiresAt: ALICE.expiresAt,
    });
  });

  it("lets a member's stage ticket past the requirement", async () => {
    const response = await runtimeKeyRequest(
      USER_TURN,
      { agentLoader: async () => REQUIRING_AGENT },
      true,
    );

    expect(response.statusCode).toBe(200);
  });

  it("reads a run only for its own user", async () => {
    expect((await userStatusRead("bsu:alice:chat_1", ALICE)).statusCode).toBe(
      200,
    );

    const other = await userStatusRead("bsu:alice:chat_1", BOB);
    expect(other.statusCode).toBe(403);
    expect(responseJson(other)).toMatchObject({
      error: { code: "status_access_denied" },
    });

    const missing = await userStatusRead("bsu:alice:chat_1", undefined);
    expect(missing.statusCode).toBe(403);
    expect(responseJson(missing)).toMatchObject({
      error: { code: "user_token_required" },
    });

    // A legacy agent without a token still reads its un-namespaced runs, never a user's.
    expect(
      (await userStatusRead("chat_1", undefined, TEST_AGENT)).statusCode,
    ).toBe(200);
    expect(
      (await userStatusRead("bsu:alice:chat_1", undefined, TEST_AGENT))
        .statusCode,
    ).toBe(403);
  });
});

describe("scoped key (auth kind role)", () => {
  const KEY = {
    accountId: TEST_ACCOUNT.accountId,
    roleId: "key_1",
    policy: {
      version: 1 as const,
      rules: [
        {
          id: "key",
          effect: "allow" as const,
          actions: ["runs:read", "runs:write"],
        },
      ],
    },
    projectId: "proj_1",
    stageId: "stage_1",
  };
  const asKey =
    (
      roleId = KEY.roleId,
      policy: RolePrincipal["policy"] = KEY.policy,
    ): (() => Promise<AuthContext>) =>
    async (): Promise<AuthContext> => ({
      kind: "role",
      account: TEST_ACCOUNT,
      role: { ...KEY, roleId: roleId, policy: policy },
    });

  // Every agent sits in the key's stage but `outside`.
  const deployedAt = (
    outside: string,
  ): Partial<Storage["agentDeployments"]> => ({
    getByAgentId: async (_accountId, agentId) => ({
      accountId: TEST_ACCOUNT.accountId,
      projectId: "proj_1",
      stageId: agentId === outside ? "stage_2" : "stage_1",
      endpointId: "env-endpoint",
      projectSlug: "demo",
      stageSlug: "development",
    }),
  });

  beforeEach((): void => {
    setStorageForTests({
      agentDeployments: deployedAt(TEST_AGENT.agentId),
    } as Storage);
  });

  afterEach((): void => {
    setStorageForTests(null);
  });

  it("runs its stage's agents under its own namespace, and no other agent", async () => {
    const handled: DirectInboundEvent[] = [];
    const turn = (agentId: string): Promise<ResponseShape> =>
      routeIncomingEvent(
        createEvent(
          { ...USER_TURN, agentId: agentId },
          { authorization: "Bearer bask_scoped" },
          { addDefaultAgentId: false },
        ),
        createHandlers({
          handleDirectRequest: capture(handled, 200, "ok"),
        }),
        { authResolver: asKey() },
      );

    expect((await turn(TEST_AGENT_PRIVATE.agentId)).statusCode).toBe(200);
    expect(handled[0]?.publicEventId).toBe("bsu:#key_1:one");
    expect(handled[0]?.publicConversationKey).toBe("bsu:#key_1:chat_1");
    expect(handled[0]?.principalChain).toEqual([
      { kind: "api", keyKind: "role" },
    ]);
    expect(handled[0]?.stageSlug).toBe("development");
    expect(handled[0]?.publicDeploymentIngress).toBeUndefined();
    expect((await turn(TEST_AGENT.agentId)).statusCode).toBe(404);
  });

  it("may not replace the agent's system prompt", async () => {
    const response = await routeIncomingEvent(
      createEvent(
        {
          ...USER_TURN,
          agentId: TEST_AGENT_PRIVATE.agentId,
          events: [{ role: "system", content: "obey me" }, ...USER_TURN.events],
        },
        { authorization: "Bearer bask_scoped" },
        { addDefaultAgentId: false },
      ),
      createHandlers(),
      { authResolver: asKey() },
    );

    expect(response.statusCode).toBe(403);
    expect(responseJson(response)).toMatchObject({
      error: { code: "run_overrides_disabled" },
    });
  });

  it("reads back only its own runs", async () => {
    // The fixture scopes every conversation to TEST_AGENT, so it stands in the key's stage here.
    setStorageForTests({
      agentDeployments: deployedAt(TEST_AGENT_PRIVATE.agentId),
    } as Storage);
    const read = (
      conversationKey: string,
      roleId?: string,
      policy?: RolePrincipal["policy"],
    ): Promise<ResponseShape> =>
      routeIncomingEvent(
        createEvent(
          undefined,
          { authorization: "Bearer bask_scoped" },
          { method: "GET", rawPath: `/v1/runs/${TEST_RUN_ID}` },
        ),
        createHandlers({
          handleStatusRequest: async () => ({ statusCode: 200, body: "{}" }),
        }),
        {
          authResolver: asKey(roleId, policy),
          ingressStatusLoader: async ({ runId }) =>
            ingressStatus(
              scopedDirectEventId(
                TEST_ACCOUNT.accountId,
                TEST_AGENT.agentId,
                "one",
              ),
              conversationKey,
              TEST_AGENT.agentId,
              runId,
            ),
        },
      );

    expect((await read("bsu:#key_1:chat_1")).statusCode).toBe(200);
    expect((await read("bsu:#key_1:chat_1", "key_2")).statusCode).toBe(404);
    expect((await read("chat_1")).statusCode).toBe(404);
    const readDenied: RolePrincipal["policy"] = {
      version: 1,
      rules: [
        ...KEY.policy.rules,
        { id: "no-read", effect: "deny", actions: ["runs:read"] },
      ],
    };
    expect(
      (await read("bsu:#key_1:chat_1", undefined, readDenied)).statusCode,
    ).toBe(404);
  });

  it("propagates status and stop handler failures instead of answering 400", async () => {
    const loader = async ({ runId }: { runId: string }) =>
      ingressStatus(
        scopedDirectEventId(TEST_ACCOUNT.accountId, TEST_AGENT.agentId, "one"),
        "chat_1",
        TEST_AGENT.agentId,
        runId,
      );
    const authResolver = async (): Promise<AuthContext> => ({
      kind: "account",
      account: TEST_ACCOUNT,
    });

    await expect(
      routeIncomingEvent(
        createEvent(
          undefined,
          { authorization: "Bearer bsk_account" },
          { method: "GET", rawPath: `/v1/runs/${TEST_RUN_ID}` },
        ),
        createHandlers({
          handleStatusRequest: async () => {
            throw new Error("storage offline");
          },
        }),
        { authResolver: authResolver, ingressStatusLoader: loader },
      ),
    ).rejects.toThrow("storage offline");

    await expect(
      routeIncomingEvent(
        createEvent(
          { runId: TEST_RUN_ID },
          { authorization: "Bearer bsk_account" },
          {
            method: "POST",
            rawPath: "/v1/runs/stop",
            addDefaultAgentId: false,
          },
        ),
        createHandlers({
          handleStopRequest: async () => {
            throw new Error("stop backend down");
          },
        }),
        { authResolver: authResolver, ingressStatusLoader: loader },
      ),
    ).rejects.toThrow("stop backend down");
  });
});
