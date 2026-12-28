import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import { signUserToken } from "../../../packages/broods/src/user-token.ts";
import { USER_TOKEN_HEADER } from "../../../packages/convex/model/userToken.ts";
import {
  OK_AGENT,
  assertStep,
  connectMachine,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";

const MACHINE_MOUNTS = join(homedir(), ".broods", "workspaces");

// Each user's folder is its own file system disk, mounted on a machine sandbox in this process.
export async function conversationFiles(context: VerifyContext): Promise<void> {
  const project = `files-${context.runId}`;
  const sync = new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: context.accountSecret,
  });
  const deployed = await sync.putManifest(
    {
      version: 1,
      project: project,
      stage: "development",
      resources: [
        {
          kind: "sandbox",
          name: project,
          config: {
            provider: "machine",
            permissionMode: "bypass",
            network: { mode: "allow-all" },
          },
        },
        { kind: "workspace", name: "project", config: {} },
        {
          kind: "agent",
          name: "coder",
          config: {
            ...context.model,
            agent: OK_AGENT,
            publicAccess: true,
            sandboxes: [project],
            workspaces: [{ name: "project", workspaceId: "project" }],
          },
        },
      ],
    },
    true,
  );
  const agentId = deployed.ids.agents.coder;
  const { deployment } = deployed;
  if (!deployment || !agentId)
    throw new Error("the manifest deployed no agent");
  const rotated = await sync.rotateUserTokenSecret(project, "development");
  const tokenFor = (userId: string): Promise<string> =>
    signUserToken({ userId: userId, secret: rotated?.secret ?? "" });
  const url = `${context.edgeUrl}/v1/projects/${deployment.projectSlug}/stages/${deployment.stageSlug}/agents/${deployment.endpointId}/files?agentId=${agentId}&conversationKey=chat`;
  const call = async (
    method: string,
    userId: string | null,
    body?: unknown,
  ): Promise<{ status: number; body: { files?: unknown } }> => {
    const response = await fetch(url, {
      method: method,
      headers: {
        Authorization: `Bearer ${deployment.apiKey}`,
        "Content-Type": "application/json",
        ...(userId ? { [USER_TOKEN_HEADER]: await tokenFor(userId) } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

    return {
      status: response.status,
      body: (await response.json()) as { files?: unknown },
    };
  };
  const seed = {
    files: [
      { path: "broods/index.ts", contentBase64: btoa("export {};\n") },
      { path: "package.json", contentBase64: btoa("{}\n") },
    ],
  };

  const before = new Set(mountsUnder(MACHINE_MOUNTS));
  const path = process.env.PATH;
  // The daemon runs in this process, so its shell finds `file-system` where the stack's binary is.
  process.env.PATH = `${dirname(context.fileSystem.bin)}:${path}`;
  const machine = await connectMachine(context, {
    computer: false,
    name: project,
    sandboxId: deployed.ids.sandboxes[project],
  });
  let put: Awaited<ReturnType<typeof call>>;
  let read: Awaited<ReturnType<typeof call>>;
  let other: Awaited<ReturnType<typeof call>>;
  let anonymous: Awaited<ReturnType<typeof call>>;
  try {
    put = await context.measure("seed a conversation folder", () =>
      call("PUT", "alice", seed),
    );
    read = await context.measure("read it back", () => call("GET", "alice"));
    other = await call("GET", "bob");
    anonymous = await call("GET", null);
  } finally {
    process.env.PATH = path;
    await machine.stop();
    for (const mount of mountsUnder(MACHINE_MOUNTS))
      if (!before.has(mount)) unmountWorkspace(mount);
  }
  assertStep(
    "a user seeds and reads back only their own conversation's folder",
    put.status === 200 &&
      JSON.stringify(read.body.files) === JSON.stringify(seed.files) &&
      JSON.stringify(other.body.files) === "[]" &&
      anonymous.status === 403,
    JSON.stringify({
      put: put,
      read: read,
      other: other,
      anonymous: anonymous,
    }),
  );
}

function mountsUnder(root: string): string[] {
  return spawnSync("mount", [], { encoding: "utf8" })
    .stdout.split("\n")
    .map((line) => line.split(" on ")[1]?.split(" type ")[0] ?? "")
    .filter((mount) => mount.startsWith(`${root}/`));
}
