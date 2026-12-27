import { spawnSync } from "node:child_process";
import type { StageDeployInfo } from "../../../convex/model/stageDeploy.ts";

/** What a deploy says about the commit it came from; empty outside a git checkout. */
export function readDeployInfo(cwd: string): StageDeployInfo {
  const git = (...args: string[]): string | undefined => {
    const run = spawnSync("git", args, { cwd: cwd, encoding: "utf8" });

    return run.status === 0 ? run.stdout.trim() : undefined;
  };
  const ci = process.env.GITHUB_ACTIONS === "true";
  const commitSha = git("rev-parse", "HEAD");
  const branch = ci
    ? process.env.GITHUB_REF_NAME
    : git("rev-parse", "--abbrev-ref", "HEAD");
  const subject = git("log", "-1", "--pretty=%s");
  // By code point: a cut through an emoji leaves half a character.
  const title = subject && Array.from(subject).slice(0, 200).join("");

  return {
    ...(title ? { title: title } : {}),
    ...(commitSha && /^[0-9a-f]{40}$/.test(commitSha)
      ? { commitSha: commitSha }
      : {}),
    ...(branch && branch !== "HEAD" ? { branch: branch.slice(0, 200) } : {}),
    ...(git("status", "--porcelain") ? { dirty: true } : {}),
    ...(ci ? { ci: true } : {}),
  };
}
