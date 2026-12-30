import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { handler } from "../src/accounts/handler.ts";
import type { CoreRequest } from "../src/shared/http.ts";
import { hashAccountSecret } from "../src/shared/domain/accounts.ts";
import { workspaceNamespace } from "../src/shared/workspaces.ts";
import {
  resetStorageForTests,
  setStorageForTests,
} from "../src/shared/storage.ts";
import { runtime } from "../src/shared/convex/runtime.ts";
import { ClientError } from "@broods/convex/model/clientError";
import * as sandboxIndex from "../src/harness/sandbox/index.ts";
import * as sandboxAudit from "../src/shared/convex/sandbox-audit-events.ts";
import * as sandboxInstances from "../src/shared/convex/sandbox-instances.ts";
import * as sandboxSnapshots from "../src/shared/convex/sandbox-snapshots.ts";
import {
  type FakeFileSystem,
  startFakeFileSystem,
} from "./helpers/file-system.ts";

const originalAdminSecret = process.env.ADMIN_ACCOUNT_SECRET;
const originalServiceSecret = process.env.SERVICE_AUTH_SECRET;
const originalFilesystemBucketName = process.env.FILESYSTEM_BUCKET_NAME;
const originalSkillsBucketName = process.env.SKILLS_BUCKET_NAME;
const originalToolBundlesBucketName = process.env.TOOL_BUNDLES_BUCKET_NAME;
const originalRuntimeMutate = runtime.mutate.bind(runtime);
const originalRuntimeQuery = runtime.query.bind(runtime);
let fileSystem: FakeFileSystem | undefined;

afterEach(() => {
  if (originalAdminSecret === undefined) {
    delete process.env.ADMIN_ACCOUNT_SECRET;
  } else {
    process.env.ADMIN_ACCOUNT_SECRET = originalAdminSecret;
  }
  if (originalServiceSecret === undefined) {
    delete process.env.SERVICE_AUTH_SECRET;
  } else {
    process.env.SERVICE_AUTH_SECRET = originalServiceSecret;
  }
  if (originalFilesystemBucketName === undefined)
    delete process.env.FILESYSTEM_BUCKET_NAME;
  else process.env.FILESYSTEM_BUCKET_NAME = originalFilesystemBucketName;
  if (originalSkillsBucketName === undefined)
    delete process.env.SKILLS_BUCKET_NAME;
  else process.env.SKILLS_BUCKET_NAME = originalSkillsBucketName;
  if (originalToolBundlesBucketName === undefined)
    delete process.env.TOOL_BUNDLES_BUCKET_NAME;
  else process.env.TOOL_BUNDLES_BUCKET_NAME = originalToolBundlesBucketName;
  fileSystem?.stop();
  fileSystem = undefined;
  for (const name of [
    "FILE_SYSTEM_URL",
    "FILE_SYSTEM_ADMIN_SECRET",
    "FILE_SYSTEM_TOKEN_SECRET",
    "FILE_SYSTEM_MOUNT_ADDRESS",
    "LEGACY_WORKSPACE_BUCKET",
    "LEGACY_WORKSPACE_BUCKET_ACCESS_KEY_ID",
    "LEGACY_WORKSPACE_BUCKET_SECRET_ACCESS_KEY",
  ])
    delete process.env[name];
  runtime.mutate = originalRuntimeMutate;
  runtime.query = originalRuntimeQuery;
  mock.restore();
  setStorageForTests(null);
  resetStorageForTests();
});

