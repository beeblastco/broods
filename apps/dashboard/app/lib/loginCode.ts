// The code `broods login` prints, worked out of its link the way the CLI does.

import { createHash } from "node:crypto";

const ALPHABET = "BCDFGHJKMNPQRSTVWXZ";

/** Whether what the person typed is the code their terminal shows for this link. */
export function isLoginCode(typed: string, codeChallenge: string): boolean {
  return (
    typed.toUpperCase().replace(/[^A-Z]/g, "") ===
    loginCode(codeChallenge).replace("-", "")
  );
}

export function loginCode(codeChallenge: string): string {
  const letters = Array.from(
    createHash("sha256").update(codeChallenge).digest().subarray(0, 8),
    (byte): string => ALPHABET[byte % ALPHABET.length]!,
  ).join("");

  return `${letters.slice(0, 4)}-${letters.slice(4)}`;
}
