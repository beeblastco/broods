import { Buffer } from "node:buffer";

export interface FakeHarnessProcess {
  stdout: Uint8Array;
  stderr: Uint8Array;
  exitCode: number;
  running: boolean;
}

/** Whether a command is a look: the exec that asks for the state and both streams' next bytes. */
export function isHarnessLook(command: string): boolean {
  return command.includes("echo unknown");
}

/** What a guest prints for a look at a fake process: state, sizes, streams, end. */
export function harnessLookOutput(
  command: string,
  process: FakeHarnessProcess | undefined,
): string {
  if (!process) return "unknown\n0\n0\n\n\nend\n";
  const parts = command
    .split("\n")
    .slice(-3, -1)
    .map((line, index) => {
      const tail = /tail -c \+(\d+) .* head -c (\d+)/.exec(line);
      const start = Number(tail?.[1] ?? 1) - 1;
      const spool = index === 0 ? process.stdout : process.stderr;

      return Buffer.from(
        spool.subarray(start, start + Number(tail?.[2] ?? 0)),
      ).toString("base64");
    });
  const state = process.running ? "running" : `done ${process.exitCode}`;

  const sizes = [process.stdout.byteLength, process.stderr.byteLength];

  return `${[state, ...sizes, ...parts, "end"].join("\n")}\n`;
}
