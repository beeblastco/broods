import { afterEach, expect, it } from "bun:test";
import { getFunctionName } from "convex/server";
import { clientErrorResponse } from "@broods/convex/model/clientError";
import { deleteAccountRuntimeData } from "../src/accounts/cleanup.ts";
import {
  getConvexClient,
  internal,
  resetConvexClientForTests,
} from "../src/shared/convex/client.ts";
import { convexStorage } from "../src/shared/convex/storage.ts";
import {
  resetStorageForTests,
  setStorageForTests,
} from "../src/shared/storage.ts";
import { runtime } from "../src/shared/convex/runtime.ts";
import { accountReservationKeys } from "../src/shared/sandbox-cleanup.ts";

const originalRuntimeMutate = runtime.mutate.bind(runtime);
const originalRuntimeQuery = runtime.query.bind(runtime);

afterEach(() => {
  runtime.mutate = originalRuntimeMutate;
  runtime.query = originalRuntimeQuery;
  resetConvexClientForTests();
  resetStorageForTests();
});

it("propagates workspace listing failures before destructive cleanup", async () => {
  setStorageForTests({
    workspaceConfigs: {
      list: async function () {
        throw new Error("workspace list unavailable");
      },
    },
  } as never);

  await expect(
    deleteAccountRuntimeData({
      accountId: "acct_test",
      username: "test",
      secretHash: "hash",
      status: "disabled",
      createdAt: "2026-07-13T00:00:00.000Z",
      updatedAt: "2026-07-13T00:00:00.000Z",
    }),
  ).rejects.toThrow("workspace list unavailable");
});

it("bounds runtime cleanup so disabled-account deletion can be retried", async () => {
  setStorageForTests({
    workspaceConfigs: {
      list: async function () {
        return [];
      },
      removeAllForAccount: async function () {
        return 0;
      },
    },
    sandboxConfigs: {
      list: async function () {
        return [];
      },
      removeAllForAccount: async function () {
        return 0;
      },
    },
  } as never);
  runtime.query = (async () => ({
    page: [],
    cursor: null,
    isDone: true,
  })) as never;
  let attempts = 0;
  runtime.mutate = (async () => {
    attempts += 1;

    return {
      conversationsDeleted: 1,
      processedEventsDeleted: 0,
      asyncAgentResultDeleted: 0,
      asyncToolResultDeleted: 0,
      sandboxReservationDeleted: 0,
      totalDeleted: 1,
    };
  }) as never;

  const error = await deleteAccountRuntimeData({
    accountId: "acct_test",
    username: "test",
    secretHash: "hash",
    status: "disabled",
    createdAt: "2026-07-13T00:00:00.000Z",
    updatedAt: "2026-07-13T00:00:00.000Z",
  }).catch((err: unknown) => err);
  expect(clientErrorResponse(error)?.status).toBe(409);
  expect(error).toMatchObject({
    message: expect.stringContaining("retry deletion to continue"),
  });
  expect(attempts).toBe(100);
});

it("registers agent/crons.remove as an internal mutation", () => {
  // agent/crons constructs AuthKit at import time; dummy values, nothing here authenticates.
  process.env.BROODS_AUTH_PROVIDER ||= "workos";
  process.env.WORKOS_CLIENT_ID ||= "client_test";
  process.env.WORKOS_API_KEY ||= "sk_test";
  process.env.WORKOS_WEBHOOK_SECRET ||= "whsec_test";
  const registered = require("@broods/convex/agent/crons") as Record<
    string,
    { isInternal?: boolean; isMutation?: boolean } | undefined
  >;

  expect(registered.remove).toMatchObject({
    isInternal: true,
    isMutation: true,
  });
  expect(getFunctionName(internal.agent.crons.remove)).toBe(
    "agent/crons:remove",
  );
});

