import * as realMicrovms from "@aws-sdk/client-lambda-microvms";
import { afterAll, beforeEach, expect, it, mock, spyOn } from "bun:test";
import * as fileSystemMounts from "../src/harness/sandbox/file-system-mount.ts";
import type {
  ReservedMounts,
  SandboxReleaseTarget,
} from "../src/harness/sandbox/types.ts";
import type { SandboxConfigRecord } from "../src/shared/domain/sandbox-config.ts";
import { setStorageForTests, type Storage } from "../src/shared/storage.ts";

const PLATFORM_ROW: SandboxReleaseTarget["instance"] = {
  ownCredentials: false,
};
let accountConfigs: SandboxConfigRecord[] = [];
let instanceRow: SandboxReleaseTarget["instance"] = PLATFORM_ROW;
let reservedProvider = "e2b";
// A second provider's reservation on the same key, as after a provider switch.
let alsoReserved: { provider: string; externalId: string } | undefined;
let lookupError: Error | undefined;

const e2bKillMock = mock(
  async (_sandboxId: string, _options?: { apiKey?: string }) => {},
);
const claimSandboxInstanceMock = mock(
  async (
    _provider: string,
    _key: string,
    _externalId: string,
    _accountId: string | undefined,
    _ttlSeconds?: number,
    _mounts?: ReservedMounts,
  ): Promise<boolean> => true,
);
const deleteSandboxInstanceMock = mock(
  async (
    _provider: string,
    _key: string,
    _accountId: string | undefined,
    _externalId?: string,
    _onlyExpired?: boolean,
  ): Promise<boolean> => true,
);
const getSandboxExternalIdMock = mock(
  async (_provider: string, _key: string): Promise<string | null> => null,
);
const removeSandboxInstanceMock = mock(
  async (
    _accountId: string,
    _key: string,
    _externalId?: string,
  ): Promise<void> => {},
);

const microvmSendMock = mock(
  async (_command: { input: { microvmIdentifier?: string } }) => ({}),
);
class TerminateMicrovmCommand {
  input: { microvmIdentifier?: string };
  constructor(input: { microvmIdentifier?: string }) {
    this.input = input;
  }
}

// bun's mock.module is process-wide, so these mocks keep the executor suite's shapes.
// Spread the real module: a missing export the executor imports fails the import.
await mock.module("@aws-sdk/client-lambda-microvms", () => ({
  ...realMicrovms,
  LambdaMicrovms: class {
    send = microvmSendMock;
  },
  CreateMicrovmAuthTokenCommand: TerminateMicrovmCommand,
  CreateMicrovmShellAuthTokenCommand: TerminateMicrovmCommand,
  GetMicrovmCommand: TerminateMicrovmCommand,
  ResumeMicrovmCommand: TerminateMicrovmCommand,
  RunMicrovmCommand: TerminateMicrovmCommand,
  SuspendMicrovmCommand: TerminateMicrovmCommand,
  TerminateMicrovmCommand: TerminateMicrovmCommand,
}));
await mock.module("e2b", () => ({
  Sandbox: {
    create: mock(async () => {}),
    connect: mock(async () => {}),
    kill: e2bKillMock,
  },
}));
const getSandboxReleaseTargetMock = mock(
  async (
    _accountId: string,
    provider: string,
    _key: string,
    externalId?: string,
  ): Promise<SandboxReleaseTarget> => {
    if (lookupError) throw lookupError;
    if (provider === alsoReserved?.provider) {
      return { externalId: alsoReserved.externalId, instance: instanceRow };
    }
    if (provider !== reservedProvider) {
      return { externalId: null, instance: null };
    }

    return { externalId: externalId ?? "sbx-live", instance: instanceRow };
  },
);

await mock.module("../src/harness/sandbox/instance-store.ts", () => ({
  getSandboxExternalId: getSandboxExternalIdMock,
  getSandboxReleaseTarget: getSandboxReleaseTargetMock,
  getSandboxReservationRecord: mock(async () => null),
  claimSandboxInstance: claimSandboxInstanceMock,
  saveSandboxInstance: mock(async () => {}),
  deleteSandboxInstance: deleteSandboxInstanceMock,
}));
await mock.module("../src/shared/convex/sandbox-instances.ts", () => ({
  listRunningSandboxKeys: async (): Promise<string[]> => [],
  setSandboxInstanceSpecs: mock(async (): Promise<void> => {}),
  recordSandboxBurst: mock(async () => true),
  removeSandboxInstance: removeSandboxInstanceMock,
  sandboxInstanceIsControllable: mock(async () => true),
  setSandboxInstanceStatus: mock(async () => true),
  upsertSandboxInstance: mock(async () => {}),
}));

