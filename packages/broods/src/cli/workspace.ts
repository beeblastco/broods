import { spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, resolve } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import type {
  AccountWorkspace,
  BroodsAccountClient,
  WorkspaceExecMount,
  WorkspaceExecResult,
} from "../account.ts";
import { accountClient, expirySeconds } from "./account.ts";
import {
  GLOBAL_OPTIONS,
  hasFlag,
  optionValue,
  optionValues,
  pickId,
  confirmed,
  printResult,
  positionalArgs,
  wantsJson,
} from "./utils.ts";

const LINK_SECONDS = 86_400;

export const WORKSPACE_VERBS = [
  "list",
  "get",
  "create",
  "delete",
  "usage",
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
  "exec",
  "token",
  "mount",
  "trash",
  "undelete",
  "relist",
  "search",
  "grep",
  "immutable",
] as const;
export const WORKSPACE_HELP = `Usage: broods workspace <verb> [workspace] [args]

A workspace is a shared disk that agents' sandboxes mount. <workspace> is a
workspace id or name.

Workspaces:
  list                                   Workspaces in the account
  get <workspace>                        One workspace with its config and its disk now: size, writers,
                                         an own bucket's names that stay on one side, an import's progress
  relist <workspace>                     List an own bucket now, not at its next 5-minute listing
  usage <workspace> [--range 30d]        Its size at each daily snapshot (7d, 30d or 1y)
  create <name> [--description <text>]   A new workspace
  delete <workspace> [--purge]           Delete it. Files sit in the trash for 7 days unless --purge
  trash                                  Deleted workspaces still in the trash
  undelete <workspace-id>                Bring one back from the trash, its files with it
  immutable <workspace> <on|off>         Read-only for every writer (mounts, the file API, S3), or writable again

Files:
  ls <workspace> [prefix]                Files and folders, optionally under a prefix
  search <workspace> <query>             Indexed files that match, as path:line (config.search turns the
                                         index on; --vector matches meaning, --folder <path>, --limit <n>)
  grep <workspace> <pattern> [dir]       Lines that match a ripgrep regex, as path:line:text; exit 1 when none
                                         (-i, -U multiline, -g <glob>, -t/-T <type>, -A/-B/-C <n> up to 10,
                                         --no-recursive, --max-results <n>, --max-duration <seconds>)
  put <workspace> <path> [file]          Write a local file, or stdin when the file is - or left out (up to 64 MiB)
  append <workspace> <path> [file]       Append a local file or stdin to the end, creating the file
  cat <workspace> <path>                 Print a file to stdout
  link <workspace> <path>                A download link anyone holding it can use (--expires, default 1d;
                                         --inline to view it in a browser)
  upload-link <workspace> <path>         A link anyone holding it can PUT the file's bytes to (--expires)
  mv <workspace> <path> <new-path>       Rename a file or folder
  rm <workspace> <path>...               Delete files or folders

Run:
  exec <workspace> -- <command>          Run a bash command on a fresh sandbox standing in the workspace;
                                         its writes are saved before it returns. Prints the command's
                                         own output and exits with its code
  exec --mount <path>=<workspace>[:ro]... -- <command>
                                         The same with several workspaces, each at <path>; all mount or
                                         none do, and :ro ones refuse writes

Mount from anywhere (when the deployment lets mounts in from outside):
  token create <workspace>               A mount token for byeol mount (--name, --read-only, --expires up to 24h,
                                         --once: only the first mount gets in, --allowed-ip <cidr>...: set the
                                         workspace's outside-mount address list)
  token list <workspace>                 Its tokens: active, expired or revoked
  token revoke <workspace> <token-id>    End the token's mounts and refuse it
  mount <workspace> <dir>                Mount it at <dir> with byeol until Ctrl-C or the token expires
                                         (--read-only, --expires up to 24h, --byeol <path to byeol>)

Checkpoints:
  checkpoint list <workspace>            Checkpoints, newest first, and how many mounts write now
  checkpoint create <workspace> [name]   Checkpoint the files now (default name checkpoint-<UTC time>)
  checkpoint changes <workspace> <name>  Paths added (A), changed (M) or deleted (D) since <name>
  checkpoint restore <workspace> <name>  Checkpoint the files now, then put them back as <name> holds them
  checkpoint delete <workspace> <name>   Delete a checkpoint
  fork <workspace> <checkpoint> [name]   A new workspace with the same config, its files as <checkpoint> holds them
                                         (default name <workspace>-<checkpoint>)

A workspace in your own bucket has no checkpoints. The workspace and file verbs
print JSON when stdout is not a terminal; checkpoint and fork print JSON with --json.

Options:
  --output <json|text>  Force JSON or text output
  --json                Print the result as JSON
  --expires <time>      With link and upload-link: how long it lives, like 12h or 7d, up to 30d;
                        with token create and mount, up to 24h (the default)
  --inline              With link: the browser shows the file instead of saving it
  --to <name>           With checkpoint changes: up to this checkpoint instead of now
  --purge               With delete: delete the files now instead of the 7-day trash
  --read-only           With exec, token create and mount: the mount refuses writes (EROFS)
  --vector              With search: match meaning, not words (needs config.search.vectors)
  --sandbox <id>        With exec: run on this sandbox config (default: the deployment's own, no network)
  --timeout <seconds>   With exec: the command's timeout
  --changes             With exec: list the files the command created or changed
  --name <name>         With token create: what the token is listed as
  --byeol <path>        With mount: the byeol binary to run (default byeol on PATH)
  --yes                 Skip the delete, restore and checkpoint delete confirmation

${GLOBAL_OPTIONS}`;

