// A short-lived repository token reaches one git command through that exec's environment, never
// the command text, the remote URL or .git/config.

import { shellQuote } from "./sandbox/utils.ts";

const TOKEN_ENV = "BROODS_GIT_TOKEN";

export interface GitRemoteCommand {
  command: string;
  env: Record<string, string>;
}

/** `https://github.com` for GitHub, the API's origin for GitHub Enterprise. */
export function gitWebBase(apiUrl: string | undefined): string {
  const url = new URL(apiUrl ?? "https://api.github.com");

  return url.hostname === "api.github.com" ? "https://github.com" : url.origin;
}

/** Clones `repo` into `dir`; the read token answers only this command's credential asks. */
export function gitCloneCommand(
  webBase: string,
  repo: string,
  dir: string,
  token: string,
): GitRemoteCommand {
  return {
    command: `git clone --quiet -- ${shellQuote(`${webBase}/${repo}.git`)} ${shellQuote(dir)}`,
    env: credentialEnv(webBase, token),
  };
}

/**
 * Pushes HEAD of the clone in `dir` to `branch` and nowhere else: the command, not the agent,
 * names the target, and the clone's hooks are off while the write token is there.
 */
export function gitPushCommand(
  webBase: string,
  repo: string,
  dir: string,
  branch: string,
  token: string,
): GitRemoteCommand {
  return {
    command: `git -C ${shellQuote(dir)} -c core.hooksPath=/dev/null push --no-verify --porcelain -- ${shellQuote(`${webBase}/${repo}.git`)} ${shellQuote(`HEAD:refs/heads/${branch}`)}`,
    env: credentialEnv(webBase, token),
  };
}

/** `broods/<run>`, with what a branch name cannot hold replaced. */
export function runBranch(runId: string): string {
  return `broods/${runId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "") || "run"}`;
}

// An empty helper first drops any the clone's own config names. Ours answers only its host, so a
// URL rewrite in that config never carries the token elsewhere; curl tracing stays off.
function credentialEnv(webBase: string, token: string): Record<string, string> {
  const host = new URL(webBase).host;

  return {
    [TOKEN_ENV]: token,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "credential.helper",
    GIT_CONFIG_VALUE_1: `!f() { test "$1" = get || exit 0; ok=; while read -r line; do [ "$line" = "host=${host}" ] && ok=1; done; [ -n "$ok" ] && printf 'username=x-access-token\\npassword=%s\\n' "$${TOKEN_ENV}"; }; f`,
    GIT_TERMINAL_PROMPT: "0",
    GIT_TRACE: "0",
    GIT_TRACE_CURL: "0",
    GIT_CURL_VERBOSE: "0",
  };
}