describe("account management HTTP handler", () => {
  it("returns JSON errors for missing auth on retained account delete", async () => {
    const response = await handler(createEvent("DELETE", "/v1/account"));

    expect(response.status).toBe(401);
    expect(await responseJson(response)).toEqual({
      error: {
        message: "Unauthorized",
        type: "authentication_error",
        code: "unauthorized",
      },
    });
  });

  it("requires bearer auth to create an account", async () => {
    setStorageForTests(
      createFakeStorage({
        create: async function () {
          throw new Error("create should not be called");
        },
      }),
    );

    const response = await handler(
      createEvent(
        "POST",
        "/v1/accounts",
        {},
        {
          username: "company-a",
          description: "Company A account",
        },
      ),
    );

    expect(response.status).toBe(401);
    expect(await responseJson(response)).toEqual({
      error: {
        message: "Unauthorized",
        type: "authentication_error",
        code: "unauthorized",
      },
    });
  });

  it("rejects account-secret auth when creating an account", async () => {
    process.env.ADMIN_ACCOUNT_SECRET = "admin-secret";
    const accountSecret = "bask_existing";
    setStorageForTests(
      createFakeStorage({
        accounts: {
          getBySecretHash: async function (secretHash: string) {
            return secretHash === hashAccountSecret(accountSecret)
              ? fakeAccount()
              : null;
          },
          create: async function () {
            throw new Error("create should not be called");
          },
        },
      }),
    );

    const response = await handler(
      createEvent(
        "POST",
        "/v1/accounts",
        {
          authorization: `Bearer ${accountSecret}`,
        },
        {
          username: "company-a",
          description: "Company A account",
        },
      ),
    );

    expect(response.status).toBe(403);
    expect(await responseJson(response)).toEqual({
      error: {
        message: "Forbidden",
        type: "permission_error",
        code: "forbidden",
      },
    });
  });

  it("returns create account one-time secret as secret for admin auth", async () => {
    process.env.ADMIN_ACCOUNT_SECRET = "admin-secret";
    setStorageForTests(
      createFakeStorage({
        create: async function () {
          return {
            account: fakeAccount(),
            secret: "bask_created",
          };
        },
      }),
    );

    const response = await handler(
      createEvent(
        "POST",
        "/v1/accounts",
        {
          authorization: "Bearer admin-secret",
        },
        {
          username: "company-a",
          description: "Company A account",
        },
      ),
    );

    expect(response.status).toBe(201);
    expect(await responseJson(response)).toEqual({
      account: {
        accountId: "acct_test",
        username: "company-a",
        description: "Company A account",
      },
      secret: "bask_created",
    });
  });

  it("returns JSON not found errors for authenticated admin requests", async () => {
    process.env.ADMIN_ACCOUNT_SECRET = "admin-secret";
    const response = await handler(
      createEvent("GET", "/missing", {
        authorization: "Bearer admin-secret",
      }),
    );

    expect(response.status).toBe(404);
    expect(await responseJson(response)).toEqual({
      error: {
        message: "Not found",
        type: "not_found_error",
        code: "not_found",
      },
    });
  });

  it("rejects service tokens on retained account delete", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    setStorageForTests(createFakeStorage({}));
    const serviceHeaders = {
      authorization: "Bearer service-secret",
      "x-account-id": "acct_test",
    };
    const serviceTokenRejection = {
      error: {
        message: "Service token is not allowed for this account endpoint",
      },
    };

    const response = await handler(
      createEvent("DELETE", "/v1/account", serviceHeaders),
    );
    expect(response.status).toBe(400);
    expect(await responseJson(response)).toMatchObject(serviceTokenRejection);
  });

  it("rejects agent runtime keys on retained account delete", async () => {
    const removeAccount = mock(async () => true);
    setStorageForTests(
      createFakeStorage({
        accounts: { remove: removeAccount },
        agentDeployments: {
          getByApiKeyHash: async function () {
            return {
              accountId: "acct_test",
              endpointId: "env-endpoint",
              projectSlug: "demo",
              stageSlug: "development",
              account: fakeAccount(),
            };
          },
          touchLastUsed: async function () {},
        },
      }),
    );

    const response = await handler(
      createEvent("DELETE", "/v1/account", {
        authorization: "Bearer bsk_runtime-key",
      }),
    );
    expect(response.status).toBe(401);
    expect(removeAccount).not.toHaveBeenCalled();
  });

  it("lets a disabled owner retry self-delete without reopening other routes", async () => {
    stubAccountDeletionDependencies();
    const accountSecret = "bask_retry";
    const disabledAccount = {
      ...fakeAccount(),
      secretHash: hashAccountSecret(accountSecret),
      status: "disabled" as const,
    };
    let disableCalls = 0;
    setStorageForTests(
      createFakeStorage({
        accounts: {
          getBySecretHash: async function (secretHash: string) {
            return secretHash === disabledAccount.secretHash
              ? disabledAccount
              : null;
          },
          disable: async function (accountId: string) {
            expect(accountId).toBe(disabledAccount.accountId);
            disableCalls += 1;

            return null;
          },
        },
      }),
    );
    const headers = { authorization: `Bearer ${accountSecret}` };

    const normalResponse = await handler(
      createEvent("GET", "/missing", headers),
    );
    expect(normalResponse.status).toBe(401);

    const retryResponse = await handler(
      createEvent("DELETE", "/v1/account", headers),
    );
    expect(retryResponse.status).toBe(200);
    expect(await responseJson(retryResponse)).toEqual(
      successfulDeletionResponse(),
    );
    expect(disableCalls).toBe(0);
  });

  it("revokes the account's workspace tokens right after the disable, and a failed revoke does not stop the delete", async () => {
    stubAccountDeletionDependencies();
    process.env.FILE_SYSTEM_URL = "http://file-system.test";
    process.env.FILE_SYSTEM_ADMIN_SECRET =
      "admin-secret-0123456789abcdef0123456789";
    const accountSecret = "bask_revoke";
    const account = {
      ...fakeAccount(),
      secretHash: hashAccountSecret(accountSecret),
    };
    const namespace = workspaceNamespace(account.accountId, "ws_1");
    const events: string[] = [];
    let revokeStatus = 200;
    spyOn(globalThis, "fetch").mockImplementation((async (
      url: string,
      init?: RequestInit,
    ): Promise<Response> => {
      const path = new URL(url).pathname;
      events.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/v1/disks")
        return Response.json({
          disks: [namespace, `${namespace}-${"a".repeat(20)}`, "fs-other"],
          now: Date.now(),
        });
      if (path.endsWith("/revoke")) {
        const body = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as { before: number };
        events.push(`before=${body.before}`);

        return Response.json({}, { status: revokeStatus });
      }

      return new Response(null, { status: 204 });
    }) as typeof fetch);
    setStorageForTests(
      createFakeStorage({
        accounts: {
          getBySecretHash: async () => account,
          disable: async () => {
            events.push("disable");

            return { ...account, status: "disabled" as const };
          },
        },
        workspaceConfigs: {
          list: async (_accountId: string, deleted?: boolean) =>
            deleted ? [] : [{ workspaceId: "ws_1", config: {} }],
        },
      }),
    );
    const headers = { authorization: `Bearer ${accountSecret}` };
    const now = Date.now();

    expect(
      (await handler(createEvent("DELETE", "/v1/account", headers))).status,
    ).toBe(200);
    const revoked = events.filter((event) => event.endsWith("/revoke"));
    const before = Number(
      events.find((event) => event.startsWith("before="))?.slice(7),
    );
    const early = [
      `POST /v1/disks/${namespace}/revoke`,
      `POST /v1/disks/${namespace}-${"a".repeat(20)}/revoke`,
    ];
    expect(events.indexOf("disable")).toBeLessThan(events.indexOf(early[0]!));
    // Right after the disable, then again by each disk's destroy.
    expect(revoked.slice(0, 2)).toEqual(early);
    expect(revoked).toHaveLength(4);
    // Exclusive: a token minted in the millisecond of the disable is cut too.
    expect(before).toBeGreaterThan(now);
    expect(
      events.findIndex((event) => event.startsWith("DELETE /v1/disks/")),
    ).toBeGreaterThan(events.indexOf(early[1]!));

    events.length = 0;
    revokeStatus = 500;
    expect(
      (await handler(createEvent("DELETE", "/v1/account", headers))).status,
    ).toBe(200);
    expect(
      events.filter((event) => event === `POST /v1/disks/${namespace}/revoke`),
    ).toHaveLength(4);
  });

  it("deletes the files Broods stores for an account and no customer bucket's", async () => {
    process.env.ADMIN_ACCOUNT_SECRET = "admin-secret";
    fileSystem = startFakeFileSystem();
    process.env.LEGACY_WORKSPACE_BUCKET = "test-files";
    process.env.LEGACY_WORKSPACE_BUCKET_ACCESS_KEY_ID = "key";
    process.env.LEGACY_WORKSPACE_BUCKET_SECRET_ACCESS_KEY = "secret";
    stubAccountDeletionDependencies();
    process.env.FILESYSTEM_BUCKET_NAME = "test-files";
    const deleted: string[] = [];
    spyOn(S3Client.prototype, "send").mockImplementation((async (
      command: ListObjectsV2Command | DeleteObjectsCommand,
    ) => {
      if (command instanceof ListObjectsV2Command) {
        return { Contents: [{ Key: `${command.input.Prefix}file` }] };
      }
      for (const { Key } of command.input.Delete?.Objects ?? []) {
        deleted.push(`${command.input.Bucket}/${Key}`);
      }

      return {};
    }) as never);
    setStorageForTests(
      createFakeStorage({
        accounts: {
          getById: async function () {
            return { ...fakeAccount(), status: "disabled" as const };
          },
        },
        workspaceConfigs: {
          list: async function (_accountId: string, trashed?: boolean) {
            if (trashed) return [];

            return [
              { workspaceId: "ws_managed", config: {} },
              {
                workspaceId: "ws_own",
                config: { storage: { bucket: "customer", prefix: "team/" } },
              },
              {
                workspaceId: "ws_disk",
                config: { storage: { provider: "disk" } },
              },
            ];
          },
        },
      }),
    );

    const response = await handler(
      createEvent("DELETE", "/v1/accounts/acct_test", {
        authorization: "Bearer admin-secret",
      }),
    );

    expect(response.status).toBe(200);
    expect(deleted.toSorted()).toEqual([
      "test-files/attachments/acct_test/file",
      ...["ws_managed", "ws_own", "ws_disk"]
        .map((id) => `test-files/${workspaceNamespace("acct_test", id)}/file`)
        .toSorted(),
      "test-skills/acct_test/file",
      "test-tool-bundles/account-hooks/acct_test/file",
      "test-tool-bundles/account-mcp/acct_test/file",
    ]);
  });

  it("keeps admin deletion available for an already-disabled account", async () => {
    stubAccountDeletionDependencies();
    process.env.ADMIN_ACCOUNT_SECRET = "admin-secret";
    const disabledAccount = { ...fakeAccount(), status: "disabled" as const };
    let disableCalls = 0;
    setStorageForTests(
      createFakeStorage({
        accounts: {
          getById: async function (accountId: string) {
            return accountId === disabledAccount.accountId
              ? disabledAccount
              : null;
          },
          disable: async function (accountId: string) {
            expect(accountId).toBe(disabledAccount.accountId);
            disableCalls += 1;

            return null;
          },
        },
      }),
    );

    const response = await handler(
      createEvent("DELETE", `/v1/accounts/${disabledAccount.accountId}`, {
        authorization: "Bearer admin-secret",
      }),
    );

    expect(response.status).toBe(200);
    expect(await responseJson(response)).toEqual(successfulDeletionResponse());
    expect(disableCalls).toBe(0);
  });

  it("returns 400 rather than crashing on a non-object sandbox lifecycle body", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    setStorageForTests(
      createFakeStorage({
        sandboxConfigs: {
          getById: async function () {
            return { accountId: "acct_test", sandboxId: "sbx_1", config: {} };
          },
        },
      }),
    );
    const headers = {
      authorization: "Bearer service-secret",
      "x-account-id": "acct_test",
    };

    for (const body of [null, ["reservationKey"], "reservationKey"]) {
      const response = await handler(
        createEvent("POST", "/v1/sandboxes/sbx_1/suspend", headers, body),
      );
      expect(response.status).toBe(400);
      expect(await responseJson(response)).toMatchObject({
        error: { message: "reservationKey is required" },
      });
    }
  });

  it("answers a snapshot name another provider holds with its own 409 and message", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    setStorageForTests(
      createFakeStorage({
        sandboxConfigs: {
          getById: async function () {
            return {
              accountId: "acct_test",
              sandboxId: "sbx_1",
              config: { provider: "daytona" },
            };
          },
        },
      }),
    );
    const spies = [
      spyOn(
        sandboxInstances,
        "sandboxInstanceIsControllable",
      ).mockResolvedValue(true),
      spyOn(sandboxAudit, "recordSandboxAuditEvent").mockResolvedValue(
        undefined,
      ),
      spyOn(sandboxIndex, "createSandboxExecutor").mockReturnValue({
        run: async () => {
          throw new Error("not called");
        },
        snapshot: async () => ({ snapshotId: "broods-daytona-1" }),
      }),
      spyOn(sandboxSnapshots, "upsertSandboxSnapshot").mockRejectedValue(
        new ClientError(
          'snapshot name "base" is already a lambda snapshot; pick another name',
          "conflict",
        ),
      ),
    ];

    try {
      const response = await handler(
        createEvent(
          "POST",
          "/v1/sandboxes/sbx_1/snapshot",
          {
            authorization: "Bearer service-secret",
            "x-account-id": "acct_test",
          },
          { reservationKey: "res_1", name: "base" },
        ),
      );

      expect(response.status).toBe(409);
      expect(await responseJson(response)).toMatchObject({
        error: {
          message:
            'snapshot name "base" is already a lambda snapshot; pick another name',
        },
      });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("records the stage of the sandbox a snapshot was taken from", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    setStorageForTests(
      createFakeStorage({
        sandboxConfigs: {
          getById: async function () {
            return {
              accountId: "acct_test",
              sandboxId: "sbx_1",
              projectId: "proj_1",
              stageId: "stage_dev",
              config: { provider: "daytona" },
            };
          },
        },
      }),
    );
    const upsert = spyOn(
      sandboxSnapshots,
      "upsertSandboxSnapshot",
    ).mockResolvedValue(undefined);
    const createExecutor = spyOn(
      sandboxIndex,
      "createSandboxExecutor",
    ).mockReturnValue({
      run: async () => {
        throw new Error("not called");
      },
      snapshot: async () => ({ snapshotId: "broods-daytona-1" }),
    });
    const spies = [
      upsert,
      spyOn(
        sandboxInstances,
        "sandboxInstanceIsControllable",
      ).mockResolvedValue(true),
      spyOn(sandboxAudit, "recordSandboxAuditEvent").mockResolvedValue(
        undefined,
      ),
      createExecutor,
    ];

    try {
      const response = await handler(
        createEvent(
          "POST",
          "/v1/sandboxes/sbx_1/snapshot",
          {
            authorization: "Bearer service-secret",
            "x-account-id": "acct_test",
          },
          { reservationKey: "res_1", name: "base" },
        ),
      );

      expect(response.status).toBe(200);
      expect(upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: "acct_test",
          scope: { projectId: "proj_1", stageId: "stage_dev" },
          externalImageId: "broods-daytona-1",
        }),
      );
      // A machine the action creates may boot only its own stage's snapshot.
      expect(createExecutor).toHaveBeenCalledWith(
        expect.objectContaining({
          controlPlane: expect.objectContaining({
            accountId: "acct_test",
            projectId: "proj_1",
            stageId: "stage_dev",
          }),
        }),
      );
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("holds a stage-pinned role session to its own stage's sandboxes", async () => {
    setStorageForTests(
      createFakeStorage({
        sandboxConfigs: {
          getById: async function (_accountId: string, sandboxId: string) {
            if (sandboxId === "sbx_missing") return null;

            return {
              accountId: "acct_test",
              sandboxId: sandboxId,
              projectId: "project_1",
              stageId: sandboxId === "sbx_dev" ? "stage_dev" : "stage_prod",
              config: { provider: "daytona" },
            };
          },
        },
        roleSessions: {
          resolveByTokenHash: async function () {
            return {
              accountId: "acct_test",
              roleId: "brole_dev",
              projectId: "project_1",
              stageId: "stage_dev",
              policy: {
                version: 1,
                rules: [
                  { id: "sbx", effect: "allow", actions: ["sandboxes:write"] },
                ],
              },
            };
          },
        },
      }),
    );
    const headers = { authorization: "Bearer bsts_dev-session" };

    const prod = await handler(
      createEvent("POST", "/v1/sandboxes/sbx_prod/suspend", headers, {
        reservationKey: "res_1",
      }),
    );
    expect(prod.status).toBe(403);
    expect(await responseJson(prod)).toMatchObject({
      error: { message: expect.stringContaining("pinned") },
    });

    // A missing id answers like another stage's, so ids cannot be probed.
    const missing = await handler(
      createEvent("POST", "/v1/sandboxes/sbx_missing/suspend", headers, {
        reservationKey: "res_1",
      }),
    );
    expect(missing.status).toBe(403);

    const dev = await handler(
      createEvent("POST", "/v1/sandboxes/sbx_dev/suspend", headers, {}),
    );
    expect(dev.status).toBe(400);
  });

  it("lets an owner's login suspend, resume, terminate and snapshot, and names them in the audit", async () => {
    const audit = spyOn(
      sandboxAudit,
      "recordSandboxAuditEvent",
    ).mockResolvedValue();
    const release = mock(async () => {});
    useLogin({ release: release });

    for (const action of ["suspend", "resume", "snapshot"]) {
      const response = await handler(loginAction(action, {}));
      expect(response.status).toBe(400);
      expect(await responseJson(response)).toMatchObject({
        error: { message: "reservationKey is required" },
      });
    }

    const terminated = await handler(
      loginAction("terminate", { reservationKey: "res_1" }),
    );
    expect(terminated.status).toBe(200);
    expect(release).toHaveBeenCalledWith({ reservationKey: "res_1" });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "terminate",
        actor: { source: "service", id: "user_owner" },
      }),
    );
  });

  it("refuses a login below admin, one that read logs, and one that would run code", async () => {
    const release = mock(async () => {});
    const refusal = async (
      action: string,
      login: Record<string, unknown> | null,
    ): Promise<unknown> => {
      useLogin({ login: login, release: release });
      const response = await handler(
        loginAction(action, { reservationKey: "res_1" }),
      );
      const { error } = (await responseJson(response)) as {
        error: { message: string };
      };

      return [response.status, error.message];
    };

    expect(await refusal("terminate", { admin: false })).toEqual([
      403,
      expect.stringContaining("owner or admin"),
    ]);
    expect(await refusal("terminate", { readOnly: true })).toEqual([
      403,
      expect.stringContaining("read logs"),
    ]);
    for (const action of ["exec", "terminal", "refresh"]) {
      expect(await refusal(action, {})).toEqual([
        403,
        `A broods login cannot use ${action} on a sandbox. Use the dashboard, the account key, or a role session with sandboxes:write.`,
      ]);
    }
    expect(await refusal("terminate", null)).toEqual([401, "Unauthorized"]);
    expect(release).not.toHaveBeenCalled();
  });

  it("takes a login on no other core route", async () => {
    useLogin({});

    for (const [method, path] of [
      ["DELETE", "/v1/account"],
      ["POST", "/v1/accounts"],
      ["POST", "/v1/sandboxes/sbx_1/machine/recheck"],
    ] as const) {
      const response = await handler(
        createEvent(method, path, { authorization: "Bearer bcli_owner" }),
      );
      expect(response.status).toBe(401);
    }
  });

  it("lets a lifecycle verb through on a config saved with the removed mount options", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    setStorageForTests(
      createFakeStorage({
        sandboxConfigs: {
          getById: async function () {
            return {
              accountId: "acct_test",
              sandboxId: "sbx_1",
              config: {
                provider: "daytona",
                options: {
                  mountAwsS3Buckets: true,
                  s3Endpoint: "https://s3.example.com",
                },
              },
            };
          },
        },
      }),
    );

    const response = await handler(
      createEvent(
        "POST",
        "/v1/sandboxes/sbx_1/suspend",
        { authorization: "Bearer service-secret", "x-account-id": "acct_test" },
        {},
      ),
    );

    // The next check: the saved options did not stop it.
    expect(await responseJson(response)).toMatchObject({
      error: { message: "reservationKey is required" },
    });
  });

  it("refuses a lifecycle verb on a stored config with a removed image option", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    setStorageForTests(
      createFakeStorage({
        sandboxConfigs: {
          getById: async function () {
            return {
              accountId: "acct_test",
              sandboxId: "sbx_1",
              config: { provider: "vercel", options: { image: "old" } },
            };
          },
        },
      }),
    );

    const response = await handler(
      createEvent(
        "POST",
        "/v1/sandboxes/sbx_1/snapshot",
        { authorization: "Bearer service-secret", "x-account-id": "acct_test" },
        { reservationKey: "res_1", name: "base" },
      ),
    );

    expect(response.status).toBe(400);
    expect(await responseJson(response)).toMatchObject({
      error: {
        message: expect.stringContaining(
          "config.options.image was removed; set config.snapshot",
        ),
      },
    });
  });
});

