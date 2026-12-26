import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "bun:test";
import type { ChannelActions, InboundMessage } from "../src/shared/channels.ts";
import { createDiscordChannel } from "../src/shared/discord-channel.ts";
import { createGitHubChannel } from "../src/shared/github-channel.ts";
import { createLinearChannel } from "../src/shared/linear-channel.ts";
import { createSlackChannel } from "../src/shared/slack-channel.ts";
import { createTeamsChannel } from "../src/shared/teams-channel.ts";
import { createTelegramChannel } from "../src/shared/telegram-channel.ts";
import { createWhatsAppChannel } from "../src/shared/whatsapp-channel.ts";
import { coreRequest, stubPublicDns } from "./helpers/http.ts";

const ORIGINAL_FETCH = globalThis.fetch;
const TENANT_API_URL = "https://api.tenant.example";
const APP_PRIVATE_KEY = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;

const TENANT_CALLS: Array<{
  name: string;
  send: (actions: () => ChannelActions) => Promise<void>;
  actions: () => ChannelActions;
}> = [
  {
    name: "discord SDK send",
    actions: (): ChannelActions => discordActions(),
    send: (actions): Promise<void> => actions().sendText("hi"),
  },
  {
    name: "discord direct send",
    actions: (): ChannelActions => discordActions(),
    send: (actions): Promise<void> => actions().sendSticker!("123"),
  },
  {
    name: "github send",
    actions: (): ChannelActions =>
      createGitHubChannel(
        "hook-secret",
        "1",
        APP_PRIVATE_KEY,
        null,
        null,
        TENANT_API_URL,
      ).actions(
        message("github", {
          owner: "acme",
          repo: "app",
          installationId: 7,
          issueNumber: 1,
          threadId: "github:acme/app:issue:1",
          target: "issue",
        }),
      ),
    send: (actions): Promise<void> => actions().sendText("hi"),
  },
  {
    name: "linear send",
    actions: (): ChannelActions =>
      createLinearChannel({
        allowedChannelIds: null,
        allowedUserIds: null,
        apiKey: "api-key",
        apiUrl: TENANT_API_URL,
        userName: "bot",
        webhookSecret: "hook-secret",
      }).actions(
        message("linear", {
          commentId: "comment-1",
          issueId: "issue-1",
          threadId: "linear:issue-1:c:comment-1",
        }),
      ),
    send: (actions): Promise<void> => actions().sendText("hi"),
  },
  {
    name: "slack response url",
    actions: (): ChannelActions =>
      createSlackChannel("bot-token", "signing-secret", null, null).actions(
        message("slack", {
          teamId: "T1",
          channelId: "C1",
          userId: "U1",
          responseUrl: `${TENANT_API_URL}/respond`,
        }),
      ),
    send: (actions): Promise<void> => actions().sendText("hi"),
  },
  {
    name: "slack send",
    actions: (): ChannelActions =>
      createSlackChannel(
        "bot-token",
        "signing-secret",
        null,
        null,
        "eyes",
        TENANT_API_URL,
        async (): Promise<null> => null,
      ).actions(
        message("slack", { teamId: "T1", channelId: "C1", userId: "U1" }),
      ),
    send: (actions): Promise<void> => actions().sendText("hi"),
  },
  {
    name: "teams send",
    actions: (): ChannelActions =>
      createTeamsChannel({
        allowedChannelIds: null,
        allowedUserIds: null,
        apiUrl: TENANT_API_URL,
        appId: "app-1",
        appPassword: "app-password",
        appTenantId: "tenant-1",
      }).actions(
        message("teams", {
          conversationId: "19:abc@thread.tacv2",
          messageId: "1",
          threadId: `teams:${Buffer.from("19:abc@thread.tacv2").toString("base64url")}:${Buffer.from(TENANT_API_URL).toString("base64url")}`,
        }),
      ),
    send: (actions): Promise<void> => actions().sendText("hi"),
  },
  {
    name: "telegram send",
    actions: (): ChannelActions =>
      createTelegramChannel(
        "bot-token",
        "hook-secret",
        null,
        null,
        "👀",
        TENANT_API_URL,
      ).actions(
        message("telegram", { chatId: 123, messageId: "5", threadId: "123" }),
      ),
    send: (actions): Promise<void> => actions().sendText("hi"),
  },
  {
    name: "whatsapp send",
    actions: (): ChannelActions =>
      createWhatsAppChannel({
        accessToken: "access-token",
        allowedChannelIds: null,
        allowedUserIds: null,
        apiUrl: TENANT_API_URL,
        appSecret: "app-secret",
        phoneNumberId: "phone-1",
        verifyToken: "verify-token",
      }).actions(
        message("whatsapp", {
          messageId: "wamid.1",
          phoneNumberId: "phone-1",
          threadId: "whatsapp:phone-1:15550000000",
          userWaId: "15550000000",
        }),
      ),
    send: (actions): Promise<void> => actions().sendTyping(),
  },
];

afterEach((): void => {
  globalThis.fetch = ORIGINAL_FETCH;
});

