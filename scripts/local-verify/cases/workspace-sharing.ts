import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { mintFileSystemToken } from "../../../apps/core/src/harness/sandbox/file-system-mount.ts";
import {
  endSessions,
  type SandboxSessions,
  type WorkspaceNotice,
} from "../../../apps/core/src/harness/sandbox/file-system-session.ts";
import { editScript } from "../../../apps/core/src/harness/tools/edit.tool.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import type { AsyncStatus } from "../../../packages/broods/src/types.ts";
import { signUserToken } from "../../../packages/broods/src/user-token.ts";
import { FileSystemDisk } from "../../../packages/convex/model/fileSystem.ts";
import { WORKSPACE_SANDBOX_HINT } from "../../../packages/convex/model/sandboxProviders.ts";
import { USER_TOKEN_HEADER } from "../../../packages/convex/model/userToken.ts";
import { workspaceNamespace } from "../../../packages/convex/model/workspaceRules.ts";
import {
  MODEL_KEY_HINT,
  OK_AGENT,
  assertStep,
  connectMachine,
  pollUntil,
  runToTerminal,
  sandboxFileSystemEnv,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";

const UPLOADED = "hello from the files api\n";
const SEEDED = "export const seeded = true;\n";
const LIVE = "uploaded while mounted\n";
const FROM_MOUNT = "written through the mount\n";
const MACHINE_MOUNTS = join(homedir(), ".broods", "workspaces");
const SEEN_WITHIN_MS = 5_000;
const RACING_EDITS = 6;
const API_RACE_EDITS = 40;
const MOUNT_TIMEOUT_MS = 40_000;

type FileSystem = VerifyContext["fileSystem"];

// #64: a workspace is one file system disk, so every mount of it and the files API share one view.
// Needs FUSE on this host; the stack's file server binary also serves as the client.
export async function workspaceSharing(context: VerifyContext): Promise<void> {
  const name = `share-${context.runId}`;
  const fileSystem = context.fileSystem;
  const sync = new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: context.accountSecret,
  });
  const manifest = (
    project: string,
    provider: "machine" | "e2b",
  ): Parameters<BroodsSyncClient["putManifest"]>[0] => ({
    version: 1,
    project: project,
    stage: "development",
    resources: [
      {
        kind: "sandbox",
        name: name,
        config: {
          provider: provider,
          permissionMode: "bypass",
          network: { mode: "allow-all" },
        },
      },
      { kind: "workspace", name: "shared", config: {} },
      {
        kind: "agent",
        name: "coder",
        config: {
          ...context.model,
          agent: context.hasModelKey
            ? {
                system:
                  "Use the bash tool to run exactly this command: `cat notes/hello.txt > agent.txt && echo from-the-agent >> agent.txt`. Then reply with the single word done.",
              }
            : OK_AGENT,
          publicAccess: true,
          sandboxes: [name],
          workspaces: [{ name: "shared", workspaceId: "shared" }],
        },
      },
    ],
  });

  const refused = await sync
    .putManifest(manifest(`${name}-e2b`, "e2b"), true)
    .then(
      (): string => "e2b accepted",
      (error: unknown): string => String(error),
    );
  assertStep(
    "a workspace on an e2b sandbox is refused with the hint",
    refused.includes(WORKSPACE_SANDBOX_HINT),
    refused,
  );

  const deployed = await sync.putManifest(manifest(name, "machine"), true);
  const { deployment } = deployed;
  const agentId = deployed.ids.agents.coder ?? "";
  const workspaceId = deployed.ids.workspaces.shared ?? "";
  const { accountId } = await context.account.getAccount();
  const disk = await workspaceNamespace(accountId, workspaceId);
  const admin = adminClient(fileSystem);
  const download = async (path: string): Promise<string> => {
    const url = await context.account.getWorkspaceFileUrl(workspaceId, path);
    // Only the API's address serves links in a real deployment; here the config plane does too.
    if (url && !url.startsWith(`${context.edgeUrl}/v1/downloads/`))
      return `the link is not on the API's address: ${new URL(url).origin}`;

    return url ? await (await fetch(url)).text() : "";
  };
  const listed = async (): Promise<string[]> =>
    (await context.account.listWorkspaceFiles(workspaceId)).map(
      (file): string => `${file.path}${file.isFolder ? "/" : ""}`,
    );

  await context.measure("upload to a workspace", () =>
    context.account.uploadWorkspaceFile(workspaceId, {
      path: "notes/hello.txt",
      contentBase64: btoa(UPLOADED),
    }),
  );
  const first = await listed();
  const read = await context.measure("download it back", () =>
    download("notes/hello.txt"),
  );
  const onDisk = await admin.read(disk, "notes/hello.txt");
  assertStep(
    `a workspace with no storage config is file system disk ${disk}: an upload lists, downloads and sits on it`,
    first.includes("notes/") &&
      first.includes("notes/hello.txt") &&
      read === UPLOADED &&
      onDisk === UPLOADED,
    JSON.stringify({ listed: first, read: read, onDisk: onDisk }),
  );

  const renamed = await context.account.renameWorkspaceFile(
    workspaceId,
    "notes/hello.txt",
    "notes/moved.txt",
  );
  const afterRename = await listed();
  await context.account.uploadWorkspaceFile(workspaceId, {
    path: "notes/taken.txt",
    contentBase64: btoa("taken"),
  });
  const refusals = await Promise.all(
    ["notes/taken.txt", "notes", "notes/taken.txt/below.txt"].map((newPath) =>
      context.account
        .renameWorkspaceFile(workspaceId, "notes/moved.txt", newPath)
        .then(String, String),
    ),
  );
  assertStep(
    "a files API rename to a taken name is refused and changes nothing",
    refusals.every((refusal) => refusal.includes("already exists")) &&
      (await admin.read(disk, "notes/moved.txt")) === UPLOADED &&
      (await admin.read(disk, "notes/taken.txt")) === "taken",
    JSON.stringify(refusals),
  );
  await context.account.deleteWorkspaceFile(workspaceId, "notes/taken.txt");
  const deleted = await context.account.deleteWorkspaceFile(
    workspaceId,
    "notes/moved.txt",
  );
  const afterDelete = await listed();
  assertStep(
    "a files API rename and delete apply on the disk",
    renamed === 1 &&
      afterRename.includes("notes/moved.txt") &&
      !afterRename.includes("notes/hello.txt") &&
      deleted === 1 &&
      !afterDelete.includes("notes/moved.txt") &&
      (await admin.read(disk, "notes/moved.txt")) === null,
    JSON.stringify({ afterRename: afterRename, afterDelete: afterDelete }),
  );
  await context.account.uploadWorkspaceFile(workspaceId, {
    path: "notes/hello.txt",
    contentBase64: btoa(UPLOADED),
  });

  const known = await admin.disks();
  const scratch = mkdtempSync(join(tmpdir(), "broods-share-"));
  const mounts: string[] = [];
  let userDisk = "";
  const path = process.env.PATH;
  // The daemon runs in this process, so its shell finds `file-system` where the stack's binary is.
  process.env.PATH = `${dirname(fileSystem.bin)}:${path}`;
  const machine = await connectMachine(context, {
    computer: false,
    name: name,
    sandboxId: deployed.ids.sandboxes[name],
  });
  try {
    const rotated = await sync.rotateUserTokenSecret(name, "development");
    const filesUrl = `${context.edgeUrl}/v1/projects/${deployment?.projectSlug}/stages/${deployment?.stageSlug}/agents/${deployment?.endpointId}/files?agentId=${agentId}&conversationKey=chat`;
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
    const seed = {
      files: [{ path: "src/main.ts", contentBase64: btoa(SEEDED) }],
    };
    const put = await context.measure("write through the machine", () =>
      files(seed),
    );
    const back = await context.measure("read through the machine", () =>
      files(),
    );
    userDisk =
      (await admin.disks()).find(
        (id) => !known.includes(id) && id.startsWith(`${disk}-`),
      ) ?? "";
    const machineMount = join(MACHINE_MOUNTS, userDisk);
    mounts.push(machineMount);
    // The mount sends its writes to the file server a moment after the command ends.
    const onServer = await pollUntil(
      { initialIntervalMs: 100, maxIntervalMs: 500, timeoutMs: 10_000 },
      async (): Promise<true | null> =>
        (await admin.read(userDisk, "src/main.ts")) === SEEDED ? true : null,
    );
    assertStep(
      "core mounts a user's workspace disk on the machine sandbox, and the write reaches the file server",
      put.startsWith("200") &&
        back === `200 ${JSON.stringify(seed)}` &&
        mounted(machineMount) &&
        onServer === true,
      JSON.stringify({
        mounted: mounted(machineMount),
        onServer: onServer,
        put: put,
        back: back,
        userDisk: userDisk,
        machine: machine.output(),
      }),
    );

    const second = join(scratch, "second");
    mounts.push(second);
    const secondMount = mountDisk(fileSystem, userDisk, second);
    writeFileSync(join(second, "from-second.txt"), FROM_MOUNT);
    const onMachineMs = await seenIn(
      async () =>
        readText(join(machineMount, "from-second.txt")) === FROM_MOUNT,
    );
    const throughCore = await files();
    writeFileSync(join(machineMount, "from-machine.txt"), LIVE);
    const onSecondMs = await seenIn(
      async () => readText(join(second, "from-machine.txt")) === LIVE,
    );
    assertStep(
      `two live mounts of one workspace see each other's writes (#64): ${onMachineMs} ms one way, ${onSecondMs} ms back`,
      secondMount.ok &&
        onMachineMs >= 0 &&
        onSecondMs >= 0 &&
        throughCore.includes(btoa(FROM_MOUNT)),
      JSON.stringify({
        secondMount: secondMount.detail,
        throughCore: throughCore.slice(0, 300),
      }),
    );

    await concurrentEditsKeepEveryWrite(machineMount, second);
    await editsKeepApiWrites(fileSystem, userDisk, machineMount);
    await appendsFromTwoMountsAllLand(fileSystem, userDisk, scratch, mounts);

    const drained = join(scratch, "vm", "drained");
    mounts.push(drained);
    const drainMount = mountDisk(fileSystem, userDisk, drained);
    writeFileSync(join(drained, "saved.txt"), "saved\n");
    const drain = await endSessions(hostSessions(fileSystem, dirname(drained)));
    const savedOnServer = await admin.read(userDisk, "saved.txt");
    assertStep(
      "the drain an ephemeral sandbox runs ships a write made just before it and stops the mount",
      drainMount.ok &&
        drain.exitCode === 0 &&
        savedOnServer === "saved\n" &&
        !mounted(drained),
      JSON.stringify({
        mount: drainMount.detail,
        drain: drain,
        savedOnServer: savedOnServer,
      }),
    );

    const shared = join(scratch, "shared");
    mounts.push(shared);
    await uploadsShowOnMount(context, {
      fileSystem: fileSystem,
      disk: disk,
      download: download,
      mountPath: shared,
      workspaceId: workspaceId,
    });

    if (context.hasModelKey) {
      const status = await context.measure(
        "agent bash on the mount",
        (): Promise<AsyncStatus> =>
          runToTerminal(context, {
            agentId: agentId,
            conversationKey: name,
            eventId: `${name}-run`,
            text: "Run the command.",
          }),
      );
      mounts.push(join(MACHINE_MOUNTS, disk));
      const written = await pollUntil(
        { initialIntervalMs: 200, maxIntervalMs: 500, timeoutMs: 10_000 },
        async (): Promise<string | null> =>
          (await download("agent.txt").catch(() => "")) || null,
      );
      assertStep(
        "the agent reads the uploaded file on the machine's mount and its own file downloads back",
        status.status === "completed" &&
          written === `${UPLOADED}from-the-agent\n`,
        `${JSON.stringify(status)}\n${written}\n${machine.output()}`,
      );
    } else {
      console.log(`  skip agent bash on the mount (${MODEL_KEY_HINT})`);
    }
  } finally {
    process.env.PATH = path;
    await machine.stop();
    for (const mount of mounts) unmountWorkspace(mount);
    rmSync(scratch, { recursive: true, force: true });
  }
  const left = fileSystemMountTable().filter((line) =>
    mounts.some((mount) => line.includes(mount)),
  );
  assertStep(
    "no workspace mount is left behind",
    left.length === 0,
    left.join("\n"),
  );
  await sandboxDeleteRevokesMounts(
    context,
    userDisk,
    deployed.ids.sandboxes[name] ?? "",
  );
}

