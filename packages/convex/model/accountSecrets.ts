// Every Broods credential starts with `b`, so people and secret scanners can tell it apart.
export const ACCOUNT_KEY_PREFIX = "bask_";
export const CLI_TOKEN_PREFIX = "bcli_";
/** Refuses a write by a login lent to an agent whose conversation has read logs. */
export const READ_ONLY_AFTER_LOGS = {
  code: "read_only_after_logs",
  message:
    "This conversation read logs, so it is read-only. Propose the change for the user to apply. Reloading the page starts a new conversation.",
};
export const MACHINE_KEY_PREFIX = "bmac_";
export const PROJECT_KEY_PREFIX = "bpdk_";
export const RUNTIME_KEY_PREFIX = "bsk_";

export function createAccountSecret(): string {
  return randomToken(ACCOUNT_KEY_PREFIX);
}

export function keyHint(prefix: string, token: string): string {
  return `${prefix}…${token.slice(-4)}`;
}

export function randomToken(prefix: string, bytes = 32): string {
  const random = crypto.getRandomValues(new Uint8Array(bytes));
  let binary = "";
  for (const byte of random) binary += String.fromCharCode(byte);
  const base64url = btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  return `${prefix}${base64url}`;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );

  return hexFromBytes(new Uint8Array(digest));
}

export function hexFromBytes(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
