import { ClientError } from "./clientError";

export const GIT_TOKEN_PREFIX = "bgt_";
export const GIT_DEFAULT_BRANCH = "main";
export const GIT_TOKEN_MAX_TTL_SECONDS = 24 * 60 * 60;
export const GIT_TOKEN_DEFAULT_TTL_SECONDS = 60 * 60;
export const GIT_ZERO_SHA = "0".repeat(40);

const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
// A branch name git itself would take, kept to what a URL and a ref path carry plainly.
const BRANCH_NAME =
  /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*\/$)(?!.*\.lock$)[A-Za-z0-9._/-]{1,200}$/;

export function normalizeRepoName(value: unknown): string {
  if (
    typeof value !== "string" ||
    !REPO_NAME.test(value) ||
    value === "." ||
    value === ".."
  )
    throw new ClientError(
      "Repo name must be 1 to 100 letters, digits, '.', '_' or '-'",
    );

  return value;
}

export function normalizeBranchName(value: unknown, label: string): string {
  if (typeof value !== "string" || !BRANCH_NAME.test(value))
    throw new ClientError(`${label} is not a valid branch name`);

  return value;
}
