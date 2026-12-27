import { ClientError } from "@broods/convex/model/clientError";
import { listRunningSandboxKeys } from "../../shared/convex/sandbox-instances.ts";
import { positiveIntegerEnv } from "../../shared/env.ts";
import { toErrorMessage } from "../../shared/errors.ts";
import { logWarn } from "../../shared/log.ts";

const MAX_ACCOUNT_SANDBOXES = positiveIntegerEnv("MAX_ACCOUNT_SANDBOXES", 200);

interface AccountSandboxes {
  /** Reserved sandboxes that may be running, by reservation key. Read again before a refusal. */
  reserved?: Set<string>;
  /** The key of each call in progress; none for a sandbox that ends with its call. */
  calls: Set<{ key?: string }>;
  reading?: Promise<boolean>;
}

// Whole only while core is a single replica (.claude/rules/core.md).
const accounts = new Map<string, AccountSandboxes>();

/**
 * Counts the sandbox a call is about to use, and throws when that would be one more than
 * `MAX_ACCOUNT_SANDBOXES`. Returns the end of the call. No `key` means it ends with the call.
 */
export async function holdSandbox(
  accountId: string,
  key?: string,
): Promise<() => void> {
  const account = accounts.get(accountId) ?? { calls: new Set() };
  accounts.set(accountId, account);
  // Fails open, like the budget check: this is a ceiling, not an auth check.
  if (
    !fits(account, key) &&
    (await readRunning(accountId, account)) &&
    !fits(account, key)
  ) {
    throw new ClientError(
      `This account already runs ${MAX_ACCOUNT_SANDBOXES} sandboxes, the most it can run at once. Stop or delete the ones you no longer need, or set a shorter lifecycle.idleTimeoutSeconds, then try again.`,
      "conflict",
    );
  }
  const call = key === undefined ? {} : { key: key };
  account.calls.add(call);
  if (key !== undefined) account.reserved?.add(key);

  return (): void => {
    account.calls.delete(call);
  };
}

function fits(account: AccountSandboxes, key: string | undefined): boolean {
  if (!account.reserved) return false;
  if (key !== undefined && account.reserved.has(key)) return true;
  const oneCall = [...account.calls].filter(
    (call): boolean => call.key === undefined,
  );

  return account.reserved.size + oneCall.length < MAX_ACCOUNT_SANDBOXES;
}

// One read at a time, shared by the calls that wait for it. False when it failed.
function readRunning(
  accountId: string,
  account: AccountSandboxes,
): Promise<boolean> {
  account.reading ??= loadRunning(accountId, account)
    .then((): boolean => true)
    .catch((error: unknown): boolean => {
      logWarn("Running sandbox count failed; admitting", {
        accountId: accountId,
        error: toErrorMessage(error),
      });

      return false;
    })
    .finally((): void => {
      account.reading = undefined;
    });

  return account.reading;
}

// Calls in progress are added: their sandbox may not have its row yet.
async function loadRunning(
  accountId: string,
  account: AccountSandboxes,
): Promise<void> {
  account.reserved = new Set(await listRunningSandboxKeys(accountId));
  for (const { key } of account.calls) {
    if (key !== undefined) account.reserved.add(key);
  }
}