export async function workspaceCommand(args: string[]): Promise<void> {
  const [verb, needle, ...rest] = positionalArgs(args);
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
    case "exec":
      return await execCommand(args);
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
  const workspaceId = await findWorkspaceId(client, needle);
  const [path, target] = rest;
  switch (verb) {
    case "get":
      return await getWorkspace(args, client, workspaceId);
    case "relist":
      return printWorkspace(args, await client.relistWorkspace(workspaceId));
    case "search":
      if (!path) throw new Error(`Missing query.\n\n${WORKSPACE_HELP}`);

      return await searchWorkspace(args, client, workspaceId, path);
    case "grep":
      if (!path) throw new Error(`Missing pattern.\n\n${WORKSPACE_HELP}`);

      return await grepWorkspace(args, client, workspaceId, path, target);
    case "immutable": {
      if (path !== "on" && path !== "off")
        throw new Error(`Say on or off.\n\n${WORKSPACE_HELP}`);
      const result = await client.setWorkspaceImmutable(
        workspaceId,
        path === "on",
      );
      printResult(
        args,
        result,
        `${needle} is ${result.immutable ? "read-only for every writer" : "writable"}`,
      );

      return;
    }
    case "delete":
      return await deleteWorkspace(args, client, workspaceId, needle);
    case "ls":
      return await listFiles(args, client, workspaceId, path);
    case "mount":
      if (!path) throw new Error(`Missing directory.\n\n${WORKSPACE_HELP}`);

      return await mountWorkspace(args, client, workspaceId, path);
    case "usage": {
      const usage = await client.readWorkspaceUsage(
        workspaceId,
        optionValue(args, "--range") ?? "30d",
      );
      if (!usage) throw new Error(`No workspace ${needle}.`);
      printResult(
        args,
        usage,
        usage.storage
          .map((row): string => `${row.at.slice(0, 10)}  ${row.bytes} bytes`)
          .join("\n") || "No snapshot in that range yet; one is taken daily.",
      );

      return;
    }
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
  const response = await client.readWorkspaceFile(workspaceId, path);
  if (!response) throw new Error(`No file ${path}.`);
  if (response.body)
    await pipeline(Readable.fromWeb(response.body), process.stdout);
}

async function checkpointCommand(args: string[]): Promise<void> {
  const [, subcommand, needle, name] = positionalArgs(args);
  if (!subcommand) {
    console.log(WORKSPACE_HELP);

    return;
  }
  if (!needle) throw new Error(`Missing workspace.\n\n${WORKSPACE_HELP}`);
  const client = await accountClient(args);
  const workspaceId = await findWorkspaceId(client, needle);
  const json = hasFlag(args, "--json");
  const print = (value: unknown, line: string): void =>
    console.log(json ? JSON.stringify(value, null, 2) : line);

  if (subcommand === "list" || subcommand === "ls") {
    const listed = await client.listWorkspaceCheckpoints(workspaceId);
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
    );
    print(checkpoint, `Created checkpoint ${checkpoint.name}`);

    return;
  }
  if (!name) throw new Error(`Missing checkpoint name.\n\n${WORKSPACE_HELP}`);
  if (subcommand === "changes") {
    const to = optionValue(args, "--to");
    const diff = await client.listWorkspaceChanges(
      workspaceId,
      name,
      to ? { to: to } : {},
    );
    const letter = { added: "A", changed: "M", removed: "D" } as const;
    const lines = diff.changes
      .filter((entry): boolean => entry.kind !== "dir")
      .map((entry): string => `${letter[entry.change]} ${entry.path}`);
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
    const restored = await client.restoreWorkspaceCheckpoint(workspaceId, name);
    print(
      restored,
      `Restored ${restored.restored}. The files before it are checkpoint ${restored.savedAs}.`,
    );

    return;
  }
  const deleted = await client.deleteWorkspaceCheckpoint(workspaceId, name);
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

// An id, or a name only one of the account's workspaces has.
// `--` ends the options; the rest is the command. Output goes to stdout as the command wrote it.
async function execCommand(args: string[]): Promise<void> {
  const dash = args.indexOf("--");
  if (dash < 0 || dash === args.length - 1)
    throw new Error(`Missing -- <command>.\n\n${WORKSPACE_HELP}`);
  const own = args.slice(0, dash);
  const command = args.slice(dash + 1).join(" ");
  const [, needle] = positionalArgs(own);
  const mounts = optionValues(own, "--mount");
  if ((needle === undefined) === (mounts.length === 0))
    throw new Error(
      `Give <workspace> or --mount, one of them.\n\n${WORKSPACE_HELP}`,
    );
  const client = await accountClient(own);
  const timeout = optionValue(own, "--timeout");
  const options = {
    ...(optionValue(own, "--sandbox")
      ? { sandbox: optionValue(own, "--sandbox") }
      : {}),
    ...(timeout ? { timeoutSeconds: Number(timeout) } : {}),
    listChanges: hasFlag(own, "--changes"),
  };
  let result: WorkspaceExecResult;
  if (needle) {
    result = await client.execWorkspace(
      await findWorkspaceId(client, needle),
      command,
      { ...options, readOnly: hasFlag(own, "--read-only") },
    );
  } else {
    const workspaces: Record<string, WorkspaceExecMount> = {};
    for (const mount of mounts) {
      const match = /^([^=]+)=(.+?)(:ro)?$/.exec(mount);
      if (!match?.[1] || !match[2])
        throw new Error(`--mount takes <path>=<workspace>[:ro], not ${mount}`);
      workspaces[match[1]] = {
        workspace: await findWorkspaceId(client, match[2]),
        readOnly: match[3] !== undefined,
      };
    }
    result = await client.execWorkspaces(command, workspaces, options);
  }
  if (hasFlag(own, "--json") || optionValue(own, "--output") === "json") {
    console.log(JSON.stringify(result, null, 2));
  } else {
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    for (const path of result.changedPaths ?? [])
      process.stderr.write(`changed: ${path}\n`);
  }
  process.exitCode = result.exitCode ?? 1;
}

async function findWorkspaceId(
  client: BroodsAccountClient,
  needle: string,
): Promise<string> {
  const workspaces = await client.listWorkspaces();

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

// Exits 1 when nothing matches, like grep and rg.
async function grepWorkspace(
  args: string[],
  client: BroodsAccountClient,
  workspaceId: string,
  pattern: string,
  directory: string | undefined,
): Promise<void> {
  const count = (flag: string): number | undefined => {
    const value = optionValue(args, flag);

    return value === undefined ? undefined : Number(value);
  };
  const globs = optionValues(args, "-g");
  const types = optionValues(args, "-t");
  const typesNot = optionValues(args, "-T");
  const before = count("-B") ?? count("-C");
  const after = count("-A") ?? count("-C");
  const maxResults = count("--max-results");
  const maxDuration = count("--max-duration");
  const result = await client.grepWorkspace(workspaceId, {
    pattern: pattern,
    ...(directory ? { directory: directory } : {}),
    ...(hasFlag(args, "--no-recursive") ? { recursive: false } : {}),
    ...(hasFlag(args, "-i") ? { ignoreCase: true } : {}),
    ...(hasFlag(args, "-U") ? { multiline: true } : {}),
    ...(globs.length > 0 ? { globs: globs } : {}),
    ...(types.length > 0 ? { types: types } : {}),
    ...(typesNot.length > 0 ? { typesNot: typesNot } : {}),
    ...(before === undefined ? {} : { contextBefore: before }),
    ...(after === undefined ? {} : { contextAfter: after }),
    ...(maxResults === undefined ? {} : { maxResults: maxResults }),
    ...(maxDuration === undefined ? {} : { maxDurationSeconds: maxDuration }),
  });
  const lines = result.groups
    ? result.groups.flatMap((group): string[] =>
        group.lines.map(
          (line): string =>
            `${group.path}${line.match ? ":" : "-"}${line.line}${line.match ? ":" : "-"}${line.text}`,
        ),
      )
    : result.matches.map(
        (found): string => `${found.path}:${found.line}:${found.text}`,
      );
  if (result.stoppedReason !== "completed")
    lines.push(`(stopped early: ${result.stoppedReason})`);
  if (lines.length > 0 || wantsJson(args))
    printResult(args, result, lines.join("\n"));
  if (result.matches.length === 0) process.exitCode = 1;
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
        : "nothing written yet",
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
      ...(workspace.sources ?? []).map(
        (source): string =>
          `source ${source.name}: ${source.syncedAt ? `${source.files ?? 0} files at ${source.syncedAt}` : "not synced yet"}${source.error ? `, last sync failed: ${source.error}` : ""}`,
      ),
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

// Runs `byeol mount` in the foreground with a fresh token, revoked again once the mount stops.
async function mountWorkspace(
  args: string[],
  client: BroodsAccountClient,
  workspaceId: string,
  dir: string,
): Promise<void> {
  const readOnly = hasFlag(args, "--read-only");
  const created = await client.createWorkspaceMountToken(
    workspaceId,
    mountTokenOptions(args, `mount on ${hostname()}`),
  );
  const mountPath = resolve(dir);
  await mkdir(mountPath, { recursive: true });
  const tokenFile = `${mountPath}.token`;
  await writeFile(tokenFile, `${created.token}\n`, { mode: 0o600 });
  console.error(
    `Mounting at ${mountPath} until ${new Date(created.expiresAt).toISOString()}; stop with Ctrl-C or fusermount3 -u ${mountPath}`,
  );
  try {
    process.exitCode = await new Promise<number>((done, fail): void => {
      spawn(
        optionValue(args, "--byeol") ?? "byeol",
        [
          "mount",
          "--server",
          created.server,
          ...(created.tls ? ["--tls"] : []),
          "--token-file",
          tokenFile,
          "--cache-dir",
          `${mountPath}.cache`,
          ...(readOnly ? ["--read-only"] : []),
          mountPath,
        ],
        { stdio: "inherit" },
      )
        .on("error", (error): void =>
          fail(
            new Error(
              `could not run byeol (${error.message}): install it and fusermount3, or pass --byeol <path>`,
            ),
          ),
        )
        .on("exit", (code): void => done(code ?? 1));
    });
  } finally {
    await rm(tokenFile, { force: true });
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
  const allowedIps = optionValues(args, "--allowed-ip");

  return {
    name: optionValue(args, "--name") ?? name,
    readOnly: hasFlag(args, "--read-only"),
    ...(expires ? { ttlSeconds: expirySeconds(expires) } : {}),
    ...(hasFlag(args, "--once") ? { once: true } : {}),
    ...(allowedIps.length > 0 ? { allowedIps: allowedIps } : {}),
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
  const content =
    source === undefined || source === "-"
      ? await buffer(process.stdin)
      : await readFile(source);
  const target =
    path.endsWith("/") && source ? `${path}${basename(source)}` : path;
  if (verb === "append")
    await client.appendWorkspaceFile(workspaceId, target, content);
  else await client.writeWorkspaceFile(workspaceId, target, content);
  printResult(
    args,
    { path: target, bytes: content.length },
    `${verb === "append" ? "Appended to" : "Wrote"} ${target} (${content.length} bytes)`,
  );
}

async function searchWorkspace(
  args: string[],
  client: BroodsAccountClient,
  workspaceId: string,
  query: string,
): Promise<void> {
  const folder = optionValue(args, "--folder");
  const limit = optionValue(args, "--limit");
  const found = await client.searchWorkspace(workspaceId, query, {
    ...(hasFlag(args, "--vector") ? { mode: "vector" as const } : {}),
    ...(folder ? { folder: folder } : {}),
    ...(limit ? { limit: Number(limit) } : {}),
  });
  const words = query.toLowerCase().split(/\s+/);
  const lines = found.results.map((hit): string => {
    const text = hit.text.split("\n");
    const at = Math.max(
      0,
      text.findIndex((line): boolean =>
        words.some((word): boolean => line.toLowerCase().includes(word)),
      ),
    );

    return `${hit.path}:${hit.line + at}  ${text[at]}`;
  });
  if (!found.index.upToDate)
    lines.push("(the index is catching up with the latest changes)");
  if (found.index.error) lines.push(`(index: ${found.index.error})`);
  printResult(args, found, lines.join("\n") || "No match.");
}

async function tokenCommand(args: string[]): Promise<void> {
  const [, action, needle, tokenId] = positionalArgs(args);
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
          `Shown once. Mount it with: BYEOL_TOKEN=<token> byeol mount --server ${created.server}${created.tls ? " --tls" : ""} --cache-dir <dir>.cache <dir>`,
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
