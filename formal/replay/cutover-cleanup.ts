import { mock, spyOn } from "bun:test";
import { createHmac } from "node:crypto";
import type * as Accounts from "../../apps/core/src/accounts/cleanup.ts";
import type * as Integrations from "../../apps/core/src/harness/integrations.ts";
import { runtime } from "../../apps/core/src/shared/convex/runtime.ts";
import { setStorageForTests } from "../../apps/core/src/shared/storage.ts";
import {
  isolatedWorkspaceNamespace,
  workspaceNamespace,
} from "../../apps/core/src/shared/workspaces.ts";
import { coreRequest } from "../../apps/core/tests/helpers/http.ts";

/** What core logs when a conversation's folder stays, as nobody else hears of it. */
export const LEFT = {
  "Channel cleanup could not delete a conversation's folder": "cleanupFailed",
  "Channel cleanup left a conversation's folder": "cleanupLeft",
};

const SECRET = "issue-secret";
const ALIAS = "visitors";

/** Core's two cleanups that delete workspace files for good, as their callers start them. */
export class Cleanups {
  readonly #account: string;
  readonly #workspace: string;
  /** How many messages the conversation got since it ended. */
  messages = 0;

  constructor(account: string, workspace: string) {
    this.#account = account;
    this.#workspace = workspace;
    const none = async (): Promise<number> => 0;
    const row = {
      workspaceId: workspace,
      config: { isolation: "conversation", storage: { provider: "s3" } },
      fence: 0,
    };
    setStorageForTests({
      sandboxConfigs: {
        list: async () => [],
        removeAllForAccount: none,
      },
      workspaceConfigs: {
        getById: async () => row,
        list: async (_account: string, trashed?: boolean) =>
          trashed ? [] : [row],
        removeAllForAccount: none,
      },
    } as never);
    spyOn(runtime, "query").mockImplementation((async (name: string) =>
      name === "latestConversationMessage"
        ? this.messages
        : name === "listFolderReservationKeys"
          ? []
          : { page: [], cursor: null, isDone: true }) as never);
    const mutate = runtime.mutate.bind(runtime);
    spyOn(runtime, "mutate").mockImplementation((async (
      ...call: Parameters<typeof mutate>
    ) =>
      call[0] === "deleteAccountRuntimeData"
        ? { totalDeleted: 0 }
        : call[0] === "claimEvent" || (await mutate(...call))) as never);
  }

  /** Gives core its own storage back, for the next test file of the process. */
  end(): void {
    mock.restore();
    setStorageForTests(null);
  }

  /** The folder of the one issue that closes here, below its workspace. */
  folder(): string {
    const base = workspaceNamespace(this.#account, this.#workspace);
    const folder = isolatedWorkspaceNamespace(base, "conversation", {
      channelName: "github",
      channelScopeKey: "gh:owner/repo:issue:7",
      conversationKey: "gh:owner/repo:issue:7",
      partition: { by: "conversation", alias: ALIAS },
    });

    return folder.slice(base.length + 1);
  }

  async account({ deleteAccountRuntimeData }: typeof Accounts): Promise<void> {
    await deleteAccountRuntimeData({ accountId: this.#account } as never);
  }

  /** GitHub says the issue closed; done when the work after the answer is. */
  async conversation({
    createIncomingEventRouter,
  }: typeof Integrations): Promise<void> {
    const body = JSON.stringify({
      action: "closed",
      repository: {
        full_name: "owner/repo",
        name: "repo",
        owner: { login: "owner" },
      },
      issue: { number: 7, title: "Bug", body: "Details" },
      installation: { id: 99 },
    });
    const agent = {
      accountId: this.#account,
      agentId: "agent1",
      status: "active",
      config: {
        channels: {
          github: {
            webhookSecret: SECRET,
            appId: "app-1",
            privateKey: "key",
            partition: { by: "conversation", alias: ALIAS },
          },
        },
        workspaces: [{ name: "notes", workspaceId: this.#workspace }],
      },
    };
    const after: Promise<unknown>[] = [];
    const route = createIncomingEventRouter({
      accountLoader: async () =>
        ({ accountId: this.#account, status: "active", config: {} }) as never,
      agentLoader: async () => agent as never,
      agentLister: async () => [agent as never],
      deploymentLoader: async () => null,
      channelRecordLoader: async () => null,
      waitUntil: (work): void => {
        after.push(Promise.resolve(work));
      },
    });
    const response = await route(
      coreRequest(
        "POST",
        `/v1/webhooks/${this.#account}/github`,
        {
          "x-github-event": "issues",
          "x-github-delivery": "delivery-closed",
          "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`,
        },
        body,
      ),
      {
        handleDirectRequest: async () => new Response("ok"),
        handleChannelRequest: async (): Promise<void> => {},
      },
    );
    if (response.status !== 200 || after.length === 0)
      throw new TypeError(`the close was not taken: ${response.status}`);
    await Promise.all(after);
  }
}