function loginAction(action: string, body: unknown): CoreRequest {
  return createEvent(
    "POST",
    `/v1/sandboxes/sbx_1/${action}`,
    { authorization: "Bearer bcli_owner" },
    body,
  );
}

// An account whose `bcli_owner` login is an owner's, unless `login` says otherwise.
function useLogin(options: {
  login?: Record<string, unknown> | null;
  release?: () => Promise<void>;
}): void {
  setStorageForTests(
    createFakeStorage({
      accounts: {
        getByLogin: async function (tokenHash: string) {
          return options.login === null ||
            tokenHash !== hashAccountSecret("bcli_owner")
            ? null
            : {
                account: fakeAccount(),
                admin: true,
                authId: "user_owner",
                readOnly: false,
                ...options.login,
              };
        },
      },
      sandboxConfigs: {
        getById: async function () {
          return {
            accountId: "acct_test",
            sandboxId: "sbx_1",
            config: { provider: "daytona" },
          };
        },
      },
    }),
  );
  spyOn(sandboxInstances, "sandboxInstanceIsControllable").mockResolvedValue(
    true,
  );
  spyOn(sandboxIndex, "createSandboxExecutor").mockReturnValue({
    release: options.release,
  } as never);
  runtime.mutate = mock(async () => true) as never;
}

