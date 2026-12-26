import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";

class FakeStream extends EventEmitter {
  destroyed = false;
  destroy(): void {
    this.destroyed = true;
  }
  setEncoding(): void {}
  pause(): void {}
  resume(): void {}
}

class FakeWritable extends EventEmitter {
  written: string[] = [];
  ended = false;
  onWrite: ((text: string) => void) | null = null;

  write(text: string): boolean {
    this.written.push(text);
    this.onWrite?.(text);

    return true;
  }

  end(): void {
    this.ended = true;
  }
}

class FakeChild extends EventEmitter {
  pid = 424242;
  frames = new FakeStream();
  stderr = new FakeStream();
  stdin = new FakeWritable();
  stdio: [null, null, null, FakeWritable, FakeStream] = [
    null,
    null,
    null,
    new FakeWritable(),
    this.frames,
  ];
  kill(): boolean {
    return true;
  }
}

interface ResponseSink {
  chunks: string[];
  ended: boolean;
  write: (chunk: string | Uint8Array) => boolean;
  end: () => void;
  once: () => void;
}

type HandlerEvent = Record<string, unknown>;
type Script = (child: FakeChild) => void;

const children: FakeChild[] = [];
const spawnMock = mock((): FakeChild => {
  const child = new FakeChild();
  child.stdin.onWrite = (): void => {
    const script = scripts.shift();
    if (script) queueMicrotask((): void => script(child));
  };
  children.push(child);

  return child;
});
const scripts: Script[] = [];

await mock.module("node:child_process", () => ({ spawn: spawnMock }));

// Lazy so the node:child_process mock above is in place first.
const { handler } =
  (await import("../../../../apps/lambda/handler.mjs")) as unknown as {
    handler: (event: unknown, stream: ResponseSink) => Promise<void>;
  };

const killSpy = spyOn(process, "kill").mockImplementation((): true => true);
const savedEnv = { ...process.env };

function sink(): ResponseSink {
  const stream: ResponseSink = {
    chunks: [],
    ended: false,
    write: (chunk: string | Uint8Array): boolean => {
      stream.chunks.push(
        typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(),
      );

      return true;
    },
    end: (): void => {
      stream.ended = true;
    },
    once: (): void => {},
  };

  return stream;
}

function event(tenant: string, extra: HandlerEvent = {}): HandlerEvent {
  return {
    toolName: "tool",
    tenantId: tenant,
    expectedSha256: "a".repeat(64),
    bundleSourceB64: Buffer.from("bundle").toString("base64"),
    ...extra,
  };
}

function say(lines: string): Script {
  return (child: FakeChild): void => {
    child.frames.emit("data", Buffer.from(lines));
  };
}

function die(
  stderr: string,
  code: number | null,
  signal: string | null = null,
): Script {
  return (child: FakeChild): void => {
    if (stderr) child.stderr.emit("data", stderr);
    child.emit("exit", code, signal);
    child.frames.emit("end");
  };
}

// The bundle's rejection stops the run first; the child dies only because it was killed.
function dieAfterRejection(): Script {
  return (child: FakeChild): void => {
    setTimeout((): void => die("", 1)(child), 5);
  };
}

async function invoke(input: unknown, script?: Script): Promise<string> {
  if (script) scripts.push(script);
  const stream = sink();
  await handler(input, stream);
  expect(stream.ended).toBe(true);

  return stream.chunks.join("");
}

beforeEach((): void => {
  delete process.env.LAMBDA_TASK_ROOT;
  delete process.env.MCP_CHILD_REUSE;
  delete process.env.MCP_CHILD_MAX_CALLS;
  delete process.env.MCP_CHILD_IDLE_SECONDS;
  delete process.env.TOOL_RUNNER_TIMEOUT_SECONDS;
  children.length = 0;
  scripts.length = 0;
});

afterEach((): void => {
  process.env = { ...savedEnv };
});

test.each([
  ["null", null],
  ["a string", "nope"],
  ["no tool name", { toolName: 3 }],
])("rejects %s", async (_name: string, input: unknown): Promise<void> => {
  expect(await invoke(input)).toContain("invalid mcp runner event");
});