const { releaseExpiredSandboxes, releaseReservedSandboxes } =
  await import("../src/shared/sandbox-cleanup.ts");
const { E2BSandboxExecutor } =
  await import("../src/harness/sandbox/e2b-executor.ts");
const { WorkspaceUnsavedError } =
  await import("../src/harness/sandbox/utils.ts");
const { workspaceNamespace } = await import("../src/shared/workspaces.ts");

setStorageForTests({
  sandboxConfigs: { list: async () => accountConfigs },
  workspaceConfigs: {
    list: async () => [
      { workspaceId: "ws-old", config: { storage: { provider: "disk" } } },
      { workspaceId: "ws-new", config: { storage: { provider: "s3" } } },
    ],
  },
} as unknown as Storage);

afterAll(() => {
  setStorageForTests(null);
});

beforeEach(() => {
  accountConfigs = [record("cfg-e2b", { provider: "e2b", persistent: true })];
  instanceRow = PLATFORM_ROW;
  reservedProvider = "e2b";
  lookupError = undefined;
  alsoReserved = undefined;
  e2bKillMock.mockReset();
  claimSandboxInstanceMock.mockClear();
  deleteSandboxInstanceMock.mockClear();
  removeSandboxInstanceMock.mockClear();
});

it("takes the row for the id it read before the teardown, and drops the mirror only once the provider confirmed", async () => {
  // sbx-a fails through the config's and the platform's credentials alike.
  e2bKillMock.mockImplementation(async (sandboxId: string) => {
    if (sandboxId === "sbx-a") throw new Error("connection reset");
  });
  const released = await releaseExpiredSandboxes("acct-1", [
    { provider: "e2b", reservationKey: "key-a", externalId: "sbx-a" },
    { provider: "e2b", reservationKey: "key-b", externalId: "sbx-b" },
  ]);

  expect(released.map((r) => r.reservationKey)).toEqual(["key-b"]);
  // Only the sweeper's take carries the expiry condition; release's own delete is a no-op.
  expect(
    deleteSandboxInstanceMock.mock.calls.filter((c) => c[4] === true),
  ).toEqual([
    ["e2b", "key-a", "acct-1", "sbx-a", true],
    ["e2b", "key-b", "acct-1", "sbx-b", true],
  ]);
  expect(e2bKillMock.mock.calls.map((c) => c[0])).toEqual([
    "sbx-a",
    "sbx-a",
    "sbx-b",
  ]);
  // The mirror row keeps a failed teardown reachable for the next sweep.
  expect(removeSandboxInstanceMock.mock.calls).toEqual([
    ["acct-1", "key-b", "sbx-b"],
  ]);
  expect(claimSandboxInstanceMock.mock.calls).toEqual([
    ["e2b", "key-a", "sbx-a", "acct-1", undefined, {}],
  ]);
});

it("keeps a machine reserved for the sweeper when a run took its key during a failed teardown", async () => {
  e2bKillMock.mockImplementation(async () => {
    throw new Error("connection reset");
  });
  claimSandboxInstanceMock.mockImplementationOnce(async () => false);
  getSandboxExternalIdMock.mockImplementationOnce(async () => "sbx-new");
  const released = await releaseExpiredSandboxes("acct-1", [
    {
      provider: "e2b",
      reservationKey: "key-a",
      externalId: "sbx-a",
      ttlSeconds: 3600,
    },
  ]);

  expect(released).toEqual([]);
  expect(claimSandboxInstanceMock.mock.calls).toEqual([
    ["e2b", "key-a", "sbx-a", "acct-1", 3600, {}],
    ["e2b", "teardown:sbx-a", "sbx-a", "acct-1", 60, {}],
  ]);
  expect(removeSandboxInstanceMock).not.toHaveBeenCalled();
});

