import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  browserCommand,
  hasFlag,
  loginCode,
  loginWithBrowser,
  optionNames,
  optionValue,
  positionalArgs,
} from "../src/cli/utils.ts";

test("positionalArgs drops --stage and the name it carries", (): void => {
  const args = ["helper", "--stage", "staging", "say hi"];

  expect(positionalArgs(args)).toEqual(["helper", "say hi"]);
});

test("positionalArgs drops --agent and the name it carries", (): void => {
  expect(positionalArgs(["add", "--agent", "support", "builder"])).toEqual([
    "add",
    "builder",
  ]);
});

test("positionalArgs keeps the token after an inline --stage=value", (): void => {
  expect(positionalArgs(["helper", "--stage=staging", "say hi"])).toEqual([
    "helper",
    "say hi",
  ]);
});

test("optionValue reads the stage override", (): void => {
  expect(optionValue(["--stage", "staging"], "--stage")).toBe("staging");
  expect(optionValue(["--stage", "staging"], "--env")).toBeUndefined();
});

test("optionValue reads an inline --name=value", (): void => {
  expect(optionValue(["--stage=staging"], "--stage")).toBe("staging");
  expect(optionValue(["--base-url=http://x/?a=b"], "--base-url")).toBe(
    "http://x/?a=b",
  );
  expect(optionValue(["--stages=x"], "--stage")).toBeUndefined();
  expect(optionValue(["--level="], "--level")).toBeUndefined();
});

test("hasFlag reads a value option inline and a boolean flag only bare", (): void => {
  expect(hasFlag(["--sandbox=abc"], "--sandbox")).toBe(true);
  expect(hasFlag(["--force"], "--force")).toBe(true);
  expect(hasFlag(["--forced"], "--force")).toBe(false);
});

test("hasFlag ignores a boolean flag given a value", (): void => {
  expect(hasFlag(["--yes=false"], "--yes")).toBe(false);
  expect(hasFlag(["--prune=false"], "--prune")).toBe(false);
});

test("optionNames lists every option, never a value, also after a bare --", (): void => {
  expect(
    optionNames(["docs", "--key", "-abc", "-n", "5", "--", "--yes"]),
  ).toEqual(["--key", "-n", "--yes"]);
  expect(optionNames(["--stage=x", "- a list item", "-1", "-"])).toEqual([
    "--stage",
  ]);
});

test("optionNames keeps the value on a flag that takes none, so it matches no help", (): void => {
  expect(optionNames(["--no-bash=true"])).toEqual(["--no-bash=true"]);
});

test("broods login waits through a failed poll, then collects the approved login with no callback to this machine", async (): Promise<void> => {
  const home = mkdtempSync(join(tmpdir(), "broods-login-"));
  let polls = 0;
  let verifier = "";
  const server = Bun.serve({
    port: 0,
    fetch: async (request: Request): Promise<Response> => {
      if (new URL(request.url).pathname === "/cli-auth/config") {
        return Response.json({ base_url: server.url.origin, typed_code: true });
      }
      polls += 1;
      verifier = ((await request.json()) as { code_verifier: string })
        .code_verifier;

      if (polls === 1) return new Response("deploying", { status: 503 });

      return polls === 2
        ? Response.json({ pending: true }, { status: 202 })
        : Response.json({ token: "bcli_test" });
    },
  });
  try {
    // A subprocess: the stored-login path is fixed from HOME when the CLI loads.
    const proc = Bun.spawn({
      cmd: [
        process.execPath,
        new URL("../src/cli/index.ts", import.meta.url).pathname,
        "login",
        "--dashboard-url",
        server.url.origin,
      ],
      cwd: home,
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: "/nonexistent", HOME: home },
    });
    const [exitCode, stdout] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
    ]);
    const link = new URL(stdout.match(/^ {2}(http\S+)$/m)![1]!);

    expect(exitCode).toBe(0);
    expect(polls).toBe(3);
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(link.pathname).toBe("/cli-auth/start");
    expect(link.searchParams.has("callback")).toBe(false);
    expect(link.searchParams.has("code"), "the person types the code").toBe(
      false,
    );
    expect(stdout).toContain(
      `Your code is ${loginCode(link.searchParams.get("code_challenge")!)}`,
    );
    expect(
      readFileSync(join(home, ".broods", "config.json"), "utf8"),
    ).toContain("bcli_test");
  } finally {
    await server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

test("loginCode is the code the dashboard works out of the same link", (): void => {
  expect(loginCode("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")).toBe(
    "SFFQ-PVXM",
  );
});

test("loginWithBrowser puts the code in the link for a dashboard that cannot ask for it, and stops with the server's reason when the login is refused", async (): Promise<void> => {
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  const server = Bun.serve({
    port: 0,
    fetch: (request: Request): Response =>
      new URL(request.url).pathname === "/cli-auth/config"
        ? Response.json({ base_url: server.url.origin })
        : Response.json(
            { error: { message: "Login code is invalid or expired" } },
            { status: 400 },
          ),
  });
  try {
    const printed: string[] = [];
    await expect(
      loginWithBrowser(server.url.origin, (line: string): void => {
        printed.push(line);
      }),
    ).rejects.toThrow(
      "Login failed: 400 Login code is invalid or expired\nRun `broods login` again.",
    );
    const link = new URL(printed[0]!.match(/^ {2}(http\S+)$/m)![1]!);
    expect(printed[1]).toBe(`Your code is ${link.searchParams.get("code")}`);
  } finally {
    await server.stop(true);
    process.env.PATH = path;
  }
});

test("browserCommand hands Windows the whole URL", (): void => {
  const url = "https://dash/cli-auth/start?code_challenge=x&code=y";

  expect(browserCommand(url, "win32")).toEqual({
    command: "rundll32",
    args: ["url.dll,FileProtocolHandler", url],
  });
  expect(browserCommand(url, "darwin")).toEqual({
    command: "open",
    args: [url],
  });
});