async function responseJson(response: Response): Promise<unknown> {
  expect(response.headers.get("content-type")).toBe("application/json");

  return response.json();
}

function createEvent(
  method: string,
  rawPath: string,
  headers: Record<string, string> = {},
  body?: unknown,
): CoreRequest {
  const lower: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers))
    lower[key.toLowerCase()] = value;

  return {
    method: method,
    path: rawPath,
    search: "",
    query: new URLSearchParams(),
    headers: lower,
    body: body === undefined ? "" : JSON.stringify(body),
    clientIp: "127.0.0.1",
  };
}

function fakeAccount(): {
  accountId: string;
  username: string;
  description: string;
  secretHash: string;
  status: "active";
  createdAt: string;
  updatedAt: string;
} {
  return {
    accountId: "acct_test",
    username: "company-a",
    description: "Company A account",
    secretHash: "hash",
    status: "active" as const,
    createdAt: "2026-05-01T00:00:00.000Z",
    updatedAt: "2026-05-01T00:00:00.000Z",
  };
}

function fakeAgent(
  overrides: Partial<{ status: "active" | "disabled" }> = {},
): {
  accountId: string;
  agentId: string;
  name: string;
  status: "active" | "disabled";
  config: {};
  createdAt: string;
  updatedAt: string;
} {
  return {
    accountId: "acct_test",
    agentId: "agent_main",
    name: "Main",
    status: overrides.status ?? "active",
    config: {},
    createdAt: "2026-05-01T00:00:00.000Z",
    updatedAt: "2026-05-01T00:00:00.000Z",
  };
}

