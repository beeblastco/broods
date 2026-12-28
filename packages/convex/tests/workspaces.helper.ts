import type { convexTest } from "convex-test";
import { vi } from "vitest";
import {
  fakeFileSystemServer,
  type FakeFileSystemServer,
} from "../../../apps/core/tests/helpers/fake-file-system";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { sha256Hex } from "../model/accountSecrets";
import { workspaceNamespace } from "../model/workspaceRules";

export const SECRET = "bask_workspace-disks";

export type T = ReturnType<typeof convexTest>;

export interface Seeded {
  accountId: Id<"accounts">;
  projectId: Id<"projects">;
  stageId: Id<"stages">;
  otherStageId: Id<"stages">;
  workspaceId: Id<"workspaceConfigs">;
  disk: string;
}

export function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Calls the config API, as the account itself unless `bearer` is another's. */
export async function call(
  t: T,
  method: string,
  path: string,
  body?: unknown,
  bearer: string = SECRET,
): Promise<{ status: number; body: unknown }> {
  const response = await t.fetch(path, {
    method: method,
    headers: {
      Authorization: `Bearer ${bearer}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  return { status: response.status, body: await response.json() };
}

/** Runs every pass of the deletes so far, the clock still while one is under way. */
export async function everyPass(t: T): Promise<void> {
  for (let pass = 0; pass < 8; pass++) {
    vi.advanceTimersByTime(2 * 60 * 60 * 1000);
    await t.finishInProgressScheduledFunctions();
  }
}

export function fork(seeded: Seeded): string {
  return `/v1/workspaces/${seeded.workspaceId}/checkpoints/v1/fork`;
}

/** One workspace in a stage, with checkpoint `v1` of the one file it holds. */
export async function seedWorkspace(
  t: T,
  fileSystem: FakeFileSystemServer,
): Promise<Seeded> {
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "disks",
      slug: "disks",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: now,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "disks",
      secretHash: await sha256Hex(SECRET),
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    const projectId = await ctx.db.insert("projects", {
      authId: "auth_owner",
      orgId: orgId,
      name: "app",
      slug: "app",
      updatedAt: now,
    });
    const stage = (name: string, kind: "development" | "production") =>
      ctx.db.insert("stages", {
        authId: "auth_owner",
        projectId: projectId,
        name: name,
        kind: kind,
        isDefault: kind === "development",
        updatedAt: now,
      });

    return {
      accountId: accountId,
      projectId: projectId,
      stageId: await stage("Development", "development"),
      otherStageId: await stage("Production", "production"),
    };
  });
  const workspaceId = await t.mutation(internal.workspace.configs.create, {
    accountId: ids.accountId,
    name: "docs",
    config: {},
    projectId: ids.projectId,
    stageId: ids.stageId,
  });
  const disk = await workspaceNamespace(ids.accountId, workspaceId);
  const kept = new Map([["kept.txt", bytes("kept")]]);
  fileSystem.disks.set(disk, kept);
  fileSystem.settings.set(disk, {
    snapshots: new Map([["v1", new Map(kept)]]),
    revokedSubs: [],
  });

  return { ...ids, workspaceId: workspaceId, disk: disk };
}

/** Puts an in-memory file server behind every `fetch` of the test. */
export function stubFileSystem(): FakeFileSystemServer {
  const fileSystem = fakeFileSystemServer();
  vi.stubEnv("FILE_SYSTEM_URL", "http://file-system.test");
  vi.stubEnv(
    "FILE_SYSTEM_ADMIN_SECRET",
    "admin-secret-0123456789abcdef0123456789",
  );
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  vi.stubEnv("SERVICE_AUTH_SECRET", "test-service-secret");
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    fileSystem.handle(new Request(url, init)),
  );

  return fileSystem;
}