test("reuses a warm child for the same tenant and bundle", async (): Promise<void> => {
  expect(await invoke(event("warm_a"), say('{"t":"end"}\n'))).toContain(
    '"end"',
  );
  const again = await invoke(
    event("warm_a"),
    say('{"t":"final","id":"1"}\n{"t":"end"}\n'),
  );

  expect(again).toContain('"final"');
  expect(children.length).toBe(1);
});

test.each([
  ["reuse off", { MCP_CHILD_REUSE: "0" }],
  ["call cap", { MCP_CHILD_MAX_CALLS: "1" }],
])(
  "spawns again with %s",
  async (_name: string, env: Record<string, string>): Promise<void> => {
    Object.assign(process.env, env);
    await invoke(event(`cold_${_name}`), say('{"t":"end"}\n'));
    await invoke(event(`cold_${_name}`), say('{"t":"end"}\n'));

    expect(children.length).toBe(2);
  },
);

test("no tenant means no reuse", async (): Promise<void> => {
  const input = {
    toolName: "tool",
    bundleSourceB64: Buffer.from("b").toString("base64"),
  };
  await invoke(input, say('{"t":"end"}\n'));
  await invoke(input, say('{"t":"end"}\n'));

  expect(children.length).toBe(2);
});

test("a batch error frame retires the child", async (): Promise<void> => {
  const text = await invoke(
    event("retire_a"),
    say('{"t":"error","error":"bad"}\n'),
  );
  await invoke(event("retire_a"), say('{"t":"end"}\n'));

  expect(text).toContain("bad");
  expect(children.length).toBe(2);
});

test("frames split across chunks still end the batch", async (): Promise<void> => {
  const split: Script = (child: FakeChild): void => {
    child.frames.emit("data", Buffer.from('{"t":"fin'));
    child.frames.emit("data", Buffer.from('al","id":"1"}\n{"t":"e'));
    child.frames.emit("data", Buffer.from('nd"}\ntrailing'));
  };

  expect(await invoke(event("split_a"), split)).not.toContain("trailing");
});

test.each([
  ["stderr", die("kaboom\n", 1), "kaboom"],
  ["exit code", die("", 7), "exited with code 7"],
  ["signal", die("", null, "SIGSEGV"), "killed by SIGSEGV"],
])(
  "child death reports %s",
  async (_name: string, script: Script, expected: string): Promise<void> => {
    expect(await invoke(event(`dead_${_name}`), script)).toContain(expected);
  },
);

test("a reused child that retired idle hands the batch to a new child", async (): Promise<void> => {
  await invoke(event("idle_a"), say('{"t":"end"}\n'));
  scripts.push(die("", 113));
  const text = await invoke(event("idle_a"), say('{"t":"end"}\n'));

  expect(text).toBe('{"t":"end"}\n');
  expect(children.length).toBe(2);
});

test("a warm child whose frames ended is not reused, though its exit is not reported yet", async (): Promise<void> => {
  await invoke(event("ended_a"), say('{"t":"end"}\n'));
  children[0]?.frames.emit("end");
  const text = await invoke(event("ended_a"), say('{"t":"end"}\n'));

  expect(text).toBe('{"t":"end"}\n');
  expect(children.length).toBe(2);
  expect(children[0]?.stdin.written.length).toBe(1);
});

test("the time limit settles a run whose child died but whose frames never end", async (): Promise<void> => {
  const timers = spyOn(globalThis, "setTimeout");
  const text = await invoke(event("held_a"), (child: FakeChild): void => {
    child.emit("exit", 1, null);
    const limit = timers.mock.calls[0]?.[0] as () => void;
    limit();
  });
  timers.mockRestore();

  expect(text).toContain("mcp server run timed out");
  expect(children[0]?.frames.destroyed).toBe(true);
});

test("the first reason to stop a run is the one it reports", async (): Promise<void> => {
  const timers = spyOn(globalThis, "setTimeout");
  const text = await invoke(
    { toolName: "tool", tenantId: "t", expectedSha256: "c".repeat(64) },
    (child: FakeChild): void => {
      const limit = timers.mock.calls[0]?.[0] as () => void;
      setImmediate((): void => {
        limit();
        die("", null, "SIGKILL")(child);
      });
    },
  );
  timers.mockRestore();

  expect(text).toContain("mcp runner event needs bundleUrl");
});

test("a child whose frames ended with its answer is retired", async (): Promise<void> => {
  await invoke(event("closed_a"), (child: FakeChild): void => {
    say('{"t":"end"}\n')(child);
    child.frames.emit("end");
  });

  expect(children[0]?.frames.destroyed).toBe(true);
});