function createFakeStorage(overrides: Record<string, unknown>) {
  return {
    accounts: {
      getById: async function () {
        return fakeAccount();
      },
      getBySecretHash: async function () {
        return null;
      },
      list: async function () {
        return [fakeAccount()];
      },
      create: async function () {
        return { account: fakeAccount(), secret: "bask_fake" };
      },
      update: async function () {
        return fakeAccount();
      },
      rotateSecret: async function () {
        return { account: fakeAccount(), secret: "bask_fake" };
      },
      remove: async function () {
        return true;
      },
      ...(overrides.accounts as Record<string, unknown> | undefined),
      ...(!("accounts" in overrides) ? overrides : {}),
    },
    agents: {
      getById: async function () {
        return fakeAgent();
      },
      list: async function () {
        return [];
      },
      removeAllForAccount: async function () {
        return 0;
      },
      ...(overrides.agents as Record<string, unknown> | undefined),
    },
    crons: {
      list: async function () {
        return [];
      },
      create: async function () {
        throw new Error("not implemented");
      },
      ...(overrides.crons as Record<string, unknown> | undefined),
    },
    agentDeployments: {
      getByApiKeyHash: async function () {
        return null;
      },
      ...(overrides.agentDeployments as Record<string, unknown> | undefined),
    },
    sandboxConfigs: {
      list: async function () {
        return [];
      },
      removeAllForAccount: async function () {
        return 0;
      },
      ...(overrides.sandboxConfigs as Record<string, unknown> | undefined),
    },
    workspaceConfigs: {
      list: async function () {
        return [];
      },
      removeAllForAccount: async function () {
        return 0;
      },
      ...(overrides.workspaceConfigs as Record<string, unknown> | undefined),
    },
    channelRecords: {
      removeAllForAccount: async function () {
        return 0;
      },
      ...(overrides.channelRecords as Record<string, unknown> | undefined),
    },
    accountHooks: {
      removeAllForAccount: async function () {
        return 0;
      },
      ...(overrides.accountHooks as Record<string, unknown> | undefined),
    },
    mcp: {
      removeAllForAccount: async function () {
        return 0;
      },
      ...(overrides.mcp as Record<string, unknown> | undefined),
    },
    roleSessions: {
      resolveByTokenHash: async function () {
        return null;
      },
      ...(overrides.roleSessions as Record<string, unknown> | undefined),
    },
  } as never;
}

