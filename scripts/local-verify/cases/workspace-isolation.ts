import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fileSystemDiskToken } from "../../../apps/core/src/harness/sandbox/file-system-mount.ts";
import { isolatedWorkspaceNamespace } from "../../../apps/core/src/shared/workspaces.ts";
import type { AccountWorkspace } from "../../../packages/broods/src/account.ts";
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
        description: "Cleared below",
        config: { storage: { provider: "s3" }, isolation: "agent" },
      }),
  );
  const perAgent = await context.account.getWorkspace(created.workspaceId);
  assertStep(
    'isolation "agent" is stored as sent',
    perAgent?.config.isolation === "agent",
    JSON.stringify(perAgent),
  );
  const cleared = await context.account.updateWorkspace(created.workspaceId, {
    description: null,
  });
  assertStep(
    "a null description clears the stored one",
    perAgent?.description === "Cleared below" &&
      cleared !== null &&
      cleared.description === undefined,
    JSON.stringify(cleared),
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
    FILE_SYSTEM_URL: context.fileSystem.url,
    FILE_SYSTEM_ADMIN_SECRET: context.fileSystem.adminSecret,
    FILE_SYSTEM_TOKEN_SECRET: context.fileSystem.tokenSecret,
  };
  const saved = Object.fromEntries(
    Object.keys(env).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, env);
  const scratch = mkdtempSync(join(tmpdir(), "broods-isolated-"));
  const mountPath = join(scratch, "mount");
  try {
    const { disk } = await fileSystemDiskToken(undefined, namespace, 60, {
      aud: "mount",
    });
    const mount = mountDisk(context.fileSystem, disk, mountPath);
    writeFileSync(join(mountPath, "note.txt"), AGENT_NOTE);
    const shippedMs = await seenIn(
      async () =>
        (await adminClient(context.fileSystem).read(disk, "note.txt")) ===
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
