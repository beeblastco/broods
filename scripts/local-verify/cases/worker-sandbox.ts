import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteFs } from "../../../apps/cloudflare-worker/src/remote-fs.ts";
import { mintFileSystemToken } from "../../../apps/core/src/harness/sandbox/file-system-mount.ts";
import type { SandboxConfig } from "../../../packages/broods/src/contracts.ts";
import {
  FileSystemChangedError,
  FileSystemDisk,
} from "../../../packages/convex/model/file-system.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import { signUserToken } from "../../../packages/broods/src/user-token.ts";
import { USER_TOKEN_HEADER } from "../../../packages/convex/model/userToken.ts";
import { workspaceNamespace } from "../../../packages/convex/model/workspaceRules.ts";
import {
  MODEL_KEY_HINT,
  OK_AGENT,
  assertStep,
  persistentSandboxKeepsFile,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";
import {
  adminClient,
  fileSystemMountTable,
  mountDisk,
  readText,
  seenIn,
} from "./workspace-sharing.ts";

const SEEDED = "seeded by a just-bash command\n";
const EDGE_CALLS = 400;
const FROM_MOUNT = "written on a file-system mount\n";

// CLOUDFLARE_WORKER_URL on core: a deployed Worker, or `wrangler dev` in apps/cloudflare-worker
// with WORKER_API_KEY = core's CLOUDFLARE_WORKER_API_KEY.
export async function workerSandbox(context: VerifyContext): Promise<void> {
  const key = `worker-${context.runId}`;
  const refused: SandboxConfig[] = [
    {
      provider: "worker",
      network: { mode: "restricted", allowDomains: ["pypi.org"] },
    },
    { provider: "worker", timeout: 120 },
  ];
  const refusals = await Promise.all(
    refused.map((config, index): Promise<string> =>
      context.account
        .createSandbox({ name: `${key}-refused-${index}`, config: config })
        .then(
          (): string => "created",
          (error: unknown): string => String(error),
        ),
    ),
  );
  assertStep(
    "a worker sandbox refuses restricted egress and a long timeout",
    refusals[0]!.includes("deny-all or allow-all") &&
      refusals[1]!.includes("config.timeout"),
    refusals.join("\n"),
  );
  const sandbox = await context.account.createSandbox({
    name: key,
    config: {
      provider: "worker",
      persistent: true,
      permissionMode: "bypass",
      network: { mode: "deny-all" },
    },
  });
  assertStep(
    "a persistent worker sandbox is stored",
    sandbox.config.provider === "worker" && sandbox.config.persistent === true,
    JSON.stringify(sandbox),
  );

  await appendsThroughCore(context);
  await fileCallsPassTheEdgeLimits(context);
  if (!process.env.CLOUDFLARE_WORKER_URL) {
    console.log(
      "  skip a V8 Worker's workspace (set CLOUDFLARE_WORKER_URL and CLOUDFLARE_WORKER_API_KEY)",
    );
    return;
  }
  await workerWorkspace(context);
  if (!context.hasModelKey) {
    console.log(
      `  skip agent on a V8 Worker (set CLOUDFLARE_WORKER_URL and ${MODEL_KEY_HINT})`,
    );
    return;
  }
  await persistentSandboxKeepsFile(context, {
    key: key,
    label: "worker",
    path: "/workspace/marker",
    sandboxId: sandbox.sandboxId,
  });
}

// A cluster's edge allows an address 20 calls a second in a burst of 200, and every Worker comes
// from the same few: one command reading a folder of files must still get all of them.
async function fileCallsPassTheEdgeLimits(
  context: VerifyContext,
): Promise<void> {
  const id = `verify-limits-${context.runId}`;
  const admin = new FileSystemDisk(
    { url: context.fileSystem.url, bearer: context.fileSystem.adminSecret },
    id,
  );
  await admin.create();
  const edge = await context.startLimitedEdge();
  try {
    await admin.write("a.txt", "a\n");
    const { accountId } = await context.account.getAccount();
    const now = Math.floor(Date.now() / 1000);
    const files = new FileSystemDisk(
      {
        url: `${edge.url}/v1/file-system`,
        bearer: mintFileSystemToken(context.fileSystem.tokenSecret, {
          disk: id,
          iat: now,
          exp: now + 60,
          write: true,
          aud: "files",
          account: accountId,
        }),
      },
      id,
    );
    const statuses = await Promise.all(
      Array.from({ length: EDGE_CALLS }, () =>
        fetch(`${edge.url}/v1/account`, {
          headers: { Authorization: `Bearer ${context.accountSecret}` },
        }).then((response) => response.status),
      ),
    );
    const reads = await Promise.all(
      Array.from({ length: EDGE_CALLS }, () =>
        files.read("a.txt").then(
          (bytes): string => new TextDecoder().decode(bytes ?? undefined),
          (error: unknown): string => String(error),
        ),
      ),
    );
    const failed = reads.filter((read) => read !== "a\n");
    assertStep(
      `${EDGE_CALLS} file calls at once pass an edge that refuses as many calls to another route`,
      statuses.includes(429) && failed.length === 0,
      JSON.stringify({
        limited: statuses.filter((status) => status === 429).length,
        failed: failed.slice(0, 3),
      }),
    );
  } finally {
    edge.stop();
    await admin.destroy({ purge: true });
  }
}

// The conversation files route runs its shell in the worker sandbox, so it drives just-bash on
// the user's workspace disk with no model; a real file-system mount of that disk trades files with
// it.
async function workerWorkspace(context: VerifyContext): Promise<void> {
  const name = `worker-ws-${context.runId}`;
  const sync = new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: context.accountSecret,
  });
  const deployed = await sync.putManifest(
    {
      version: 1,
      project: name,
      stage: "development",
      resources: [
        {
          kind: "sandbox",
          name: name,
          config: {
            provider: "worker",
            permissionMode: "bypass",
            network: { mode: "deny-all" },
          },
        },
        { kind: "workspace", name: "shared", config: {} },
        {
          kind: "agent",
          name: "coder",
          config: {
            ...context.model,
            agent: OK_AGENT,
            publicAccess: true,
            sandboxes: [name],
            workspaces: [{ name: "shared", workspaceId: "shared" }],
          },
        },
      ],
    },
    true,
  );
  const { deployment } = deployed;
  const admin = adminClient(context.fileSystem);
  const known = await admin.disks();
  const rotated = await sync.rotateUserTokenSecret(name, "development");
  const filesUrl = `${context.edgeUrl}/v1/projects/${deployment?.projectSlug}/stages/${deployment?.stageSlug}/agents/${deployment?.endpointId}/files?agentId=${deployed.ids.agents.coder}&conversationKey=chat`;
  const files = async (body?: unknown): Promise<string> => {
    const response = await fetch(filesUrl, {
      method: body ? "PUT" : "GET",
      headers: {
        Authorization: `Bearer ${deployment?.apiKey}`,
        "Content-Type": "application/json",
        [USER_TOKEN_HEADER]: await signUserToken({
          userId: "alice",
          secret: rotated?.secret ?? "",
        }),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

    return `${response.status} ${await response.text()}`;
  };

  const put = await context.measure("write through the worker", () =>
    files({ files: [{ path: "src/main.ts", contentBase64: btoa(SEEDED) }] }),
  );
  const { accountId } = await context.account.getAccount();
  const disk = await workspaceNamespace(
    accountId,
    deployed.ids.workspaces.shared ?? "",
  );
  const userDisk =
    (await admin.disks()).find(
      (id) => !known.includes(id) && id.startsWith(`${disk}-`),
    ) ?? "";
  const onServer = await admin.read(userDisk, "src/main.ts");
  assertStep(
    "a just-bash command in a worker sandbox with no internet writes the workspace's file system disk",
    put.startsWith("200") && onServer === SEEDED,
    JSON.stringify({ put: put, userDisk: userDisk, onServer: onServer }),
  );

  const scratch = mkdtempSync(join(tmpdir(), "broods-worker-ws-"));
  const mountPath = join(scratch, "mount");
  try {
    const mount = mountDisk(context.fileSystem, userDisk, mountPath);
    const seenOnMount = readText(join(mountPath, "src/main.ts"));
    writeFileSync(join(mountPath, "from-mount.txt"), FROM_MOUNT);
    let listed = "";
    const workerSeesMs = await seenIn(async (): Promise<boolean> => {
      listed = await files();

      return listed.includes(btoa(FROM_MOUNT));
    });
    await files({
      files: [{ path: "replaced.txt", contentBase64: btoa(SEEDED) }],
    });
    const mountSeesMs = await seenIn(
      async (): Promise<boolean> =>
        readText(join(mountPath, "replaced.txt")) === SEEDED &&
        readText(join(mountPath, "from-mount.txt")) === null,
    );
    assertStep(
      `a file-system mount and the worker see each other's files: ${workerSeesMs} ms to the worker, ${mountSeesMs} ms to the mount`,
      mount.ok &&
        seenOnMount === SEEDED &&
        workerSeesMs >= 0 &&
        mountSeesMs >= 0,
      JSON.stringify({
        mount: mount.detail,
        seenOnMount: seenOnMount,
        listed: listed.slice(0, 300),
      }),
    );
  } finally {
    unmountWorkspace(mountPath);
    rmSync(scratch, { recursive: true, force: true });
  }
  const left = fileSystemMountTable().filter((line) =>
    line.includes(mountPath),
  );
  assertStep(
    "no worker workspace mount is left behind",
    left.length === 0,
    left.join("\n"),
  );
}

// What the Worker's host does, run here: the Worker's disk over core's /v1/file-system with a files
// token, against the stack's real file server. Two commands append to one file a beat apart.
async function appendsThroughCore(context: VerifyContext): Promise<void> {
  const id = `verify-append-${context.runId}`;
  const admin = new FileSystemDisk(
    { url: context.fileSystem.url, bearer: context.fileSystem.adminSecret },
    id,
  );
  await admin.create();
  try {
    await admin.write("log.txt", "base\n");
    const { accountId } = await context.account.getAccount();
    const token = (aud: "files" | "mount"): string =>
      mintFileSystemToken(context.fileSystem.tokenSecret, {
        disk: id,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 60,
        write: true,
        aud: aud,
        account: accountId,
      });
    const throughCore = (bearer: string): FileSystemDisk =>
      new FileSystemDisk(
        { url: `${context.edgeUrl}/v1/file-system`, bearer: bearer },
        id,
      );
    const a = await RemoteFs.open(throughCore(token("files")));
    const b = await RemoteFs.open(throughCore(token("files")));
    const readFirst = await a.readFile("/log.txt");
    await b.appendFile("/log.txt", "B\n");
    await a.appendFile("/log.txt", "A\n");
    await a.chmod("/log.txt", 0o755);
    const [entry] = await admin.entries("");
    const final = new TextDecoder().decode(
      (await admin.read("log.txt")) ?? undefined,
    );
    const mountToken = await throughCore(token("mount"))
      .entries("")
      .then(
        (): string => "accepted",
        (error: unknown): string => String(error),
      );
    assertStep(
      "two worker commands appending to one file through core keep both lines, and chmod keeps the bytes",
      readFirst === "base\n" &&
        final === "base\nB\nA\n" &&
        entry?.executable === true &&
        mountToken.includes("401"),
      JSON.stringify({ final: final, entry: entry, mountToken: mountToken }),
    );

    // Another sandbox adds a file after this command listed the folder empty.
    await admin.write("d/.keep", "");
    await admin.unlink("d/.keep");
    const c = await RemoteFs.open(throughCore(token("files")));
    const listedEmpty = (await c.readdir("/d")).length === 0;
    await admin.write("d/late.txt", "theirs\n");
    const rmdir = await c.rm("/d").then(
      (): string => "removed",
      (error: unknown): string => String(error),
    );
    const late = await admin.read("d/late.txt");
    await c.writeFile("/log.txt", "rewritten\n");
    const kept = (await admin.entries("")).find(
      (file) => file.path === "log.txt",
    );
    assertStep(
      "rmdir through core refuses a folder another writer filled after it listed it, and a rewrite keeps the file's mode",
      listedEmpty &&
        rmdir.includes("ENOTEMPTY") &&
        late !== null &&
        new TextDecoder().decode(late) === "theirs\n" &&
        kept?.executable === true,
      JSON.stringify({ rmdir: rmdir, late: late !== null, kept: kept }),
    );

    // The edit tool's rule: a write names the version it read and loses to a write in between.
    const files = throughCore(token("files"));
    const read = await files.readVersioned("log.txt");
    await admin.write("log.txt", "theirs\n", { mode: "keep" });
    const stale = await files
      .write("log.txt", "mine\n", {
        mode: "keep",
        ifVersion: read?.version ?? "",
      })
      .then(
        (): string => "written",
        (error: unknown): string =>
          error instanceof FileSystemChangedError ? "changed" : String(error),
      );
    const fresh = await files.readVersioned("log.txt");
    await files.write("log.txt", "mine\n", {
      mode: "keep",
      ifVersion: fresh?.version ?? "",
    });
    assertStep(
      "a write naming the version it read is refused once another writer changed the file, and goes through on the new version",
      Boolean(read?.version) &&
        stale === "changed" &&
        fresh?.version !== read?.version &&
        new TextDecoder().decode((await admin.read("log.txt")) ?? undefined) ===
          "mine\n",
      JSON.stringify({
        read: read?.version,
        stale: stale,
        fresh: fresh?.version,
      }),
    );
  } finally {
    await admin.destroy();
  }
}