function stubAccountDeletionDependencies(): void {
  process.env.SKILLS_BUCKET_NAME = "test-skills";
  process.env.TOOL_BUNDLES_BUCKET_NAME = "test-tool-bundles";
  spyOn(S3Client.prototype, "send").mockResolvedValue({
    Contents: [],
    IsTruncated: false,
  } as never);
  runtime.query = mock(async (name) => {
    expect(name).toBe("listAccountSandboxReservations");

    return { page: [], cursor: null, isDone: true };
  }) as never;
  runtime.mutate = mock(async (name) => {
    expect(name).toBe("deleteAccountRuntimeData");

    return {
      conversationsDeleted: 0,
      processedEventsDeleted: 0,
      asyncAgentResultDeleted: 0,
      asyncToolResultDeleted: 0,
      sandboxReservationDeleted: 0,
      totalDeleted: 0,
    };
  }) as never;
}

function successfulDeletionResponse() {
  return {
    deleted: true,
    cleanup: {
      conversationsDeleted: 0,
      processedEventsDeleted: 0,
      asyncAgentResultDeleted: 0,
      asyncToolResultDeleted: 0,
      sandboxReservationDeleted: 0,
      filesystemObjectsDeleted: 0,
      reservedSandboxesReleased: 0,
      agentsDeleted: 0,
      skillObjectsDeleted: 0,
      bundleObjectsDeleted: 0,
      attachmentObjectsDeleted: 0,
      accountHooksDeleted: 0,
      mcpDeleted: 0,
      channelRecordsDeleted: 0,
    },
  };
}
