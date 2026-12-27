import { expect, spyOn } from "bun:test";
import { createHmac } from "node:crypto";
import { createIncomingEventRouter } from "../../src/harness/integrations.ts";
import { runtime } from "../../src/shared/convex/runtime.ts";
import type { WorkspaceStorageConfig } from "../../src/shared/domain/workspace-config.ts";
import { setStorageForTests } from "../../src/shared/storage.ts";
import {
  isolatedWorkspaceNamespace,
  workspaceNamespace,
} from "../../src/shared/workspaces.ts";
import { coreRequest } from "./http.ts";

const ISSUE = "gh:owner/repo:issue:7";

/**
 * A GitHub issue with a folder of its own; `run` closes it, as the webhook `delivery`, and waits
 * for the cleanup. `message()` is the conversation's latest message, and `onLookup` runs while core
 * looks up the deployment. `closedAt` is when GitHub says that the issue was closed.
 */
export function closeIssue(
  storage: WorkspaceStorageConfig = { provider: "s3" },
  message: () => number = (): number => 0,
  onLookup: () => void = (): void => {},
): {
  namespace: string;
  run: (delivery?: string, closedAt?: number) => Promise<void>;
} {
  const secret = "issue-secret";
  const config = {
    channels: {
      github: {
        webhookSecret: secret,
        appId: "app-1",
        privateKey: "key",
        partition: { by: "conversation", alias: "issue" },
      },
    },
    workspaces: [{ name: "notes", workspaceId: "ws_issue", access: "write" }],
  };
  setStorageForTests({
    sandboxConfigs: { list: async () => [] },
    workspaceConfigs: {
      getById: async () => ({
        workspaceId: "ws_issue",
        config: { isolation: "conversation", storage: storage },
        fence: 0,
      }),
      mintBucketCredentials: async () => ({
        accessKeyId: "key",
        secretAccessKey: "secret",
      }),
    },
  } as never);
  spyOn(runtime, "query").mockImplementation((async (
    name: string,
  ): Promise<unknown> =>
    name === "latestConversationMessage" ? message() : []) as never);
  const claimed = new Set<string>();
  spyOn(runtime, "mutate").mockImplementation((async (
    name: string,
    args: { key: string },
  ): Promise<unknown> => {
    if (name !== "claimEvent") return false;
    const isNew = !claimed.has(args.key);
    claimed.add(args.key);

    return isNew;
  }) as never);
  const agent = { accountId: "acct_1", agentId: "agent_1", config: config };
  const pending: Promise<unknown>[] = [];
  const route = createIncomingEventRouter({
    accountLoader: async () =>
      ({ accountId: "acct_1", status: "active", config: {} }) as never,
    agentLoader: async () => ({ ...agent, status: "active" }) as never,
    agentLister: async () => [{ ...agent, status: "active" }] as never,
    deploymentLoader: async () => {
      onLookup();

      return null;
    },
    channelRecordLoader: async () => null,
    waitUntil: (promise): void => {
      pending.push(Promise.resolve(promise));
    },
  });

  return {
    namespace: isolatedWorkspaceNamespace(
      workspaceNamespace("acct_1", "ws_issue"),
      "conversation",
      {
        channelName: "github",
        channelScopeKey: ISSUE,
        conversationKey: ISSUE,
        partition: { by: "conversation", alias: "issue" },
      },
    ),
    run: async (
      delivery = crypto.randomUUID(),
      closedAt = Date.now(),
    ): Promise<void> => {
      const body = JSON.stringify({
        action: "closed",
        repository: {
          full_name: "owner/repo",
          name: "repo",
          owner: { login: "owner" },
        },
        issue: {
          number: 7,
          title: "Bug",
          body: "Details",
          closed_at: new Date(closedAt).toISOString(),
        },
        installation: { id: 99 },
      });
      const response = await route(
        coreRequest(
          "POST",
          "/v1/webhooks/acct_1/github",
          {
            "x-github-event": "issues",
            "x-github-delivery": delivery,
            "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
          },
          body,
        ),
        {
          handleDirectRequest: async () => new Response("ok"),
          handleChannelRequest: async (): Promise<void> => {},
        },
      );
      expect(response.status).toBe(200);
      await Promise.all(pending);
    },
  };
}
