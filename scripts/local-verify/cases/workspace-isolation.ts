import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { byeolDiskToken } from "../../../apps/core/src/harness/sandbox/byeol-mount.ts";
import { isolatedWorkspaceNamespace } from "../../../apps/core/src/shared/workspaces.ts";
import type { AccountWorkspace } from "../../../packages/broods/src/account.ts";
import { byeolDiskId } from "../../../packages/convex/model/byeol.ts";
import { workspaceNamespace } from "../../../packages/convex/model/workspaceRules.ts";
import type { AsyncStatus } from "../../../packages/broods/src/types.ts";
import {
  OK_AGENT,
  assertStep,
  runToTerminal,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";
import { adminClient, mountDisk, seenIn } from "./workspace-sharing.ts";

const AGENT_NOTE = "written in the agent's own folder\n";

export async function workspaceIsolation(
  context: VerifyContext,
): Promise<void> {
  const key = `isolation-${context.runId}`;
  const created = await context.measure(
    "create agent-isolated workspace",
    (): Promise<AccountWorkspace> =>
      context.account.createWorkspace({
        name: `${key}-agent`,
        config: { storage: { provider: "s3" }, isolation: "agent" },
      }),
  );
  const perAgent = await context.account.getWorkspace(created.workspaceId);
  assertStep(
    'isolation "agent" is stored as sent',
    perAgent?.config.isolation === "agent",
    JSON.stringify(perAgent),
  );
  // A raw request: the SDK type does not let a boolean through.
  const boolean = await fetch(`${context.edgeUrl}/v1/workspaces`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${context.accountSecret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: `${key}-boolean`,
      config: { storage: { provider: "s3" }, isolation: true },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  await boolean.body?.cancel();
  assertStep(
    "isolation true is refused",
    boolean.status === 400,
    `status ${boolean.status}`,
  );
  const { agentId } = await context.account.createAgent({
    name: key,
    config: {
      ...context.model,
      agent: OK_AGENT,
      workspaces: [
        { name: "scratch", workspaceId: created.workspaceId, sandbox: null },
      ],
    },
  });
  // Without a model key the run stops at the provider call, after namespace resolution.
  const status = await context.measure(
    "agent-isolated workspace run",
    (): Promise<AsyncStatus> =>
      runToTerminal(context, {
        agentId: agentId,
        conversationKey: key,
        eventId: key,
        text: "Say OK.",
      }),
  );
  assertStep(
    "a run on an agent-isolated workspace gets past namespace resolution",
    (status.status === "completed" || status.status === "failed") &&
      !(status.error ?? "").includes("Workspace isolation"),
    JSON.stringify(status),
  );

  await isolatedFolderListed(context, created.workspaceId, agentId);
  await mountPaths(context, key);
}

// Two workspaces at their own paths, one from a subdirectory: the config plane checks the
// paths, and a subdirectory's mount token reaches nothing above it.
async function mountPaths(context: VerifyContext, key: string): Promise<void> {
  const workspaces = await Promise.all(
    ["code", "team"].map((name) =>
      context.account.createWorkspace({ name: `${key}-${name}` }),
    ),
  );
  const [code, team] = workspaces;
  if (!code || !team) throw new Error("workspaces were not created");
  const { agentId } = await context.account.createAgent({
    name: `${key}-paths`,
    config: {
      ...context.model,
      agent: OK_AGENT,
      workspaces: [
        { name: "code", workspaceId: code.workspaceId, path: "/code" },
        {
          name: "team",
          workspaceId: team.workspaceId,
          path: "/data/team",
          subdirectory: "projects/alpha",
        },
      ],
    },
  });
  const stored = await context.account.getAgent(agentId);
  const overlap = await context.account
    .createAgent({
      name: `${key}-overlap`,
      config: {
        ...context.model,
        agent: OK_AGENT,
        workspaces: [
          { name: "code", workspaceId: code.workspaceId, path: "/data" },
          { name: "team", workspaceId: team.workspaceId, path: "/data/team" },
        ],
      },
    })
    .then(
      (): string => "created",
      (error: unknown): string => String(error),
    );
  const system = await context.account
    .createAgent({
      name: `${key}-etc`,
      config: {
        ...context.model,
        agent: OK_AGENT,
        workspaces: [
          { name: "code", workspaceId: code.workspaceId, path: "/etc/code" },
        ],
      },
    })
    .then(
      (): string => "created",
      (error: unknown): string => String(error),
    );
  assertStep(
    "two workspaces mount at their own paths, one from a subdirectory; overlapping and system paths are refused",
    JSON.stringify(stored?.config.workspaces?.map((ref) => ref.path)) ===
      JSON.stringify(["/code", "/data/team"]) &&
      stored?.config.workspaces?.[1]?.subdirectory === "projects/alpha" &&
      overlap.includes("overlaps /data") &&
      system.includes("must not be in /etc"),
    `${JSON.stringify(stored?.config.workspaces)} | ${overlap} | ${system}`,
  );

  const usage = spawnSync(context.byeol.bin, ["token"], {
    encoding: "utf8",
    env: { ...process.env, BYEOL_TOKEN_SECRET: "x" },
  });
  if (!`${usage.stdout}${usage.stderr}`.includes("root=")) {
    console.log(
      "  skip a subdirectory mount seeing only its directory: this Byeol has no confined tokens (BS-13) yet",
    );

    return;
  }
  const { accountId } = await context.account.getAccount();
  await context.account.writeWorkspaceFile(
    team.workspaceId,
    "projects/alpha/in.txt",
    "inside\n",
  );
  await context.account.writeWorkspaceFile(
    team.workspaceId,
    "outside.txt",
    "outside\n",
  );
  const disk = await byeolDiskId(
    await workspaceNamespace(accountId, team.workspaceId),
  );
  const scratch = mkdtempSync(join(tmpdir(), "broods-subdir-"));
  const mountPath = join(scratch, "mount");
  try {
    const mount = mountDisk(
      context.byeol,
      disk,
      mountPath,
      undefined,
      "/projects/alpha",
    );
    const seen = mount.ok ? readdirSync(mountPath).sort() : [];
    assertStep(
      "a subdirectory's mount sees that directory as its root and nothing above it",
      mount.ok && JSON.stringify(seen) === JSON.stringify(["in.txt"]),
      `${mount.detail} ${JSON.stringify(seen)}`,
    );
  } finally {
    unmountWorkspace(mountPath);
    rmSync(scratch, { recursive: true, force: true });
  }
}

// The agent's own disk is made as core makes it, labelled with its folder, and written on a
// mount as its shell would; the files API then lists and reads it at that folder.
async function isolatedFolderListed(
  context: VerifyContext,
  workspaceId: string,
  agentId: string,
): Promise<void> {
  const { accountId } = await context.account.getAccount();
  const base = await workspaceNamespace(accountId, workspaceId);
  const namespace = isolatedWorkspaceNamespace(base, "agent", {
    agentId: agentId,
  });
  const folder = namespace.slice(base.length + 1);
  const env = {
    BYEOL_URL: context.byeol.url,
    BYEOL_ADMIN_SECRET: context.byeol.adminSecret,
    BYEOL_TOKEN_SECRET: context.byeol.tokenSecret,
  };
  const saved = Object.fromEntries(
    Object.keys(env).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, env);
  const scratch = mkdtempSync(join(tmpdir(), "broods-isolated-"));
  const mountPath = join(scratch, "mount");
  try {
    const { disk } = await byeolDiskToken(undefined, namespace, 60, {
      aud: "mount",
    });
    const mount = mountDisk(context.byeol, disk, mountPath);
    writeFileSync(join(mountPath, "note.txt"), AGENT_NOTE);
    const shippedMs = await seenIn(
      async () =>
        (await adminClient(context.byeol).read(disk, "note.txt")) ===
        AGENT_NOTE,
    );
    const listed = (await context.account.listWorkspaceFiles(workspaceId)).map(
      (file): string => `${file.path}${file.isFolder ? "/" : ""}`,
    );
    const url = await context.account.getWorkspaceFileUrl(
      workspaceId,
      `${folder}/note.txt`,
    );
    const read = url ? await (await fetch(url)).text() : "";
    assertStep(
      `a file an agent writes in its isolated folder lists and reads through the files API at ${folder}/ (shipped in ${shippedMs} ms)`,
      mount.ok &&
        shippedMs >= 0 &&
        listed.includes(`${folder}/`) &&
        listed.includes(`${folder}/note.txt`) &&
        read === AGENT_NOTE,
      JSON.stringify({ mount: mount.detail, listed: listed, read: read }),
    );
  } finally {
    unmountWorkspace(mountPath);
    rmSync(scratch, { recursive: true, force: true });
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
}