// No daemon is connected any more, so core holds nothing of the session: the record's delete alone
// must end it, and the disconnect before it must not have.
async function sandboxDeleteRevokesMounts(
  context: VerifyContext,
  disk: string,
  sandboxId: string,
): Promise<void> {
  const server = {
    url: context.fileSystem.url,
    bearer: context.fileSystem.adminSecret,
  };
  const revoked = async (): Promise<number> =>
    (await new FileSystemDisk(server, disk).revocation())?.subs?.length ?? 0;
  const afterDisconnect = await revoked();
  await context.account.deleteSandbox(sandboxId);
  const revokedMs = await seenIn(async () => (await revoked()) === 1);
  assertStep(
    `a computer that went away keeps its mount token, and deleting its sandbox revokes it (in ${revokedMs} ms)`,
    afterDisconnect === 0 && revokedMs >= 0,
    JSON.stringify({ afterDisconnect: afterDisconnect, disk: disk }),
  );
}

// The edit tool's own script, racing itself from two mounts of one disk: each edit that says it
// applied is in the file, and the two edits of one line give one success and one refusal.
async function concurrentEditsKeepEveryWrite(
  first: string,
  second: string,
): Promise<void> {
  const lines = Array.from({ length: RACING_EDITS }, (_, i) => `line-${i}`);
  writeFileSync(
    join(first, "race.txt"),
    `${[...lines, "contested"].join("\n")}\n`,
  );
  await seenIn(
    async () =>
      readText(join(second, "race.txt"))?.includes("contested") === true,
  );
  const edit = (
    mount: string,
    oldString: string,
    newString: string,
  ): Promise<{ newString: string; ok: boolean; stderr: string }> =>
    runIn(mount, editScript("race.txt", oldString, newString, false)).then(
      ({ code, stderr }) => ({
        newString: newString,
        ok: code === 0,
        stderr: stderr,
      }),
    );
  const results = await Promise.all([
    ...lines.map((line, i) =>
      edit(i % 2 === 0 ? first : second, line, `done-${i}`),
    ),
    edit(first, "contested", "won-by-first"),
    edit(second, "contested", "won-by-second"),
  ]);
  const applied = results.filter((result) => result.ok);
  const content = async (): Promise<string> =>
    readText(join(first, "race.txt")) ?? "";
  const allThere = await seenIn(async (): Promise<boolean> => {
    const text = await content();

    return applied.every((result) => text.includes(result.newString));
  });
  const contested = results.slice(RACING_EDITS);
  assertStep(
    `${RACING_EDITS + 2} edits racing on two mounts lose no write: ${applied.length} applied, every refusal says why`,
    allThere >= 0 &&
      contested.filter((result) => result.ok).length === 1 &&
      results.every(
        (result) =>
          result.ok ||
          /changed since it was read|old_string not found/.test(result.stderr),
      ),
    JSON.stringify({ results: results, file: await content() }),
  );
}

