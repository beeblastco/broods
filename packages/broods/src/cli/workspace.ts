import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import type { BroodsAccountClient } from "../account.ts";
import { accountClient, expirySeconds } from "./account.ts";
import {
  GLOBAL_OPTIONS,
  optionValue,
  pickId,
  confirmed,
  printResult,
  positionalArgs,
  wantsJson,
} from "./utils.ts";

const CAT_LINK_SECONDS = 60;
const LINK_SECONDS = 86_400;

export const WORKSPACE_VERBS = [
  "list",
  "get",
  "create",
  "delete",
  "ls",
  "put",
  "cat",
  "link",
  "mv",
  "rm",
] as const;
export const WORKSPACE_HELP = `Usage: broods workspace <verb> [workspace] [args]

A workspace is a shared disk that agents' sandboxes mount. <workspace> is a
workspace id or name.

Workspaces:
  list                                   Workspaces in the account
  get <workspace>                        One workspace with its config
  create <name> [--description <text>]   A new workspace
  delete <workspace>                     Delete it and its files

Files:
  ls <workspace> [prefix]                Files and folders, optionally under a prefix
  put <workspace> <path> [file]          Upload a local file, or stdin when the file is - or left out
  cat <workspace> <path>                 Print a file to stdout
  link <workspace> <path>                A download link anyone holding it can use (--expires, default 1d)
  mv <workspace> <path> <new-path>       Rename a file or folder
  rm <workspace> <path>                  Delete a file or folder

Every verb but cat prints JSON when stdout is not a terminal; cat prints the
file's own bytes.

Options:
  --output <json|text>  Force JSON or text output
  --json                Print the result as JSON
  --expires <time>      With link: how long it lives, like 12h or 7d, up to 30d
  --yes                 Skip the delete confirmation

${GLOBAL_OPTIONS}`;

export async function workspaceCommand(args: string[]): Promise<void> {
  // Throws on a bad --output before any verb changes something.
  wantsJson(args);
  const [verb, needle, ...rest] = positionalArgs(args);
  switch (verb) {
    case "list":
      return await listWorkspaces(args);
    case "create":
      return await createWorkspace(args, needle);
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
    case "delete":
      return await deleteWorkspace(args, client, workspaceId, needle);
    case "ls":
      return await listFiles(args, client, workspaceId, path);
  }
  if (!path) throw new Error(`Missing path.\n\n${WORKSPACE_HELP}`);
  switch (verb) {
    case "put":
      return await putFile(args, client, workspaceId, path, target);
    case "cat":
      return await catFile(client, workspaceId, path);
    case "link":
      return await linkFile(args, client, workspaceId, path);
    case "rm": {
      const deleted = await client.deleteWorkspaceFile(workspaceId, path);
      if (deleted === 0) throw new Error(`No file or folder ${path}.`);
      printResult(args, { deleted: deleted }, `Deleted ${path}`);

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
  const link = await client.createWorkspaceDownloadLink(workspaceId, path, {
    expiresInSeconds: CAT_LINK_SECONDS,
  });
  if (!link) throw new Error(`No file ${path}.`);
  const response = await fetch(link.url);
  if (!response.ok || !response.body)
    throw new Error(
      `Could not read ${path}: HTTP ${response.status} ${await response.text()}`,
    );
  await pipeline(Readable.fromWeb(response.body), process.stdout);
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
  if (!(await confirmed(args, `Delete workspace ${needle} and its files?`)))
    return;
  const deleted = await client.deleteWorkspace(workspaceId);
  if (!deleted) throw new Error(`No workspace ${needle}.`);
  printResult(
    args,
    { deleted: deleted, workspaceId: workspaceId },
    `Deleted workspace ${needle}`,
  );
}

// An id, or a name only one of the account's workspaces has.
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

async function getWorkspace(
  args: string[],
  client: BroodsAccountClient,
  workspaceId: string,
): Promise<void> {
  const workspace = await client.getWorkspace(workspaceId);
  if (!workspace) throw new Error(`No workspace ${workspaceId}.`);
  printResult(
    args,
    workspace,
    [
      `${workspace.name} (${workspace.workspaceId})`,
      ...(workspace.description ? [workspace.description] : []),
      `created ${workspace.createdAt}, updated ${workspace.updatedAt}`,
      JSON.stringify(workspace.config, null, 2),
    ].join("\n"),
  );
}

async function linkFile(
  args: string[],
  client: BroodsAccountClient,
  workspaceId: string,
  path: string,
): Promise<void> {
  const expires = optionValue(args, "--expires");
  const link = await client.createWorkspaceDownloadLink(workspaceId, path, {
    expiresInSeconds: expires ? expirySeconds(expires) : LINK_SECONDS,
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

async function putFile(
  args: string[],
  client: BroodsAccountClient,
  workspaceId: string,
  path: string,
  source: string | undefined,
): Promise<void> {
  const stdin = source === undefined || source === "-";
  if (stdin && path.endsWith("/"))
    throw new Error(`Stdin has no file name. Add one after ${path}`);
  const content = stdin ? await buffer(process.stdin) : await readFile(source);
  const target =
    !stdin && path.endsWith("/") ? `${path}${basename(source)}` : path;
  const file = await client.uploadWorkspaceFile(workspaceId, {
    path: target,
    contentBase64: content.toString("base64"),
  });
  printResult(args, file, `Wrote ${file.path} (${content.length} bytes)`);
}