it("a machine left to the sweeper loses its mount session, which its new key cannot name", async () => {
  const revoke = spyOn(
    fileSystemMounts,
    "revokeSandboxTokens",
  ).mockResolvedValue();
  e2bKillMock.mockImplementation(async () => {
    throw new Error("connection reset");
  });
  claimSandboxInstanceMock.mockImplementationOnce(async () => false);
  try {
    await releaseExpiredSandboxes("acct-1", [
      {
        provider: "e2b",
        reservationKey: "fs-a",
        externalId: "sbx-a",
        ttlSeconds: 3600,
        mountRoot: "/data",
        mountSub: "session-a",
      },
    ]);

    // Handed back with it first, so a run that reconnects keeps the same session.
    expect(claimSandboxInstanceMock.mock.calls[0]).toEqual([
      "e2b",
      "fs-a",
      "sbx-a",
      "acct-1",
      3600,
      { mountRoot: "/data", mountSub: "session-a" },
    ]);
    expect(revoke.mock.calls).toEqual([["fs-a", "session-a"]]);
  } finally {
    revoke.mockRestore();
  }
});

it("a machine kept for unsaved writes goes back with its session and the time", async () => {
  const release = spyOn(
    E2BSandboxExecutor.prototype,
    "release",
  ).mockRejectedValue(new WorkspaceUnsavedError("the server is away", 1_000));
  const revoke = spyOn(
    fileSystemMounts,
    "revokeSandboxTokens",
  ).mockResolvedValue();
  const reservation = {
    provider: "e2b" as const,
    reservationKey: "fs-a",
    externalId: "sbx-a",
    ttlSeconds: 3600,
    mountRoot: "/data",
    mountSub: "session-a",
  };
  const mounts = {
    mountRoot: "/data",
    mountSub: "session-a",
    unsavedSince: 1_000,
  };
  try {
    await releaseExpiredSandboxes("acct-1", [reservation]);
    // Tried once: another credential would only drain the same mounts again.
    expect(release).toHaveBeenCalledTimes(1);
    expect(claimSandboxInstanceMock.mock.calls).toEqual([
      ["e2b", "fs-a", "sbx-a", "acct-1", 3600, mounts],
    ]);

    // Also when a run took the key meanwhile: only that key's sessions would be revoked.
    claimSandboxInstanceMock.mockImplementationOnce(async () => false);
    await releaseExpiredSandboxes("acct-1", [
      { ...reservation, unsavedSince: 1_000 },
    ]);
    expect(release.mock.calls[1]?.[0]).toMatchObject({
      accountId: "acct-1",
      unsavedSince: 1_000,
    });
    expect(claimSandboxInstanceMock.mock.calls.at(-1)).toEqual([
      "e2b",
      "teardown:sbx-a",
      "sbx-a",
      "acct-1",
      60,
      mounts,
    ]);
    expect(revoke).not.toHaveBeenCalled();
  } finally {
    release.mockRestore();
    revoke.mockRestore();
  }
});

it("an account or conversation delete never waits for writes it deletes", async () => {
  const release = spyOn(
    E2BSandboxExecutor.prototype,
    "release",
  ).mockResolvedValue();
  try {
    expect(await releaseReservedSandboxes("acct-1", ["key-live"])).toBe(1);
    expect(release.mock.calls[0]?.[0]).toMatchObject({ discard: true });
  } finally {
    release.mockRestore();
  }
});

it("adds no second reservation when a hand-back that threw had landed", async () => {
  e2bKillMock.mockImplementation(async () => {
    throw new Error("connection reset");
  });
  claimSandboxInstanceMock.mockImplementationOnce(async () => {
    throw new Error("socket hang up");
  });
  getSandboxExternalIdMock.mockImplementationOnce(async () => "sbx-a");
  await releaseExpiredSandboxes("acct-1", [
    { provider: "e2b", reservationKey: "key-a", externalId: "sbx-a" },
  ]);

  expect(claimSandboxInstanceMock.mock.calls.map((c) => c[1])).toEqual([
    "key-a",
  ]);
});

it("keeps a machine reserved for the sweeper when a released key's teardown fails", async () => {
  e2bKillMock.mockImplementation(async () => {
    throw new Error("connection reset");
  });
  const released = await releaseReservedSandboxes("acct-1", ["key-live"]);

  expect(released).toBe(0);
  expect(claimSandboxInstanceMock.mock.calls).toEqual([
    ["e2b", "teardown:sbx-live", "sbx-live", "acct-1", 60, {}],
  ]);
});