// The edit tool against the files API appending to the same file: an answered append is never
// written over, and an edit that says it applied is there.
async function editsKeepApiWrites(
  fileSystem: FileSystem,
  disk: string,
  mount: string,
): Promise<void> {
  const url = `${fileSystem.url}/v1/disks/${disk}/file?path=api-race.txt`;
  const headers = { Authorization: `Bearer ${fileSystem.adminSecret}` };
  await fetch(url, { method: "PUT", headers: headers, body: "edit-0\n" });
  await seenIn(async () => readText(join(mount, "api-race.txt")) !== null);
  const appended: string[] = [];
  let editing = true;
  const appends = (async (): Promise<void> => {
    for (let i = 0; editing; i++) {
      const line = `api-${i}`;
      const response = await fetch(`${url}&append=1`, {
        method: "POST",
        headers: headers,
        body: `${line}\n`,
      });
      if (response.ok) appended.push(line);
      await Bun.sleep(25);
    }
  })();
  let applied = 0;
  const refusals: string[] = [];
  for (let i = 0; i < API_RACE_EDITS; i++) {
    const script = editScript(
      "api-race.txt",
      `edit-${applied}\n`,
      `edit-${applied + 1}\n`,
      false,
    );
    const { code, stderr } = await runIn(mount, script);
    if (code === 0) applied++;
    else refusals.push(stderr);
  }
  editing = false;
  await appends;
  const text = (await adminClient(fileSystem).read(disk, "api-race.txt")) ?? "";
  const lost = appended.filter((line) => !text.includes(`${line}\n`));
  assertStep(
    `${API_RACE_EDITS} edits against ${appended.length} files API appends lose neither: ${applied} applied, the rest say the file changed`,
    lost.length === 0 &&
      applied > 0 &&
      text.includes(`edit-${applied}\n`) &&
      refusals.every((line) => line.includes("changed since it was read")),
    JSON.stringify({ lost: lost, refusals: refusals, file: text }),
  );
}

