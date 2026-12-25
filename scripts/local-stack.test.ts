import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.each([
  ["down", "--hlep", "--purge"],
  ["up", "--purge", "--fresh"],
])(
  "local-stack %s refuses %s, a flag it does not have, and names %s",
  (command, flag, known): void => {
    // No stack in this home and no docker on this PATH, should the flag get through.
    const home = mkdtempSync(join(tmpdir(), "local-stack-"));
    try {
      const ran = Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "local-stack.ts"),
          command,
          flag,
        ],
        { env: { HOME: home } },
      );

      expect(ran.exitCode).toBe(2);
      expect(ran.stderr.toString()).toContain(`Unknown flag: ${flag}`);
      expect(ran.stderr.toString()).toContain(known);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);