// sandbox-sweeper.test.ts mocks sandbox-cleanup.ts process-wide, so only the mutation boundary
// is visible here; the teardown itself is in sandbox-cleanup.test.ts.
it("releases a live reservation without the expiry condition before the cascade", async () => {
  const order: string[] = [];
  const takes: Record<string, unknown>[] = [];
  setStorageForTests({
    workspaceConfigs: {
      list: async function () {
        return [];
      },
      removeAllForAccount: async function () {
        return 0;
      },
    },
    sandboxConfigs: {
      list: async function () {
        return [];
      },
      removeAllForAccount: async function () {
        return 0;
      },
    },
  } as never);
  runtime.query = (async (name: string, args: Record<string, unknown>) => {
    if (name === "getSandboxReleaseTarget") {
      return {
        externalId: args.provider === "sandbox" ? "sbx_live" : null,
        instance: null,
      };
    }
    order.push(name);
    expect(args.accountId).toBe("acct_test");

    return {
      page: [
        {
          accountId: "acct_test",
          provider: "sandbox",
          reservationKey: "fs-abc/alias/telegram:1",
          externalId: "sbx_live",
        },
      ],
      cursor: null,
      isDone: true,
    };
  }) as never;
  runtime.mutate = (async (name: string, args: Record<string, unknown>) => {
    if (name === "deleteSandboxReservation") {
      takes.push(args);
      throw new Error("Account is not active: acct_test");
    }
    order.push(name);

    return {
      conversationsDeleted: 0,
      processedEventsDeleted: 0,
      asyncAgentResultDeleted: 0,
      asyncToolResultDeleted: 0,
      sandboxReservationDeleted: 0,
      totalDeleted: 0,
    };
  }) as never;

  await deleteAccountRuntimeData({
    accountId: "acct_test",
    username: "test",
    secretHash: "hash",
    status: "disabled",
    createdAt: "2026-07-13T00:00:00.000Z",
    updatedAt: "2026-07-13T00:00:00.000Z",
  });

  expect(order).toEqual([
    "listAccountSandboxReservations",
    "deleteAccountRuntimeData",
  ]);
  expect(takes.some((args): boolean => args.onlyExpired === true)).toBe(false);
});

it("finds a closed folder's machine under every sandbox config, and no other folder's", async () => {
  const folder = "fs-0123456789abcdef0123456789abcdef01234567/team@a/fs-1";
  const pages = [
    [folder, `${folder}@sbx_1`, `${folder}2@sbx_1`],
    [`${folder}@sbx_2`, folder.split("/")[0]!, "acct:agent:mail:me@sbx_1"],
  ];
  runtime.query = (async (_name: string, args: { cursor: string | null }) => ({
    page: pages[Number(args.cursor)]!.map((key) => ({ reservationKey: key })),
    cursor: "1",
    isDone: args.cursor === "1",
  })) as never;

  expect(await accountReservationKeys("acct_test", folder)).toEqual([
    folder,
    `${folder}@sbx_1`,
    `${folder}@sbx_2`,
  ]);
});

// Types check args and result, not which function is named: only this catches a rewire.
it("crons.remove delegates to internal.agent.crons.remove via mutation", async () => {
  process.env.CONVEX_URL ||= "https://example.convex.cloud";
  process.env.CONVEX_DEPLOY_KEY ||= "test-deploy-key";
  const calls: Array<{ ref: unknown; args: unknown }> = [];
  const client = getConvexClient();
  (client as unknown as { mutation: unknown }).mutation = async (
    ref: unknown,
    args: unknown,
  ) => {
    calls.push({ ref: ref, args: args });

    return true;
  };

  const removed = await convexStorage.crons.remove("acct_1", "cron_1");

  expect(removed).toBe(true);
  expect(calls).toHaveLength(1);
  // The generated API is a proxy, so assert by registered name, not identity.
  expect(getFunctionName(calls[0]?.ref as never)).toBe("agent/crons:remove");
  expect(calls[0]?.args).toMatchObject({
    accountId: "acct_1",
    cronId: "cron_1",
  });
});