// A mount that began as the only writer and one that joined later append to one file, no fsync.
async function appendsFromTwoMountsAllLand(
  fileSystem: FileSystem,
  disk: string,
  scratch: string,
  mounts: string[],
): Promise<void> {
  const appendDisk = `${disk.slice(0, 43)}-append`;
  const headers = { Authorization: `Bearer ${fileSystem.adminSecret}` };
  const diskUrl = `${fileSystem.url}/v1/disks/${appendDisk}`;
  await fetch(`${diskUrl}?mode=511`, { method: "PUT", headers: headers });
  const early = join(scratch, "appends", "early");
  const late = join(scratch, "appends", "late");
  mounts.push(early, late);
  const first = mountDisk(fileSystem, appendDisk, early);
  const lines = (tag: string, count: number, nap: string): string =>
    `exec 7>>log.txt; for i in $(seq ${count}); do echo ${tag}-$i- >&7; ${nap}; done`;
  const running = runIn(
    early,
    lines("early", 1200, "[ $((i % 50)) = 0 ] && sleep 0.02"),
  );
  await Bun.sleep(150);
  const second = mountDisk(fileSystem, appendDisk, late);
  await Promise.all([running, runIn(late, lines("late", 300, ":"))]);
  await endSessions(hostSessions(fileSystem, dirname(early)));
  const text =
    (await adminClient(fileSystem).read(appendDisk, "log.txt")) ?? "";
  const count = (tag: string): number => text.split(`${tag}-`).length - 1;
  await fetch(`${diskUrl}?purge=1`, { method: "DELETE", headers: headers });
  assertStep(
    "appends of a mount that began alone and of one that joined later all land",
    first.ok && second.ok && count("early") === 1200 && count("late") === 300,
    JSON.stringify({
      early: count("early"),
      late: count("late"),
      mounts: [first.detail, second.detail],
    }),
  );
}

