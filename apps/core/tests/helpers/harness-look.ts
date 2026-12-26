import { Buffer } from "node:buffer";

export interface FakeHarnessProcess {
  stdout: Uint8Array;
  stderr: Uint8Array;
  exitCode: number;
  running: boolean;
}

/** Whether a command is a look: the one exec that waits for output or the exit code. */
export function isHarnessLook(command: string): boolean {
  return command.includes("state=unknown");
}

/** Whether a look may wait in the guest, which holds up every other exec on a serial one. */
export function harnessLookWaits(command: string): boolean {
  return !command.includes('"$ticks" -lt 0 ]');
}

/** What a guest prints for a look at a fake process: its state, then both streams' next bytes. */
export function harnessLookOutput(
  command: string,
  process: FakeHarnessProcess | undefined,
): string {
  if (!process) return "unknown\n\n\n";
  const state = process.running ? "running" : `done ${process.exitCode}`;
  const tails = command.matchAll(/tail -c \+(\d+) (\S+) \| head -c (\d+)/g);
  const parts = [...tails].map(([, from, path, size]) => {
    const spool = /stdout|stderr/.exec(path!)?.[0];
    const start = Number(from) - 1;
    const bytes =
      spool === "stdout" || spool === "stderr"
        ? process[spool].subarray(start, start + Number(size))
        : new Uint8Array();

    return Buffer.from(bytes).toString("base64");
  });

  return `${[state, ...parts].join("\n")}\n`;
}
