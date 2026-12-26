import { spawn, type ChildProcess } from "node:child_process";
import {
  mkdir,
  readdir,
  readFile,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { hostname } from "node:os";
import { basename, resolve } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import {
  BroodsAccountApiError,
  type AccountWorkspace,
  type BroodsAccountClient,
} from "../account.ts";
import { accountClient, expirySeconds } from "./account.ts";
import {
  GLOBAL_OPTIONS,
  hasFlag,
  optionValue,
  pickId,
  confirmed,
  printResult,
  positionalArgs,
  refuseExtraArgs,
  wantsJson,
} from "./utils.ts";

const LINK_SECONDS = 86_400;
const MOUNT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export const WORKSPACE_VERBS = [
  "list",
  "get",
  "create",
  "delete",
  "ls",
  "put",
  "append",
  "cat",
  "link",
  "upload-link",
  "mv",
  "rm",
  "checkpoint",
  "fork",
  "token",
  "mount",
  "trash",
  "undelete",
  "relist",
] as const;
export const WORKSPACE_HELP = `Usage: broods workspace <verb> [workspace] [args]

A workspace is a shared disk that agents' sandboxes mount. <workspace> is a
workspace id or name.

Workspaces:
  list                                   Workspaces in the account
  get <workspace>                        One workspace with its config and its disk now: size, writers,
                                         an own bucket's names that stay on one side, an import's progress
  relist <workspace>                     List an own bucket now, not at its next 5-minute listing
  create <name> [--description <text>]   A new workspace
  delete <workspace> [--purge]           Delete it. Files sit in the trash for 7 days unless --purge
  trash                                  Deleted workspaces still in the trash
  undelete <workspace-id>                Bring one back from the trash, its files with it

Files:
  ls <workspace> [prefix]                Files and folders, optionally under a prefix
  put <workspace> <path> [file]          Write a local file, or stdin when the file is - or left out (up to 64 MiB)
  append <workspace> <path> [file]       Append a local file or stdin to the end, creating the file
  cat <workspace> <path>                 Print a file to stdout
  link <workspace> <path>                A download link anyone holding it can use (--expires, default 1d;
                                         --inline to view it in a browser)
  upload-link <workspace> <path>         A link anyone holding it can PUT the file's bytes to (--expires)
  mv <workspace> <path> <new-path>       Rename a file or folder
  rm <workspace> <path>...               Delete files or folders

Mount from anywhere (when the deployment lets mounts in from outside):
  token create <workspace>               A mount token for file-system mount (--name, --read-only, --expires up to 24h)
  token list <workspace>                 Its tokens: active, expired or revoked
  token revoke <workspace> <token-id>    Refuse the token and its mounts' writes; what a mount has
                                         read can stay readable there until it is unmounted
  mount <workspace> <dir>                Mount it at <dir> with file-system until Ctrl-C or the token expires
                                         (--read-only, --expires up to 24h, --file-system <path to file-system>)

Checkpoints:
  checkpoint list <workspace>            Checkpoints, newest first, and how many mounts write now
  checkpoint create <workspace> [name]   Checkpoint the files now (default name checkpoint-<UTC time>)
  checkpoint changes <workspace> <name>  Paths added (A), changed (M), deleted (D) or renamed (R) since <name>
  checkpoint restore <workspace> <name>  Checkpoint the files now, then put them back as <name> holds them
  checkpoint delete <workspace> <name>   Delete a checkpoint
  fork <workspace> <checkpoint> [name]   A new workspace with the same config, its files as <checkpoint> holds them
                                         (default name <workspace>-<checkpoint>)

A workspace in your own bucket has no checkpoints. The workspace and file verbs
but cat print JSON when stdout is not a terminal; checkpoint and fork print JSON with --json.

Options:
  --output <json|text>  Force JSON or text output
  --json                Print the result as JSON
  --expires <time>      With link and upload-link: how long it lives, like 12h or 7d, up to 30d;
                        with token create and mount, up to 24h (the default)
  --inline              With link: the browser shows the file instead of saving it
  --to <name>           With checkpoint changes: up to this checkpoint instead of now
  --folder <path>       With checkpoint: an isolated agent's or user's folder (agent/fs-…), which has
                        checkpoints of its own, instead of the shared files
  --purge               With delete: delete the files now instead of the 7-day trash; takes the id
                        of a workspace in the trash too
  --read-only           With token create and mount: the mount refuses writes (EROFS)
  --name <name>         With token create: what the token is listed as
  --file-system <path>        With mount: the file-system binary to run (default file-system on PATH)
  --yes                 Skip the delete, restore and checkpoint delete confirmation

${GLOBAL_OPTIONS}`;

// The verb itself included; every other verb takes one workspace.
const ARGUMENT_COUNTS = new Map<string | undefined, number>([
  ["append", 4],
  ["cat", 3],
  ["checkpoint", 4],
  ["fork", 4],
  ["link", 3],
  ["list", 1],
  ["ls", 3],
  ["mount", 3],
  ["mv", 4],
  ["put", 4],
  ["rm", Infinity],
  ["token", 4],
  ["trash", 1],
  ["upload-link", 3],
]);

export async function workspaceCommand(args: string[]): Promise<void> {
  // Throws on a bad --output before any verb changes something.
  wantsJson(args);
  const [verb, needle, ...rest] = positionalArgs(args);
  refuseExtraArgs(args, ARGUMENT_COUNTS.get(verb) ?? 2);
  switch (verb) {
    case "checkpoint":
      return await checkpointCommand(args);
    case "fork":
      return await forkCommand(args);
    case "list":
      return await listWorkspaces(args);
    case "trash":
      return await listTrash(args);
    case "undelete": {
      if (!needle)
        throw new Error(`Missing workspace id.\n\n${WORKSPACE_HELP}`);
      const restored = await (
        await accountClient(args)
      ).undeleteWorkspace(needle);
      printResult(
        args,
        restored,
        `Restored ${restored.name} (${restored.workspaceId})`,
      );

      return;
    }
    case "create":
      return await createWorkspace(args, needle);
    case "token":
      return await tokenCommand(args);
    case undefined:
      console.log(WORKSPACE_HELP);

      return;
  }
  if (!WORKSPACE_VERBS.some((known): boolean => known === verb))
    throw new Error(`Unknown workspace verb: ${verb}\n\n${WORKSPACE_HELP}`);
  if (!needle) throw new Error(`Missing workspace.\n\n${WORKSPACE_HELP}`);
  const client = await accountClient(args);
  const workspaceId = await findWorkspaceId(
    client,
    needle,
    verb === "delete" && hasFlag(args, "--purge"),
  );
  const [path, target] = rest;
  switch (verb) {
    case "get":
      return await getWorkspace(args, client, workspaceId);
    case "relist":
      return printWorkspace(args, await client.relistWorkspace(workspaceId));
    case "delete":
      return await deleteWorkspace(args, client, workspaceId, needle);
    case "ls":
      return await listFiles(args, client, workspaceId, path);
    case "mount":
      if (!path) throw new Error(`Missing directory.\n\n${WORKSPACE_HELP}`);

      return await mountWorkspace(args, client, workspaceId, path);
  }
  if (!path) throw new Error(`Missing path.\n\n${WORKSPACE_HELP}`);
  switch (verb) {
    case "put":
    case "append":
      return await putFile(args, client, workspaceId, path, target, verb);
    case "cat":
      return await catFile(client, workspaceId, path);
    case "link":
    case "upload-link":
      return await linkFile(args, client, workspaceId, path, verb);
    case "rm": {
      const results = await client.deleteWorkspaceFiles(workspaceId, [
        path,
        ...rest.slice(1),
      ]);
      const failed = results.filter((row): boolean => !row.deleted);
      printResult(
        args,
        { results: results },
        results
          .map((row): string =>
            row.deleted ? `Deleted ${row.path}` : `${row.path}: ${row.error}`,
          )
          .join("\n"),
      );
      if (failed.length > 0) process.exitCode = 1;

      return;
    }
    case "mv": {
      if (!target) throw new Error(`Missing new path.\n\n${WORKSPACE_HELP}`);
      const renamed = await client.renameWorkspaceFile(
        workspaceId,
        path,
        target,
      );
      printResult(args, { renamed: renamed }, `Moved ${path} to ${target}`);

      return;
    }
  }
}

async function catFile(
  client: BroodsAccountClient,
  workspaceId: string,
  path: string,
): Promise<void> {
  const response = await client
    .readWorkspaceFile(workspaceId, path, { orThrow: true })
    .catch((error: unknown): never => {
      throw error instanceof BroodsAccountApiError && error.status === 404
        ? new Error(`No file ${path}: ${error.serverMessage}`)
        : error;
    });
  if (response?.body)
    await pipeline(Readable.fromWeb(response.body), process.stdout);
}

async function checkpointCommand(args: string[]): Promise<void> {
  const [, subcommand, needle, name] = positionalArgs(args);
  if (subcommand === "list" || subcommand === "ls") refuseExtraArgs(args, 3);
  if (!subcommand) {
    console.log(WORKSPACE_HELP);

    return;
  }
  if (!needle) throw new Error(`Missing workspace.\n\n${WORKSPACE_HELP}`);
  const client = await accountClient(args);
  const workspaceId = await findWorkspaceId(client, needle);
  const folder = optionValue(args, "--folder");
  const scope = folder ? { folder: folder } : {};
  const json = hasFlag(args, "--json");
  const print = (value: unknown, line: string): void =>
    console.log(json ? JSON.stringify(value, null, 2) : line);

  if (subcommand === "list" || subcommand === "ls") {
    const listed = await client.listWorkspaceCheckpoints(workspaceId, scope);
    const lines = listed.checkpoints.map(
      (checkpoint): string => `${checkpoint.createdAt}  ${checkpoint.name}`,
    );
    print(
      listed,
      [
        `${listed.writers} writer(s) on live`,
        ...(lines.length > 0 ? lines : ["No checkpoints yet."]),
      ].join("\n"),
    );

    return;
  }
  if (subcommand === "create") {
    const checkpoint = await client.createWorkspaceCheckpoint(
      workspaceId,
      name,
      scope,
    );
    print(checkpoint, `Created checkpoint ${checkpoint.name}`);

    return;
  }
  if (!name) throw new Error(`Missing checkpoint name.\n\n${WORKSPACE_HELP}`);
  if (subcommand === "changes") {
    const to = optionValue(args, "--to");
    const diff = await client.listWorkspaceChanges(workspaceId, name, {
      ...scope,
      ...(to ? { to: to } : {}),
    });
    const letter = {
      added: "A",
      changed: "M",
      removed: "D",
      renamed: "R",
    } as const;
    // A renamed folder is one entry for everything in it, so unlike a changed one it is news.
    const lines = diff.changes
      .filter(
        (entry): boolean => entry.kind !== "dir" || entry.change === "renamed",
      )
      .map(
        (entry): string =>
          `${letter[entry.change]} ${entry.from === undefined ? "" : `${entry.from} -> `}${entry.path}`,
      );
    print(
      diff,
      [
        ...(lines.length > 0 ? lines : [`No changes since ${name}.`]),
        ...(diff.truncated ? ["(the list stopped at 100,000 paths)"] : []),
      ].join("\n"),
    );

    return;
  }
  if (subcommand !== "restore" && subcommand !== "delete")
    throw new Error(
      `Unknown workspace checkpoint subcommand: ${subcommand}\n\n${WORKSPACE_HELP}`,
    );
  const question =
    subcommand === "restore"
      ? `Put the workspace back as ${name} holds it? The files now are checkpointed first.`
      : `Delete checkpoint ${name}?`;
  if (!(await confirmed(args, question))) return;
  if (subcommand === "restore") {
    const restored = await client.restoreWorkspaceCheckpoint(
      workspaceId,
      name,
      scope,
    );
    print(
      restored,
      `Restored ${restored.restored}. The files before it are checkpoint ${restored.savedAs}.`,
    );

    return;
  }
  const deleted = await client.deleteWorkspaceCheckpoint(
    workspaceId,
    name,
    scope,
  );
  if (!deleted) throw new Error(`No checkpoint named ${name}.`);
  print({ deleted: deleted }, `Deleted checkpoint ${name}`);
}

async function createWorkspace(
  args: string[],
  name: string | undefined,
): Promise<void> {
  if (!name) throw new Error(`Missing workspace name.\n\n${WORKSPACE_HELP}`);
  const description = optionValue(args, "--description");
  const workspace = await (
    await accountClient(args)
  ).createWorkspace({
    name: name,
    ...(description ? { description: description } : {}),
  });
  printResult(
    args,
    workspace,
    `Created workspace ${workspace.name} (${workspace.workspaceId})`,
  );
}

async function deleteWorkspace(
  args: string[],
  client: BroodsAccountClient,
  workspaceId: string,
  needle: string,
): Promise<void> {
  const purge = hasFlag(args, "--purge");
  const question = purge
    ? `Delete workspace ${needle} and its files now, with no trash to restore from?`
    : `Delete workspace ${needle}? Its files stay in the trash for 7 days.`;
  if (!(await confirmed(args, question))) return;
  const deleted = await client.deleteWorkspace(workspaceId, { purge: purge });
  if (!deleted) throw new Error(`No workspace ${needle}.`);
  printResult(
    args,
    { deleted: deleted, workspaceId: workspaceId },
    `Deleted workspace ${needle}`,
  );
}

// An id, or a name only one of the account's workspaces has. One in the trash goes by its id.
async function findWorkspaceId(
  client: BroodsAccountClient,
  needle: string,
  inTrash = false,
): Promise<string> {
  const workspaces = await client.listWorkspaces();
  if (inTrash)
    workspaces.push(
      ...(await client.listDeletedWorkspaces()).filter(
        (workspace): boolean => workspace.workspaceId === needle,
      ),
    );

  return pickId(
    "workspace",
    workspaces.map((workspace): { id: string; name: string } => ({
      id: workspace.workspaceId,
      name: workspace.name,
    })),
    needle,
  );
}

async function forkCommand(args: string[]): Promise<void> {
  const [, needle, checkpoint, name] = positionalArgs(args);
  if (!needle || !checkpoint)
    throw new Error(`Missing workspace or checkpoint.\n\n${WORKSPACE_HELP}`);
  const client = await accountClient(args);
  const fork = await client.forkWorkspaceCheckpoint(
    await findWorkspaceId(client, needle),
    checkpoint,
    name ? { name: name } : {},
  );
  console.log(
    hasFlag(args, "--json")
      ? JSON.stringify(fork, null, 2)
      : `Forked ${needle} at ${checkpoint} as ${fork.workspace.name} (${fork.workspace.workspaceId})`,
  );
}

async function getWorkspace(
  args: string[],
  client: BroodsAccountClient,
  workspaceId: string,
): Promise<void> {
  const workspace = await client.getWorkspace(workspaceId);
  if (!workspace) throw new Error(`No workspace ${workspaceId}.`);
  printWorkspace(args, workspace);
}

function printWorkspace(args: string[], workspace: AccountWorkspace): void {
  const status = workspace.status;
  const copy = status?.import;
  printResult(
    args,
    workspace,
    [
      `${workspace.name} (${workspace.workspaceId})`,
      ...(workspace.description ? [workspace.description] : []),
      `created ${workspace.createdAt}, updated ${workspace.updatedAt}`,
      status
        ? `${status.bytes} bytes in ${status.inodes} entries, ${status.writers} writing now${status.pendingUploads ? `, ${status.pendingUploads} changes not in the bucket yet` : ""}`
        : status === null
          ? "nothing written yet"
          : "no status: the deployment's file server does not answer",
      ...(status?.notMirroredCount
        ? [
            `${status.notMirroredCount} names stay on the disk, not in the bucket:`,
            ...(status.notMirrored ?? []).map(
              (entry): string => `  ${entry.key}: ${entry.reason}`,
            ),
          ]
        : []),
      ...(status?.notImportedCount
        ? [
            `${status.notImportedCount} bucket keys stay in the bucket, not on the disk:`,
            ...(status.notImported ?? []).map(
              (entry): string => `  ${entry.key}: ${entry.reason}`,
            ),
          ]
        : []),
      ...(copy
        ? [
            `import ${copy.state}: ${copy.filesDone} of ${copy.files} files, ${copy.bytesDone} of ${copy.bytes} bytes copied${copy.errorCount ? `, ${copy.errorCount} cannot be copied` : ""}`,
          ]
        : []),
      JSON.stringify(workspace.config, null, 2),
    ].join("\n"),
  );
}

async function linkFile(
  args: string[],
  client: BroodsAccountClient,
  workspaceId: string,
  path: string,
  verb: "link" | "upload-link",
): Promise<void> {
  const expires = optionValue(args, "--expires");
  const expiresInSeconds = expires ? expirySeconds(expires) : LINK_SECONDS;
  const link =
    verb === "upload-link"
      ? await client.createWorkspaceUploadLink(workspaceId, path, {
          expiresInSeconds: expiresInSeconds,
        })
      : await client.createWorkspaceDownloadLink(workspaceId, path, {
          expiresInSeconds: expiresInSeconds,
          ...(hasFlag(args, "--inline") ? { inline: true } : {}),
        });
  if (!link) throw new Error(`No file ${path}.`);
  printResult(args, link, link.url);
}

async function listFiles(
  args: string[],
  client: BroodsAccountClient,
  workspaceId: string,
  prefix: string | undefined,
): Promise<void> {
  const under = prefix?.replace(/^\/+|\/+$/g, "");
  const files = (await client.listWorkspaceFiles(workspaceId)).filter(
    (file): boolean =>
      !under || file.path === under || file.path.startsWith(`${under}/`),
  );
  printResult(
    args,
    { files: files },
    files
      .map((file): string =>
        file.isFolder
          ? `${"-".padStart(10)}  ${file.path}/`
          : `${String(file.sizeBytes ?? 0).padStart(10)}  ${file.path}`,
      )
      .join("\n"),
  );
}

async function listTrash(args: string[]): Promise<void> {
  const workspaces = await (await accountClient(args)).listDeletedWorkspaces();
  printResult(
    args,
    { workspaces: workspaces },
    workspaces
      .map((workspace): string =>
        `${workspace.name.padEnd(24)} ${workspace.workspaceId}  deleted ${workspace.deletedAt ?? ""}`.trimEnd(),
      )
      .join("\n") || "The trash is empty.",
  );
}

async function listWorkspaces(args: string[]): Promise<void> {
  const workspaces = await (await accountClient(args)).listWorkspaces();
  printResult(
    args,
    { workspaces: workspaces },
    workspaces.length === 0
      ? "No workspaces yet. Create one with `broods workspace create <name>`."
      : workspaces
          .map((workspace): string =>
            `${workspace.name.padEnd(24)} ${workspace.workspaceId}  ${workspace.description ?? ""}`.trimEnd(),
          )
          .join("\n"),
  );
}

// Runs `file-system mount` in the foreground with a fresh token, revoked again once the mount
// stops. A Ctrl-C stops file-system, not this process, which cleans up once file-system shipped
// what it held. A folder it made goes too: a program would write on in it, and no file there
// reaches the workspace.
async function mountWorkspace(
  args: string[],
  client: BroodsAccountClient,
  workspaceId: string,
  dir: string,
): Promise<void> {
  const readOnly = hasFlag(args, "--read-only");
  const mountPath = resolve(dir);
  const files = await readdir(mountPath).catch((): string[] => []);
  if (files.length > 0)
    throw new Error(
      `${mountPath} is not empty (${files.slice(0, 3).join(", ")}${files.length > 3 ? ", ..." : ""}). These files are on this computer only, and the mount would hide them. Move them away, or mount in another folder`,
    );
  const created = await client.createWorkspaceMountToken(
    workspaceId,
    mountTokenOptions(args, `mount on ${hostname()}`),
  );
  const made = await mkdir(mountPath, { recursive: true });
  const tokenFile = `${mountPath}.token`;
  await writeFile(tokenFile, `${created.token}\n`, { mode: 0o600 });
  console.error(
    `Mounting at ${mountPath} until ${new Date(created.expiresAt).toISOString()}; stop with Ctrl-C or fusermount3 -u ${mountPath}`,
  );
  let mount: ChildProcess | undefined;
  const stop = (): void => {
    mount?.kill("SIGTERM");
  };
  for (const signal of MOUNT_SIGNALS) process.on(signal, stop);
  try {
    process.exitCode = await new Promise<number>((done, fail): void => {
      mount = spawn(
        optionValue(args, "--file-system") ?? "file-system",
        [
          "mount",
          "--server",
          created.server,
          ...(created.tls ? ["--tls"] : []),
          "--token-file",
          tokenFile,
          "--cache-dir",
          `${mountPath}.cache`,
          ...(readOnly ? ["--read-only"] : ["--no-writeback-cache"]),
          mountPath,
        ],
        { stdio: "inherit" },
      )
        .on("error", (error): void =>
          fail(
            new Error(
              `could not run file-system (${error.message}): install it and fusermount3, or pass --file-system <path>`,
            ),
          ),
        )
        .on("exit", (code): void => done(code ?? 1));
    });
  } finally {
    for (const signal of MOUNT_SIGNALS) process.off(signal, stop);
    await rm(tokenFile, { force: true });
    if (made)
      await rmdir(mountPath).catch((error: Error): void =>
        console.error(
          `${mountPath} stays: ${error.message}. Files in it did not reach the workspace`,
        ),
      );
    await client
      .revokeWorkspaceMountToken(workspaceId, created.tokenId)
      .catch((): null => null);
  }
}

function mountTokenOptions(
  args: string[],
  name: string,
): Parameters<BroodsAccountClient["createWorkspaceMountToken"]>[1] {
  const expires = optionValue(args, "--expires");

  return {
    name: optionValue(args, "--name") ?? name,
    readOnly: hasFlag(args, "--read-only"),
    ...(expires ? { ttlSeconds: expirySeconds(expires) } : {}),
  };
}

async function putFile(
  args: string[],
  client: BroodsAccountClient,
  workspaceId: string,
  path: string,
  source: string | undefined,
  verb: "put" | "append",
): Promise<void> {
  const stdin = source === undefined || source === "-";
  if (stdin && path.endsWith("/"))
    throw new Error(`Stdin has no file name. Add one after ${path}`);
  const content = stdin ? await buffer(process.stdin) : await readFile(source);
  const target =
    !stdin && path.endsWith("/") ? `${path}${basename(source)}` : path;
  if (verb === "append")
    await client.appendWorkspaceFile(workspaceId, target, content);
  else await client.writeWorkspaceFile(workspaceId, target, content);
  printResult(
    args,
    { path: target, bytes: content.length },
    `${verb === "append" ? "Appended to" : "Wrote"} ${target} (${content.length} bytes)`,
  );
}

async function tokenCommand(args: string[]): Promise<void> {
  const [, action, needle, tokenId] = positionalArgs(args);
  if (action === "create" || action === "list") refuseExtraArgs(args, 3);
  if (!needle) throw new Error(`Missing workspace.\n\n${WORKSPACE_HELP}`);
  const client = await accountClient(args);
  const workspaceId = await findWorkspaceId(client, needle);
  switch (action) {
    case "create": {
      const created = await client.createWorkspaceMountToken(
        workspaceId,
        mountTokenOptions(args, `token ${new Date().toISOString()}`),
      );
      printResult(
        args,
        created,
        [
          created.token,
          `Shown once. Mount it with: FILE_SYSTEM_TOKEN=<token> file-system mount --server ${created.server}${created.tls ? " --tls" : ""}${created.readOnly ? " --read-only" : " --no-writeback-cache"} --cache-dir <dir>.cache <dir>`,
        ].join("\n"),
      );

      return;
    }
    case "list": {
      const tokens = await client.listWorkspaceMountTokens(workspaceId);
      printResult(
        args,
        { tokens: tokens },
        tokens
          .map(
            (token): string =>
              `${token.tokenId}  ${token.status}  ${token.readOnly ? "read-only " : "read-write"}  ${token.name}  until ${new Date(token.expiresAt).toISOString()}`,
          )
          .join("\n") || "No mount tokens.",
      );

      return;
    }
    case "revoke": {
      if (!tokenId) throw new Error(`Missing token id.\n\n${WORKSPACE_HELP}`);
      const revoked = await client.revokeWorkspaceMountToken(
        workspaceId,
        tokenId,
      );
      if (!revoked) throw new Error(`No mount token ${tokenId}.`);
      printResult(args, revoked, `Revoked ${revoked.name}`);

      return;
    }
  }
  throw new Error(
    `Unknown token action: ${action ?? "(none)"}\n\n${WORKSPACE_HELP}`,
  );
}