function runIn(
  cwd: string,
  script: string,
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve): void => {
    const child = spawn("bash", ["-c", script], { cwd: cwd });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer): void => {
      stderr += chunk.toString();
    });
    child.on("close", (code: number | null): void =>
      resolve({ code: code, stderr: stderr }),
    );
  });
}

export function adminClient(fileSystem: FileSystem): {
  disks: () => Promise<string[]>;
  read: (disk: string, path: string) => Promise<string | null>;
} {
  const call = (route: string): Promise<Response> =>
    fetch(`${fileSystem.url}/v1/disks${route}`, {
      headers: { Authorization: `Bearer ${fileSystem.adminSecret}` },
    });

  return {
    disks: async (): Promise<string[]> =>
      ((await (await call("")).json()) as { disks: string[] }).disks,
    read: async (disk: string, path: string): Promise<string | null> => {
      const response = await call(
        `/${disk}/file?path=${encodeURIComponent(path)}`,
      );

      return response.ok ? await response.text() : null;
    },
  };
}

export function fileSystemMountTable(): string[] {
  return spawnSync("mount", [], { encoding: "utf8" })
    .stdout.split("\n")
    .filter((line) => line.includes("file-system"));
}

/** Runs core's session commands on this host, for the mounts under `root`. */
export function hostSessions(
  fileSystem: FileSystem,
  root: string,
  extraEnv: Record<string, string> = {},
): SandboxSessions {
  return {
    root: root,
    shell: (script, env) =>
      new Promise((resolve): void => {
        const child = spawn("bash", ["-c", script], {
          env: {
            ...process.env,
            ...sandboxFileSystemEnv(fileSystem.bin),
            ...extraEnv,
            ...env,
          },
        });
        const output = { stdout: "", stderr: "" };
        for (const name of ["stdout", "stderr"] as const)
          child[name].on("data", (chunk: Buffer): void => {
            output[name] += chunk.toString();
          });
        child.on("close", (code): void =>
          resolve({ exitCode: code, ...output }),
        );
      }),
  };
}

