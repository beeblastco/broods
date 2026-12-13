import { spawnSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { text } from "node:stream/consumers";
import type { BroodsAccountClient, Repo } from "../account.ts";
import { accountAuth, accountClient, expirySeconds } from "./account.ts";
import {
  GLOBAL_OPTIONS,
  confirmed,
  hasFlag,
  optionValue,
  optionValues,
  positionalArgs,
  printResult,
} from "./utils.ts";

const CREDENTIALS_PATH = join(homedir(), ".broods", "git-credentials.json");
const HELPER_TOKEN_SECONDS = 3600;
// A cached token is reused only while it has this long left.
const HELPER_TOKEN_MARGIN_MS = 5 * 60 * 1000;
const GIT_PATH = /^\/?v1\/git\/([^/]+)\/([^/]+)\.git\/?/;

export const REPO_VERBS = [
  "list",
  "get",
  "create",
  "delete",
  "fork",
  "token",
  "ls",
  "cat",
  "log",
  "webhook",
  "setup-git",
  "credential",
] as const;
export const REPO_HELP = `Usage: broods repo <verb> [repo] [args]

Git repos Broods hosts, each on its own disk. git reaches one over HTTPS with a
repo token, never your login or account key. <repo> is a repo id or name.

Repos:
  list                                   Repos in the account with their remote URLs
  get <repo>                             One repo
  create <name> [--default-branch <b>]   A new empty repo (default branch main)
  delete <repo> [--cascade]              Delete it and its files now; --cascade deletes its forks first
  fork <repo> <name> [--ref <ref>]       A copy of every branch, tag and LFS object, ready at once;
                                         --ref points the fork's default branch there

Git:
  setup-git                              Let git sign in to this deployment's repos with your
                                         broods login (a credential helper in ~/.gitconfig)
  credential get                         The helper git runs; BROODS_GIT_TOKEN wins when set
  token create <repo>                    A token for git and Git LFS on this repo only, read-only
                                         unless --write (--name, --expires up to 24h, default 1h)
  token list <repo>                      Its tokens: active, expired or revoked
  token revoke <repo> <token-id>         Refuse the token from now on

Read without a clone:
  ls <repo> [path] [--ref <ref>]         Files and folders at a ref (default: the default branch)
  cat <repo> <path> [--ref <ref>]        Print a file; --lfs prints an LFS file's content
  log <repo> [--ref <ref>] [--limit n]   Commits, newest first

Push events:
  webhook list                           The account's git webhooks
  webhook add <url> [--repo <repo>]...   POST a signed git.push event per push; the secret is shown once
  webhook remove <webhook-id>            Stop sending to it

Options:
  --output <json|text>  Force JSON or text output
  --json                Print the result as JSON
  --yes                 Skip the delete confirmation

${GLOBAL_OPTIONS}`;

export async function repoCommand(args: string[]): Promise<void> {
  const [verb, needle, ...rest] = positionalArgs(args);
  if (verb === undefined) {
    console.log(REPO_HELP);

    return;
  }
  if (!REPO_VERBS.some((known): boolean => known === verb))
    throw new Error(`Unknown repo verb: ${verb}\n\n${REPO_HELP}`);
  if (verb === "credential") return await credential(args, needle);
  if (verb === "setup-git") return await setupGit(args);
  const client = await accountClient(args);
  switch (verb) {
    case "list": {
      const repos = await client.listRepos();
      printResult(
        args,
        { repos: repos },
        repos.map(repoLine).join("\n") || "No repos.",
      );

      return;
    }
    case "create": {
      if (!needle) throw new Error(`Missing name.\n\n${REPO_HELP}`);
      const repo = await client.createRepo({
        name: needle,
        ...(optionValue(args, "--default-branch")
          ? { defaultBranch: optionValue(args, "--default-branch") }
          : {}),
      });
      printResult(args, repo, `Created ${repo.name}: ${repo.remoteUrl}`);

      return;
    }
    case "webhook":
      return await webhookCommand(args, client, needle, rest[0]);
  }
  if (!needle) throw new Error(`Missing repo.\n\n${REPO_HELP}`);
  switch (verb) {
    case "get": {
      const repo = await client.getRepo(needle);
      if (!repo) throw new Error(`No repo ${needle}.`);
      printResult(args, repo, repoLine(repo));

      return;
    }
    case "delete": {
      if (!(await confirmed(args, `Delete repo ${needle} and its files?`)))
        return;
      const deleted = await client.deleteRepo(needle, {
        cascade: hasFlag(args, "--cascade"),
      });
      if (!deleted) throw new Error(`No repo ${needle}.`);
      printResult(args, deleted, `Deleted ${deleted.deleted.length} repo(s)`);

      return;
    }
    case "fork": {
      const name = rest[0];
      if (!name) throw new Error(`Missing fork name.\n\n${REPO_HELP}`);
      const ref = optionValue(args, "--ref");
      const fork = await client.forkRepo(needle, {
        name: name,
        ...(ref ? { ref: ref } : {}),
      });
      printResult(args, fork, `Forked into ${fork.name}: ${fork.remoteUrl}`);

      return;
    }
    case "token":
      return await tokenCommand(args, client, needle, rest);
    case "ls": {
      const ref = optionValue(args, "--ref");
      const listing = await client.repoTree(needle, {
        ...(ref ? { ref: ref } : {}),
        ...(rest[0] ? { path: rest[0] } : {}),
      });
      printResult(
        args,
        listing,
        listing.entries
          .map(
            (entry): string =>
              `${entry.type === "tree" ? `${entry.path}/` : entry.path}`,
          )
          .join("\n"),
      );

      return;
    }
    case "cat": {
      if (!rest[0]) throw new Error(`Missing path.\n\n${REPO_HELP}`);
      const ref = optionValue(args, "--ref");
      const file = await client.readRepoFile(needle, rest[0], {
        ...(ref ? { ref: ref } : {}),
        ...(hasFlag(args, "--lfs") ? { lfs: "resolve" as const } : {}),
      });
      if (!file) throw new Error(`No file ${rest[0]} in ${needle}.`);
      process.stdout.write(new Uint8Array(await file.arrayBuffer()));

      return;
    }
    case "log": {
      const ref = optionValue(args, "--ref");
      const limit = Number(optionValue(args, "--limit") ?? 20);
      const log = await client.repoLog(needle, {
        ...(ref ? { ref: ref } : {}),
        limit: limit,
      });
      printResult(
        args,
        log,
        log.commits
          .map(
            (commit): string =>
              `${commit.sha.slice(0, 12)}  ${commit.author.date}  ${commit.author.name}  ${commit.message.split("\n")[0]}`,
          )
          .join("\n") || "No commits.",
      );

      return;
    }
  }
}

// git's credential protocol: key=value lines in, username and password out.
async function credential(
  args: string[],
  action: string | undefined,
): Promise<void> {
  const input = await text(process.stdin);
  if (action !== "get") return;
  const fields = new Map(
    input
      .split("\n")
      .map((line): [string, string] => {
        const equals = line.indexOf("=");

        return [line.slice(0, equals), line.slice(equals + 1)];
      })
      .filter(([key]): boolean => key !== ""),
  );
  const fixed = process.env.BROODS_GIT_TOKEN;
  if (fixed) {
    process.stdout.write(`username=broods\npassword=${fixed}\n`);

    return;
  }
  const [, , name] = GIT_PATH.exec(fields.get("path") ?? "") ?? [];
  if (!name) return;
  const remote = `${fields.get("protocol")}://${fields.get("host")}/${fields.get("path")}`;
  const cached = await cachedTokens();
  const hit = cached[remote];
  if (hit && hit.expiresAt - Date.now() > HELPER_TOKEN_MARGIN_MS) {
    process.stdout.write(`username=broods\npassword=${hit.token}\n`);

    return;
  }
  const client = await accountClient(args);
  const token = await client.createRepoToken(decodeURIComponent(name), {
    name: "git credential helper",
    write: true,
    ttlSeconds: HELPER_TOKEN_SECONDS,
  });
  const now = Date.now();
  await saveTokens({
    ...Object.fromEntries(
      Object.entries(cached).filter(
        ([, entry]): boolean => entry.expiresAt > now,
      ),
    ),
    [remote]: { token: token.token, expiresAt: token.expiresAt },
  });
  process.stdout.write(`username=broods\npassword=${token.token}\n`);
}

async function cachedTokens(): Promise<
  Record<string, { token: string; expiresAt: number }>
> {
  try {
    return JSON.parse(await readFile(CREDENTIALS_PATH, "utf8"));
  } catch {
    return {};
  }
}

function repoLine(repo: Repo): string {
  return `${repo.repoId}  ${repo.name}  ${repo.remoteUrl}${repo.forkOf ? `  (fork of ${repo.forkOf})` : ""}`;
}

async function saveTokens(
  tokens: Record<string, { token: string; expiresAt: number }>,
): Promise<void> {
  await mkdir(dirname(CREDENTIALS_PATH), { recursive: true });
  await writeFile(CREDENTIALS_PATH, JSON.stringify(tokens), { mode: 0o600 });
  await chmod(CREDENTIALS_PATH, 0o600);
}

async function setupGit(args: string[]): Promise<void> {
  const origin = new URL((await accountAuth(args)).baseUrl).origin;
  const helper = `!'${process.argv[0]}' '${process.argv[1]}' repo credential`;
  // An empty helper first drops any other helper git would ask for this server.
  for (const [mode, key, value] of [
    ["--replace-all", `credential.${origin}.helper`, ""],
    ["--add", `credential.${origin}.helper`, helper],
    ["--replace-all", `credential.${origin}.useHttpPath`, "true"],
  ] as const) {
    const result = spawnSync("git", ["config", "--global", mode, key, value], {
      stdio: "inherit",
    });
    if (result.status !== 0) throw new Error(`git config ${key} failed`);
  }
  printResult(
    args,
    { origin: origin },
    `git now signs in to ${origin} repos with your broods login.`,
  );
}

async function tokenCommand(
  args: string[],
  client: BroodsAccountClient,
  repo: string,
  rest: string[],
): Promise<void> {
  const [action, tokenId] = rest;
  switch (action) {
    case "create": {
      const expires = optionValue(args, "--expires");
      const created = await client.createRepoToken(repo, {
        name:
          optionValue(args, "--name") ?? `token ${new Date().toISOString()}`,
        write: hasFlag(args, "--write"),
        ...(expires ? { ttlSeconds: expirySeconds(expires) } : {}),
      });
      printResult(
        args,
        created,
        [
          created.token,
          `Shown once. git takes it as the password, any username, for ${created.remoteUrl}`,
        ].join("\n"),
      );

      return;
    }
    case "list": {
      const tokens = await client.listRepoTokens(repo);
      printResult(
        args,
        { tokens: tokens },
        tokens
          .map(
            (token): string =>
              `${token.tokenId}  ${token.status}  ${token.write ? "write" : "read "}  ${token.name}  until ${new Date(token.expiresAt).toISOString()}`,
          )
          .join("\n") || "No tokens.",
      );

      return;
    }
    case "revoke": {
      if (!tokenId) throw new Error(`Missing token id.\n\n${REPO_HELP}`);
      const revoked = await client.revokeRepoToken(repo, tokenId);
      if (!revoked) throw new Error(`No token ${tokenId}.`);
      printResult(args, revoked, `Revoked ${revoked.name}`);

      return;
    }
  }
  throw new Error(
    `Unknown token action: ${action ?? "(none)"}\n\n${REPO_HELP}`,
  );
}

async function webhookCommand(
  args: string[],
  client: BroodsAccountClient,
  action: string | undefined,
  value: string | undefined,
): Promise<void> {
  switch (action) {
    case "list": {
      const webhooks = await client.listGitWebhooks();
      printResult(
        args,
        { webhooks: webhooks },
        webhooks
          .map(
            (hook): string =>
              `${hook.webhookId}  ${hook.url}  ${hook.repoIds?.join(",") ?? "all repos"}${hook.lastError ? `  last error: ${hook.lastError}` : ""}`,
          )
          .join("\n") || "No git webhooks.",
      );

      return;
    }
    case "add": {
      if (!value) throw new Error(`Missing url.\n\n${REPO_HELP}`);
      const repos = optionValues(args, "--repo");
      const created = await client.createGitWebhook({
        url: value,
        ...(repos.length > 0 ? { repos: repos } : {}),
      });
      printResult(
        args,
        created,
        `${created.webhookId}\nSigning secret, shown once: ${created.secret}`,
      );

      return;
    }
    case "remove": {
      if (!value) throw new Error(`Missing webhook id.\n\n${REPO_HELP}`);
      if (!(await client.deleteGitWebhook(value)))
        throw new Error(`No git webhook ${value}.`);
      printResult(args, { deleted: true }, `Removed ${value}`);

      return;
    }
  }
  throw new Error(
    `Unknown webhook action: ${action ?? "(none)"}\n\n${REPO_HELP}`,
  );
}