it("re-reserves a kept machine whose retried teardown fails again with the same short lifetime", async () => {
  e2bKillMock.mockImplementation(async () => {
    throw new Error("connection reset");
  });
  await releaseExpiredSandboxes("acct-1", [
    {
      provider: "e2b",
      reservationKey: "teardown:sbx-a",
      externalId: "sbx-a",
      ttlSeconds: 60,
    },
  ]);

  expect(claimSandboxInstanceMock.mock.calls).toEqual([
    ["e2b", "teardown:sbx-a", "sbx-a", "acct-1", 60, {}],
  ]);
});

it("leaves a machine alone when a run refreshed its reservation since the listing", async () => {
  deleteSandboxInstanceMock.mockImplementationOnce(async () => false);
  const released = await releaseExpiredSandboxes("acct-1", [
    { provider: "e2b", reservationKey: "key-a", externalId: "sbx-a" },
  ]);

  expect(released).toEqual([]);
  expect(e2bKillMock).not.toHaveBeenCalled();
  expect(removeSandboxInstanceMock).not.toHaveBeenCalled();
});

// Its stored files are the only copy: nothing but the workspace's delete may take them.
it("never sweeps the worker sandbox that holds a retired disk workspace's files", async () => {
  const old = workspaceNamespace("acct-1", "ws-old");
  const released = await releaseExpiredSandboxes(
    "acct-1",
    [old, `${old}/users/fs-a`].map((key) => ({
      provider: "worker" as const,
      reservationKey: key,
      externalId: "fp-p-old",
    })),
  );

  expect(released).toEqual([]);
  expect(deleteSandboxInstanceMock).not.toHaveBeenCalled();

  await releaseExpiredSandboxes("acct-1", [
    {
      provider: "worker",
      reservationKey: `${workspaceNamespace("acct-1", "ws-new")}@cfg`,
      externalId: "fp-p-new",
    },
  ]);
  expect(deleteSandboxInstanceMock).toHaveBeenCalled();
});

// The release follows the provider the reservation names, not the current config.
it("releases through a config that is no longer persistent", async () => {
  accountConfigs = [record("cfg-e2b", { provider: "e2b", persistent: false })];
  const released = await releaseExpiredSandboxes("acct-1", [
    { provider: "e2b", reservationKey: "key-a", externalId: "sbx-a" },
  ]);

  expect(released.map((r) => r.reservationKey)).toEqual(["key-a"]);
  expect(e2bKillMock.mock.calls.map((c) => c[0])).toEqual(["sbx-a"]);
});

it("falls back to the platform's credentials after a provider switch", async () => {
  accountConfigs = [
    record("cfg-e2b", { provider: "lambda", persistent: true }),
  ];
  const released = await releaseExpiredSandboxes("acct-1", [
    { provider: "e2b", reservationKey: "key-a", externalId: "sbx-a" },
  ]);

  expect(released.map((r) => r.reservationKey)).toEqual(["key-a"]);
  expect(e2bKillMock.mock.calls.map((c) => c[0])).toEqual(["sbx-a"]);
});

// A release reads a 404 as gone, so another account's credentials would drop live rows.
it("releases a tenant's machine only through the config that reserved it", async () => {
  instanceRow = { ownCredentials: true, sandboxConfigId: "cfg-mine" };
  accountConfigs = [
    record("cfg-other", { provider: "e2b", options: { apiKey: "key-other" } }),
    record("cfg-mine", { provider: "e2b", options: { apiKey: "key-mine" } }),
  ];
  const released = await releaseExpiredSandboxes("acct-1", [
    { provider: "e2b", reservationKey: "key-a", externalId: "sbx-a" },
  ]);

  expect(released.map((r) => r.reservationKey)).toEqual(["key-a"]);
  expect(e2bKillMock.mock.calls.map((c) => c[1]?.apiKey)).toEqual(["key-mine"]);
});

it("never tries the platform's credentials on a tenant's machine", async () => {
  instanceRow = { ownCredentials: true, sandboxConfigId: "cfg-e2b" };
  accountConfigs = [
    record("cfg-e2b", { provider: "lambda", persistent: true }),
  ];
  const released = await releaseExpiredSandboxes("acct-1", [
    { provider: "e2b", reservationKey: "key-a", externalId: "sbx-a" },
  ]);

  expect(released).toEqual([]);
  expect(e2bKillMock).not.toHaveBeenCalled();
  expect(claimSandboxInstanceMock.mock.calls).toEqual([
    ["e2b", "key-a", "sbx-a", "acct-1", undefined, {}],
  ]);
});