/** What core runs before a sandbox command, here with a token for `disk`. */
export function mountDisk(
  fileSystem: FileSystem,
  disk: string,
  mountPath: string,
  options: { ack?: number; issuedAt?: number; sub?: string } = {},
): { ok: boolean; detail: string; notice?: { id: number; text: string } } {
  const now = Date.now();
  const result = spawnSync(
    fileSystem.bin,
    [
      "session",
      "up",
      "--json",
      "--server",
      fileSystem.mountAddress,
      ...(options.ack ? ["--ack", String(options.ack)] : []),
      mountPath,
    ],
    {
      encoding: "utf8",
      timeout: MOUNT_TIMEOUT_MS,
      env: {
        ...process.env,
        FILE_SYSTEM_TOKEN: mintFileSystemToken(fileSystem.tokenSecret, {
          aud: "mount",
          disk: disk,
          exp: Math.floor(now / 1000) + 3600,
          iat_ms: options.issuedAt ?? now,
          write: true,
          ...(options.sub ? { sub: options.sub } : {}),
        }),
      },
    },
  );
  const notice = result.stdout
    ? (JSON.parse(result.stdout) as { notice: null | WorkspaceNotice }).notice
    : null;

  return {
    ok: result.status === 0 && mounted(mountPath),
    detail: `${result.status} ${result.stdout} ${result.stderr}`,
    ...(notice ? { notice: notice } : {}),
  };
}

export function mounted(path: string): boolean {
  return spawnSync("mountpoint", ["-q", path]).status === 0;
}

export function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

// Milliseconds until `seen` holds, or -1 when it did not within SEEN_WITHIN_MS.
export async function seenIn(seen: () => Promise<boolean>): Promise<number> {
  const started = Date.now();
  const found = await pollUntil(
    { initialIntervalMs: 50, maxIntervalMs: 250, timeoutMs: SEEN_WITHIN_MS },
    async (): Promise<true | null> => ((await seen()) ? true : null),
  );

  return found ? Date.now() - started : -1;
}

// The files API and a live mount of the shared disk trade work both ways within seconds.
async function uploadsShowOnMount(
  context: VerifyContext,
  input: {
    fileSystem: FileSystem;
    disk: string;
    download: (path: string) => Promise<string>;
    mountPath: string;
    workspaceId: string;
  },
): Promise<void> {
  const mount = mountDisk(input.fileSystem, input.disk, input.mountPath);
  const onMount = (path: string): string | null =>
    readText(join(input.mountPath, path));

  await context.account.uploadWorkspaceFile(input.workspaceId, {
    path: "live/api.txt",
    contentBase64: btoa(LIVE),
  });
  const uploadMs = await context.measure("upload shows on the mount", () =>
    seenIn(async () => onMount("live/api.txt") === LIVE),
  );
  assertStep(
    `a files API upload shows on a live mount of the workspace (${uploadMs} ms)`,
    mount.ok && uploadMs >= 0,
    JSON.stringify({
      mount: mount.detail,
      onMount: onMount("live/api.txt"),
    }),
  );

  writeFileSync(join(input.mountPath, "live/mount.txt"), FROM_MOUNT);
  const mountWriteMs = await context.measure(
    "mount write reads through the API",
    () =>
      seenIn(
        async () =>
          (await input.download("live/mount.txt").catch(() => "")) ===
          FROM_MOUNT,
      ),
  );
  assertStep(
    `a file written on the mount reads back through the files API (${mountWriteMs} ms)`,
    mountWriteMs >= 0,
    await input.download("live/mount.txt").catch(String),
  );

  const renamed = await context.account.renameWorkspaceFile(
    input.workspaceId,
    "live/api.txt",
    "kept/renamed.txt",
  );
  const renameMs = await seenIn(
    async () =>
      onMount("kept/renamed.txt") === LIVE && onMount("live/api.txt") === null,
  );
  const deleted = await context.account.deleteWorkspaceFile(
    input.workspaceId,
    "kept",
  );
  const deleteMs = await seenIn(
    async () => onMount("kept/renamed.txt") === null,
  );
  assertStep(
    `an API rename and delete show on the live mount (${renameMs} ms, ${deleteMs} ms)`,
    renamed === 1 && renameMs >= 0 && deleted === 2 && deleteMs >= 0,
    JSON.stringify({ renamed: renamed, deleted: deleted }),
  );
}
