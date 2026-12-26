import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";
import type { BuildOptions } from "esbuild";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// It throws outside a server build, so it is stubbed before the route loads.
await mock.module("server-only", () => ({}));
// The route picks its sign-in mode on load, and a self-hosting checkout sets this.
delete process.env.BROODS_SESSION_SIGNING_KEY;
const authkit = await import("@workos-inc/authkit-nextjs");
const { POST } = await import("../app/api/mcp/bundle/route");
// After the route, which sets the program esbuild starts.
const esbuild = await import("esbuild");

type AuthResult = Awaited<ReturnType<typeof authkit.withAuth>>;

const SESSION_MODULE = "@/app/lib/selfHostSession";
const SOURCE = "console.log(1);";
const TOO_COMPLEX =
  "MCP server is too complex to build here, simplify the code or deploy it with broods deploy";

beforeEach(() => signInAs("user_1"));

afterEach(() => {
  jest.useRealTimers();
  mock.restore();
});

describe("mcp bundle route", () => {
  test("bundles a literal import of an allowed package", async () => {
    const response = await post(
      'import { z } from "zod"; console.log(z.string());',
    );
    const body = (await response.json()) as { bundle?: string };

    expect(response.status).toBe(200);
    expect(body.bundle).toContain("console.log");
  });

  test("refuses a computed import path and returns no file contents", async () => {
    // Run from apps/dashboard, so ./package.json is real and a leak would show its name.
    const response = await post(
      'const name = "package"; console.log(await import("./" + name + ".json"));',
    );
    const text = await response.text();

    expect(response.status).toBe(422);
    expect(text).not.toContain("bundle");
    expect(text).not.toContain("@broods/dashboard");
  });

  test("refuses a computed path into node_modules", async () => {
    const response = await post(
      'const name = "package"; console.log(require(`./node_modules/zod/${name}.json`));',
    );

    expect(response.status).toBe(422);
  });

  test("bundles only the submitted source and packages", async () => {
    const folder = await mkdtemp(join(tmpdir(), "mcp-bundle-"));
    for (const file of ["a.js", "a.json", "a.unknown"]) {
      await writeFile(join(folder, file), '"file text"');
    }
    const root = `enum Path { a = "../../../../../../../../", b = \`\${a}\${a}\${a}\${a}\`, c = \`\${b}\${b}\${b}\${b}\${b}\${b}\${b}\${b}\` }
const x = process.argv[2];`;
    const path = folder.slice(1);
    try {
      for (const source of [
        `import("${"../".repeat(64)}${path}/" + x + ".js");`,
        `${root} import(Path.c + "${path}/" + x);`,
        `${root} import(Path.c + "${path}/" + x + ".js");`,
        `${root} require(Path.c + "${path}/" + x + ".json");`,
        `${root} import(Path.c + "${path}/" + x + ".unknown");`,
        `${root} import(Path.c + "${path}/" + x + ".js", { with: { type: "text" } });`,
        `${root} import(Path.c + "${path}/" + x + ".none");`,
        `${root} import(Path.c + "${process.cwd().slice(1)}/node_modules/zod/" + x + ".json");`,
        `import("${folder}/a.js");`,
      ]) {
        const response = await post(source);
        const text = await response.text();

        expect(response.status, source).toBe(422);
        expect(text).not.toContain("file text");
        expect(text).not.toContain("a.unknown");
        expect(text).not.toContain('"bundle"');
      }
    } finally {
      await rm(folder, { recursive: true });
    }
  });

  test("reports a syntax error in the submitted source", async () => {
    const response = await post("const x: = 1;");
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(422);
    expect(body.error).toContain("1:9 Unexpected");
  });

  test("reads imports as code: a computed path fails and other text builds", async () => {
    for (const source of [
      'import("./" + x + ".json");',
      "require(`../${x}`);",
      'import(x ? "../" + x : "zod");',
      `import("${"../".repeat(10_000)}" + x);`,
    ]) {
      const response = await post(source);
      const { error } = (await response.json()) as { error: string };

      expect(response.status).toBe(422);
      expect(error).toContain("Could not resolve");
    }
    for (const source of [
      'console.log("Pass require(token) in the header");',
      "store.import(x); store.require(x);",
      'import fs from "node:fs"; console.log(fs, import("zod"));',
    ]) {
      expect((await post(source)).status, source).toBe(200);
    }
  });

  test("refuses source over 32 KiB and stops reading a longer body", async () => {
    const fits = `//${"\u0001".repeat(32 * 1024 - 2)}`;
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        pulled += 1;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
    });

    expect((await post(fits)).status).toBe(200);
    for (const answer of [await post(`${fits}a`), await send(endless)]) {
      expect(answer.status).toBe(413);
      expect(await answer.json()).toEqual({
        error:
          "sourceCode must be at most 32768 bytes, deploy a larger server with broods deploy",
      });
    }
    expect(pulled).toBeLessThan(8);
  });

  test("builds one at a time, one per user, and lets four wait", async () => {
    const realBuild = esbuild.build;
    let running = 0;
    let most = 0;
    spyOn(esbuild, "build").mockImplementation((async (
      options: BuildOptions,
    ) => {
      running += 1;
      most = Math.max(most, running);

      return await realBuild(options).finally(() => (running -= 1));
    }) as typeof esbuild.build);
    const answers = [];
    for (const user of ["a", "a", "b", "c", "d", "e", "f"]) {
      signInAs(user);
      answers.push(post(SOURCE));
    }
    const statuses = (await Promise.all(answers)).map((one) => one.status);

    expect(statuses).toEqual([200, 429, 200, 200, 200, 200, 429]);
    expect(most).toBe(1);
    expect((await post(SOURCE)).status).toBe(200);
  });

  test("skips a waiting build whose client has gone", async () => {
    const build = spyOn(esbuild, "build");
    const client = new AbortController();
    const first = post(SOURCE);
    signInAs("user_2");
    const gone = post(SOURCE, client.signal);
    client.abort();

    expect((await first).status).toBe(200);
    expect((await gone).status).toBe(499);
    expect(build).toHaveBeenCalledTimes(1);
    expect((await post(SOURCE)).status).toBe(200);
  });

  test("answers 504 after ten seconds, and only then starts the next build", async () => {
    const order: string[] = [];
    const slow = Promise.withResolvers<never>();
    const started = Promise.withResolvers<void>();
    const realBuild = esbuild.build;
    const realStop = esbuild.stop;
    spyOn(esbuild, "stop").mockImplementation(async () => {
      order.push("stop");
      await realStop();
    });
    spyOn(esbuild, "build")
      .mockImplementation(((options: BuildOptions) => {
        order.push("next build");

        return realBuild(options);
      }) as typeof esbuild.build)
      .mockImplementationOnce(() => {
        order.push("slow build");
        started.resolve();

        return slow.promise;
      });
    jest.useFakeTimers();
    const first = post(SOURCE);
    signInAs("user_2");
    const second = post(SOURCE);
    await started.promise;
    jest.advanceTimersByTime(10_000);
    slow.reject(new Error("settled just after the timeout"));
    const answer = await first;
    jest.useRealTimers();

    expect(answer.status).toBe(504);
    expect(await answer.json()).toEqual({
      error: "MCP server took too long to build",
    });
    expect((await second).status).toBe(200);
    expect(order).toEqual(["slow build", "stop", "next build", "stop"]);
  });

  test("starts a fresh bundler after it stops working", async () => {
    spyOn(esbuild, "build").mockRejectedValueOnce(
      new Error("The service is no longer running"),
    );
    const answer = await post(SOURCE);

    expect(answer.status).toBe(422);
    expect(await answer.json()).toEqual({ error: TOO_COMPLEX });
    expect((await post(SOURCE)).status).toBe(200);
  });

  // Only Linux enforces the limits, which the image and CI run on.
  test.if(process.platform === "linux").each([
    ["writes much", `${"{".repeat(2500)}x()${"}".repeat(2500)}`],
    [
      "repeats a long line in every error",
      `const x = /${"a".repeat(16_000)}/;\n${"x=1;".repeat(4000)}`,
    ],
    [
      "bundles one file many times",
      Array.from(
        { length: 120 },
        (_, i) => `require("@modelcontextprotocol/server/ext/events?${i}");`,
      ).join(""),
    ],
  ])(
    "refuses source that %s, then builds the next",
    async (_name, source) => {
      const before = process.memoryUsage().rss;
      const answer = await post(source);

      expect(answer.status).toBe(422);
      expect((await answer.text()).length).toBeLessThan(64 * 1024);
      expect(process.memoryUsage().rss - before).toBeLessThan(150 * 1024 ** 2);
      expect((await post(SOURCE)).status).toBe(200);
    },
    20_000,
  );

  test("refuses a bundle that JSON makes many times larger", async () => {
    // Each member is the one before it twice.
    const members = Array.from(
      { length: 14 },
      (_, i) => `e${i + 1} = \`\${e${i}}\${e${i}}\``,
    );
    const answer = await post(
      `enum E { e0 = "${"\\x01".repeat(64)}", ${members.join(", ")} }\nconsole.log(E);`,
    );

    expect(answer.status).toBe(422);
    expect(await answer.json()).toEqual({ error: TOO_COMPLEX });
  });

  test("reports ten errors at most", async () => {
    const response = await post("let a;".repeat(50));
    const { error } = (await response.json()) as { error: string };

    expect(response.status).toBe(422);
    expect(error.split("; ")).toHaveLength(10);
  });

  test("needs a signed-in user, hosted or self-hosted", async () => {
    signInAs(null);
    expect((await post(SOURCE)).status).toBe(401);

    signInAs("user_1");
    const hosted = { ...(await import(SESSION_MODULE)) };
    let session: object | null = null;
    await mock.module(SESSION_MODULE, () => ({
      ...hosted,
      currentSession: async () => session,
      selfHosted: true,
    }));
    try {
      expect((await post(SOURCE)).status).toBe(401);
      session = { token: "t", user: { id: "admin" } };
      expect((await post(SOURCE)).status).toBe(200);
    } finally {
      await mock.module(SESSION_MODULE, () => hosted);
    }
  });

  test("requires a JSON content type", async () => {
    const response = await POST(
      new Request("http://localhost/api/mcp/bundle", {
        method: "POST",
        body: JSON.stringify({ sourceCode: "console.log(1)" }),
        headers: { "content-type": "text/plain" },
      }),
    );

    expect(response.status).toBe(415);
  });
});

function post(sourceCode: string, signal?: AbortSignal): Promise<Response> {
  return send(JSON.stringify({ sourceCode: sourceCode }), signal);
}

function send(
  body: string | ReadableStream,
  signal?: AbortSignal,
): Promise<Response> {
  return POST(
    new Request("http://localhost/api/mcp/bundle", {
      method: "POST",
      body: body,
      headers: { "content-type": "application/json" },
      signal: signal,
    }),
  );
}

function signInAs(id: string | null): void {
  spyOn(authkit, "withAuth").mockResolvedValue({
    user: id ? { id: id } : null,
  } as AuthResult);
}
