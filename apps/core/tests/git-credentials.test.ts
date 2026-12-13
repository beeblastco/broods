import { afterAll, afterEach, beforeAll, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  gitCloneCommand,
  gitPushCommand,
  gitWebBase,
  runBranch,
} from "../src/harness/git-credentials.ts";
import { mintRepoToken } from "../src/shared/github-channel.ts";

const READ_TOKEN = "ghs_readtokenreadtoken";
const WRITE_TOKEN = "ghs_writetokenwritetoken";
const PRIVATE_KEY = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;
const realFetch = globalThis.fetch;
let root: string;

beforeAll((): void => {
  root = mkdtempSync(join(tmpdir(), "broods-git-"));
  const origin = join(root, "remote", "owner", "repo.git");
  const seed = join(root, "seed");
  sh(`git init --quiet --bare ${origin}`, root);
  sh(
    `git init --quiet ${seed} && cd ${seed} && echo hi > a.txt && git add a.txt && git -c user.name=t -c user.email=t@t commit --quiet -m one && git push --quiet ${origin} HEAD:refs/heads/main`,
    root,
  );
  sh(`git --git-dir=${origin} symbolic-ref HEAD refs/heads/main`, root);
});

afterAll((): void => {
  rmSync(root, { recursive: true, force: true });
});

afterEach((): void => {
  globalThis.fetch = realFetch;
});

it("mints a token for the one repository with contents access and nothing else", async () => {
  const calls: { url: string; body: unknown }[] = [];
  globalThis.fetch = (async (
    url: string,
    init?: RequestInit,
  ): Promise<Response> => {
    calls.push({
      url: url,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });

    return url.endsWith("/installation")
      ? Response.json({ id: 7 })
      : Response.json({ token: READ_TOKEN }, { status: 201 });
  }) as typeof fetch;

  const token = await mintRepoToken({
    appId: "1",
    privateKey: PRIVATE_KEY,
    repo: "owner/repo",
    access: "read",
  });

  expect(token).toBe(READ_TOKEN);
  expect(calls).toEqual([
    { url: "https://api.github.com/repos/owner/repo/installation", body: null },
    {
      url: "https://api.github.com/app/installations/7/access_tokens",
      body: { repositories: ["repo"], permissions: { contents: "read" } },
    },
  ]);
  await expect(
    mintRepoToken({
      appId: "1",
      privateKey: PRIVATE_KEY,
      repo: "owner/../x",
      access: "write",
    }),
  ).rejects.toThrow("repo must be owner/name");
});

it("the read token reaches only the clone exec, and .git/config holds no token after it", () => {
  const work = join(root, "clone-work");
  sh(`mkdir -p ${work}`, root);
  const clone = gitCloneCommand(
    `file://${join(root, "remote")}`,
    "owner/repo",
    "repo",
    READ_TOKEN,
  );
  const ran = sh(clone.command, work, clone.env);
  const config = readFileSync(join(work, "repo", ".git", "config"), "utf8");

  expect(ran.exitCode).toBe(0);
  expect(clone.command).not.toContain(READ_TOKEN);
  expect(clone.env.BROODS_GIT_TOKEN).toBe(READ_TOKEN);
  expect(config).not.toContain(READ_TOKEN);
  expect(config).not.toContain("credential");
  expect(readFileSync(join(work, "repo", "a.txt"), "utf8")).toBe("hi\n");
});

it("the credential helper answers only its own host", () => {
  const { env } = gitCloneCommand(
    "https://github.com",
    "owner/repo",
    "repo",
    READ_TOKEN,
  );
  const ask = (host: string): string =>
    sh(
      `printf 'protocol=https\\nhost=${host}\\n\\n' | git credential fill`,
      root,
      env,
    ).stdout;

  expect(ask("github.com")).toContain(`password=${READ_TOKEN}`);
  expect(ask("evil.example")).not.toContain(READ_TOKEN);
});

it("a push exec gets the write token and lands on the run's branch with the clone's hooks off", () => {
  const work = join(root, "push-work");
  const base = `file://${join(root, "remote")}`;
  sh(`git clone --quiet ${base}/owner/repo.git ${work}`, root);
  writeFileSync(
    join(work, ".git", "hooks", "pre-push"),
    `#!/bin/sh\ntouch ${join(root, "hook-ran")}\nexit 1\n`,
    { mode: 0o755 },
  );
  sh(
    "echo two > b.txt && git add b.txt && git -c user.name=t -c user.email=t@t commit --quiet -m two",
    work,
  );
  const branch = runBranch("evt:123/abc");
  const push = gitPushCommand(base, "owner/repo", ".", branch, WRITE_TOKEN);
  const ran = sh(push.command, work, push.env);
  const pushed = sh(
    `git --git-dir=${join(root, "remote", "owner", "repo.git")} for-each-ref --format='%(refname)'`,
    root,
  ).stdout;

  expect(branch).toBe("broods/evt-123-abc");
  expect(ran.exitCode).toBe(0);
  expect(push.env.BROODS_GIT_TOKEN).toBe(WRITE_TOKEN);
  expect(push.command).not.toContain(WRITE_TOKEN);
  expect(push.command).toContain("'HEAD:refs/heads/broods/evt-123-abc'");
  expect(pushed).toContain("refs/heads/broods/evt-123-abc");
  expect(pushed).toContain("refs/heads/main");
  expect(sh(`test -e ${join(root, "hook-ran")}`, root).exitCode).toBe(1);
  expect(gitWebBase(undefined)).toBe("https://github.com");
  expect(gitWebBase("https://ghe.example.com/api/v3")).toBe(
    "https://ghe.example.com",
  );
});

function sh(
  command: string,
  cwd: string,
  env: Record<string, string> = {},
): { exitCode: number; stdout: string } {
  const result = Bun.spawnSync(["bash", "-c", command], {
    cwd: cwd,
    env: { ...process.env, ...env },
  });

  return { exitCode: result.exitCode, stdout: result.stdout.toString() };
}