describe("tenant channel apiUrl", () => {
  it.each(TENANT_CALLS)(
    "$name refuses a host that resolves to a private address",
    async (call): Promise<void> => {
      const restoreDns = stubPublicDns("10.0.0.5");
      let requests = 0;
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request): Promise<Response> => {
          const signIn = microsoftSignIn(input);
          if (signIn) return signIn;
          requests += 1;

          return Response.json({});
        },
        { preconnect: ORIGINAL_FETCH.preconnect },
      );
      try {
        expect((await refusal(call)).message).toMatch(/private address/);
      } finally {
        restoreDns();
      }

      expect(requests).toBe(0);
    },
  );

  it.each(TENANT_CALLS)(
    "$name refuses a redirect to a private address",
    async (call): Promise<void> => {
      // Passes the address check, then redirects to loopback: a followed one shows a second path.
      const paths: string[] = [];
      const server = Bun.serve({
        port: 0,
        fetch: (request): Response => {
          const url = new URL(request.url);
          paths.push(url.pathname);

          return new Response(null, {
            status: 302,
            headers: { location: `http://127.0.0.1:${url.port}/internal` },
          });
        },
      });
      const restoreDns = stubPublicDns();
      globalThis.fetch = Object.assign(
        (
          input: string | URL | Request,
          init?: RequestInit,
        ): Promise<Response> => {
          const signIn = microsoftSignIn(input);
          if (signIn) return Promise.resolve(signIn);
          const url = new URL(input instanceof Request ? input.url : input);
          expect(url.hostname).toBe("93.184.216.34");
          url.protocol = "http:";
          url.host = `127.0.0.1:${server.port}`;

          return ORIGINAL_FETCH(url, init);
        },
        { preconnect: ORIGINAL_FETCH.preconnect },
      );
      try {
        expect(await refusal(call)).toBeInstanceOf(Error);
      } finally {
        restoreDns();
        void server.stop(true);
      }

      expect(paths).toHaveLength(1);
      expect(paths).not.toContain("/internal");
    },
  );

  it("sends Slack and Teams SDK calls whole to the checked address", async (): Promise<void> => {
    const restoreDns = stubPublicDns();
    const calls: Array<{ url: string; host: string | null; body: string }> = [];
    globalThis.fetch = Object.assign(
      async (
        input: string | URL | Request,
        init?: RequestInit,
      ): Promise<Response> => {
        const signIn = microsoftSignIn(input);
        if (signIn) return signIn;
        calls.push({
          url: input instanceof Request ? input.url : String(new URL(input)),
          host: new Headers(init?.headers).get("host"),
          body: await new Response(init?.body).text(),
        });

        return Response.json({ ok: true, id: "sent-1", user: { name: "Ada" } });
      },
      { preconnect: ORIGINAL_FETCH.preconnect },
    );
    const teams = TENANT_CALLS.find((call) => call.name === "teams send")!;
    try {
      const parsed = await createSlackChannel(
        "bot-token",
        "signing-secret",
        null,
        null,
        "eyes",
        `${TENANT_API_URL}/api/`,
      ).parse({
        rawPath: "/",
        rawQueryString: "",
        ...coreRequest(
          "POST",
          "/",
          { "content-type": "application/json" },
          {
            type: "event_callback",
            event_id: "evt-1",
            team_id: "T1",
            event: {
              type: "app_mention",
              text: "<@BOT> hello",
              channel: "C1",
              channel_type: "channel",
              user: "U1",
              ts: "1713916800.000001",
            },
          },
        ),
      });
      expect(parsed.kind).toBe("message");
      await teams.send(teams.actions);
    } finally {
      restoreDns();
    }

    const slackCall = calls.find((call) => call.url.includes("users.info"))!;
    expect(slackCall.url).toBe("https://93.184.216.34/api/users.info");
    expect(slackCall.host).toBe("api.tenant.example");
    expect(slackCall.body).toContain("user=U1");
    const teamsCall = calls.at(-1)!;
    expect(teamsCall.url).toStartWith("https://93.184.216.34/v3/");
    expect(teamsCall.host).toBe("api.tenant.example");
    expect(teamsCall.body).toContain("hi");
  });
});

function discordActions(): ChannelActions {
  return createDiscordChannel(
    "bot-token",
    "a".repeat(64),
    null,
    null,
    TENANT_API_URL,
  ).actions(message("discord", { applicationId: "app-1", channelId: "C1" }));
}

function message(
  channelName: string,
  source: Record<string, unknown>,
): InboundMessage {
  return {
    eventId: `${channelName}:1`,
    conversationKey: `${channelName}:1`,
    channelName: channelName,
    content: "hi",
    source: source,
  };
}

// The Teams SDK signs in at Microsoft's fixed host before it calls the tenant's.
function microsoftSignIn(input: string | URL | Request): Response | undefined {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname !== "login.microsoftonline.com") return undefined;
  const base = `${url.origin}/tenant-1`;
  const claims = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + 3_600 }),
  ).toString("base64url");

  return Response.json(
    url.pathname.endsWith("/token")
      ? {
          token_type: "Bearer",
          expires_in: 3_600,
          access_token: `e30.${claims}.sig`,
        }
      : {
          authorization_endpoint: `${base}/oauth2/v2.0/authorize`,
          token_endpoint: `${base}/oauth2/v2.0/token`,
          issuer: `${base}/v2.0`,
          jwks_uri: `${base}/discovery/v2.0/keys`,
        },
  );
}

async function refusal(call: (typeof TENANT_CALLS)[number]): Promise<Error> {
  const outcome = await call.send(call.actions).then(
    (): Error => new Error("send went through"),
    (err: unknown): Error =>
      err instanceof Error ? err : new Error("non-Error rejection"),
  );
  expect(outcome.message).not.toBe("send went through");

  return outcome;
}