it("keeps to the account's configs when no instance row says whose machine it is", async () => {
  instanceRow = null;
  accountConfigs = [
    record("cfg-e2b", { provider: "lambda", persistent: true }),
  ];
  const released = await releaseExpiredSandboxes("acct-1", [
    { provider: "e2b", reservationKey: "key-a", externalId: "sbx-a" },
  ]);

  expect(released).toEqual([]);
  expect(e2bKillMock).not.toHaveBeenCalled();
});

it("releases a MicroVM through the platform's credentials with no instance row", async () => {
  instanceRow = null;
  reservedProvider = "lambda";
  accountConfigs = [];
  microvmSendMock.mockClear();
  const released = await releaseExpiredSandboxes("acct-1", [
    { provider: "lambda", reservationKey: "key-a", externalId: "mvm-a" },
  ]);

  expect(released.map((r) => r.reservationKey)).toEqual(["key-a"]);
  expect(
    microvmSendMock.mock.calls.map((c) => c[0].input.microvmIdentifier),
  ).toEqual(["mvm-a", "mvm-a"]);
});

// Account delete disables the account first, so Convex refuses the row take: tear down anyway.
it("tears down a live reservation when the row take is refused", async () => {
  deleteSandboxInstanceMock.mockImplementation(async (): Promise<boolean> => {
    throw new Error("Account is not active: acct-1");
  });

  const released = await releaseReservedSandboxes("acct-1", ["key-live"]);
  deleteSandboxInstanceMock.mockImplementation(
    async (): Promise<boolean> => true,
  );

  expect(released).toBe(1);
  expect(e2bKillMock.mock.calls.map((c) => c[0])).toEqual(["sbx-live"]);
  expect(removeSandboxInstanceMock.mock.calls).toEqual([
    ["acct-1", "key-live", "sbx-live"],
  ]);
});

// One row per key: either provider's machine may be the one it names.
it("removes the row for each machine it released under one key", async () => {
  alsoReserved = { provider: "lambda", externalId: "microvm-old" };

  const released = await releaseReservedSandboxes("acct-1", ["key-live"]);

  expect(released).toBe(2);
  expect(removeSandboxInstanceMock.mock.calls).toEqual([
    ["acct-1", "key-live", "microvm-old"],
    ["acct-1", "key-live", "sbx-live"],
  ]);
});

// A workdir executor refuses to construct with no node to reach.
it("hands the reservation back when the executor cannot be built", async () => {
  const workdirUrl = process.env.WORKDIR_URL;
  delete process.env.WORKDIR_URL;
  reservedProvider = "sandbox";
  accountConfigs = [];
  const released = await releaseExpiredSandboxes("acct-1", [
    { provider: "sandbox", reservationKey: "key-a", externalId: "sbx-a" },
  ]);
  if (workdirUrl !== undefined) process.env.WORKDIR_URL = workdirUrl;

  expect(released).toEqual([]);
  expect(claimSandboxInstanceMock.mock.calls).toEqual([
    ["sandbox", "key-a", "sbx-a", "acct-1", undefined, {}],
  ]);
});

it("keeps the reservation and the row when the reservation lookup fails", async () => {
  lookupError = new Error("convex unavailable");
  const released = await releaseReservedSandboxes("acct-1", ["key-live"]);

  expect(released).toBe(0);
  expect(e2bKillMock).not.toHaveBeenCalled();
  expect(deleteSandboxInstanceMock.mock.calls.map((c) => c[0])).not.toContain(
    "e2b",
  );
  expect(removeSandboxInstanceMock).not.toHaveBeenCalled();
});

it("keeps the row of a released key whose teardown failed and could not be re-reserved", async () => {
  e2bKillMock.mockImplementation(async () => {
    throw new Error("connection reset");
  });
  claimSandboxInstanceMock.mockImplementationOnce(async () => {
    throw new Error("socket hang up");
  });
  const released = await releaseReservedSandboxes("acct-1", ["key-live"]);

  expect(released).toBe(0);
  expect(removeSandboxInstanceMock).not.toHaveBeenCalled();
});

function record(
  sandboxId: string,
  config: SandboxConfigRecord["config"],
): SandboxConfigRecord {
  return {
    accountId: "acct-1",
    sandboxId: sandboxId,
    name: sandboxId,
    config: config,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
}