test("a rerun gets only the time the first child left", async (): Promise<void> => {
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation((): number => now);
  const timers = spyOn(globalThis, "setTimeout");
  await invoke(event("clock_a"), say('{"t":"end"}\n'));
  timers.mockClear();
  scripts.push((child: FakeChild): void => {
    now += 10_000;
    die("", 113)(child);
  });
  await invoke(event("clock_a"), say('{"t":"end"}\n'));
  const delays = timers.mock.calls.map((call): unknown => call[1]);
  timers.mockRestore();
  clock.mockRestore();

  expect(delays).toEqual([30_000, 20_000]);
});

test("a rerun past the deadline times out without a new child", async (): Promise<void> => {
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation((): number => now);
  await invoke(event("late_b"), say('{"t":"end"}\n'));
  scripts.push((child: FakeChild): void => {
    now += 30_000;
    die("", 113)(child);
  });
  const text = await invoke(event("late_b"), say('{"t":"end"}\n'));
  clock.mockRestore();
  scripts.length = 0;

  expect(text).toBe('{"t":"error","error":"mcp server run timed out"}\n');
  expect(children.length).toBe(1);
});

test("a reused child that started the batch is not rerun, even on the idle exit code", async (): Promise<void> => {
  await invoke(event("started_a"), say('\n{"t":"end"}\n'));
  const text = await invoke(event("started_a"), (child: FakeChild): void => {
    say("\n")(child);
    die("", 113)(child);
  });

  expect(text).toBe(
    '{"t":"error","error":"mcp server process exited with code 113 before it answered"}\n',
  );
  expect(children.length).toBe(1);
});

test.each([
  ["with the first frame", ['\n{"t":"final","id":"1"}\n{"t":"end"}\n']],
  ["alone", ["\n", '{"t":"final","id":"1"}\n{"t":"end"}\n']],
  ["before a split frame", ['\n{"t":"fin', 'al","id":"1"}\n{"t":"e', 'nd"}\n']],
])(
  "the start marker is never forwarded when it comes %s",
  async (_name: string, chunks: string[]): Promise<void> => {
    const text = await invoke(
      event(`mark_${_name}`),
      (child: FakeChild): void => {
        for (const chunk of chunks) say(chunk)(child);
      },
    );

    expect(text).toBe('{"t":"final","id":"1"}\n{"t":"end"}\n');
  },
);

test("death after output ends the stream without an error", async (): Promise<void> => {
  const script: Script = (child: FakeChild): void => {
    child.frames.emit("data", Buffer.from('{"t":"chunk"}\n'));
    die("", 1)(child);
  };

  expect(await invoke(event("late_a"), script)).not.toContain('"error"');
});

test("a spawn error reports the failure", async (): Promise<void> => {
  const script: Script = (child: FakeChild): void => {
    child.emit("error", new Error("spawn EPERM"));
    child.frames.emit("end");
  };

  expect(await invoke(event("eperm_a"), script)).toContain("spawn EPERM");
});

test("a missing bundle source fails the run", async (): Promise<void> => {
  const text = await invoke(
    { toolName: "tool", tenantId: "t", expectedSha256: "b".repeat(64) },
    dieAfterRejection(),
  );

  expect(text).toContain("mcp runner event needs bundleUrl");
  expect(killSpy).toHaveBeenCalled();
});

test("downloads a bundle by url, and reports a bad status", async (): Promise<void> => {
  const savedFetch = globalThis.fetch;
  globalThis.fetch = mock(
    async (): Promise<Response> => new Response("code"),
  ) as unknown as typeof fetch;
  await invoke(
    { toolName: "tool", bundleUrl: "https://b.test/x.mjs" },
    say('{"t":"end"}\n'),
  );
  expect(children[0]?.stdio[3].ended).toBe(true);

  globalThis.fetch = mock(
    async (): Promise<Response> => new Response("no", { status: 403 }),
  ) as unknown as typeof fetch;
  const text = await invoke(
    { toolName: "tool", bundleUrl: "https://b.test/y.mjs" },
    dieAfterRejection(),
  );
  globalThis.fetch = savedFetch;

  expect(text).toContain("mcp server bundle fetch failed with HTTP 403");
});
