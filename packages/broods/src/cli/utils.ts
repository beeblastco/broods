import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { spawn } from "node:child_process";
import { stdin as input, stdout as output } from "node:process";
import type { Interface, ReadLineOptions } from "node:readline/promises";
import { Writable } from "node:stream";
import { errorEnvelope } from "../api-error.ts";
import {
  gatewayUrlForDashboard,
  readStoredAuth,
  stripTrailingSlash,
  writeStoredAuth,
  type StoredAuthConfig,
} from "../config.ts";
import { loadBroodsRuntimeConfig } from "../runtime-config.ts";
import { cliFetch } from "../sync.ts";
import { formatChoiceRow, formatWarning } from "./output.ts";

const LOGIN_TIMEOUT_MS = 3 * 60 * 1000;
const LOGIN_APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;
const LOGIN_CODE_ALPHABET = "BCDFGHJKMNPQRSTVWXZ";
const LOGIN_POLL_MS = 2000;

export const DEFAULT_DASHBOARD_URL = "https://dashboard.broods.app";
export const GLOBAL_OPTIONS = `Global options:
  --project <name>      Project name override (default: package name or folder)
  --stage <name>        Target stage override (BROODS_STAGE otherwise)
  --base-url <url>      broods API base URL for sync/env calls (default: discovered at login)
  --dashboard-url <url> Dashboard base URL for login and deep links (default: ${DEFAULT_DASHBOARD_URL})
  --quiet               Print only results and errors
  --verbose             Also print each HTTP request with its status and time
  -h, --help            Show this help`;

const VALUE_OPTIONS = new Set([
  "--action",
  "--agent",
  "--agents",
  "--allow-apps",
  "--base-url",
  "--file-system",
  "--cwd",
  "--dashboard-url",
  "--deny-apps",
  "--description",
  "--development-branch",
  "--example",
  "--expires",
  "--folder",
  "--production-branch",
  "--stage",
  "--from",
  "--key",
  "--level",
  "--limit",
  "--mcp",
  "--name",
  "--output",
  "--project",
  "--range",
  "--region",
  "--resource",
  "--sandbox",
  "--service",
  "--status",
  "--to",
  "-n",
]);

type LoginExchange = Pick<
  StoredAuthConfig,
  "token" | "user" | "org" | "account"
>;

interface CallbackOptions<T> {
  port: number;
  path: string;
  read: (params: URLSearchParams) => T;
  done: string;
}

export function browserCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (platform === "darwin") return { command: "open", args: [url] };
  if (platform === "win32") {
    // Not `cmd /c start`: its parser cuts the URL at the first `&`.
    return { command: "rundll32", args: ["url.dll,FileProtocolHandler", url] };
  }

  return { command: "xdg-open", args: [url] };
}

/** A boolean flag matches only bare, so `--yes=false` never skips a confirmation. */
export function hasFlag(args: string[], name: string): boolean {
  const inline = VALUE_OPTIONS.has(name) ? `${name}=` : null;

  return args.some(
    (arg): boolean =>
      arg === name || (inline !== null && arg.startsWith(inline)),
  );
}

export function optionValue(args: string[], name: string): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === name) return args[index + 1];
    if (arg?.startsWith(`${name}=`)) {
      return arg.slice(name.length + 1) || undefined;
    }
  }

  return undefined;
}

/** The options given, without their values. A flag that takes no value keeps its `=value`. */
export function optionNames(args: string[]): string[] {
  const names: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const name = /^(--?[a-z][\w-]*)(?:=|$)/i.exec(arg)?.[1];
    if (name) names.push(VALUE_OPTIONS.has(name) ? name : arg);
    if (VALUE_OPTIONS.has(arg)) index += 1;
  }

  return names;
}

export function positionalArgs(args: string[]): string[] {
  const positional: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (VALUE_OPTIONS.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") continue;
    positional.push(arg);
  }

  return positional;
}

export async function loginWithBrowser(
  dashboardUrl: string,
  print: (line: string) => void = console.log,
): Promise<StoredAuthConfig> {
  const dashboard = stripTrailingSlash(dashboardUrl);
  // PKCE: only this process, holding the verifier, can collect the approved login.
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");
  const code = loginCode(codeChallenge);
  const { baseUrl, typesCode } = await loginConfig(dashboard);
  const startUrl =
    `${dashboard}/cli-auth/start?` +
    new URLSearchParams({
      code_challenge: codeChallenge,
      // Only a dashboard from before typed codes reads the code from the link.
      ...(typesCode ? {} : { code: code }),
      device: hostname().slice(0, 64),
    });
  print(`Open this link on any device to sign in:\n  ${startUrl}`);
  print(`Your code is ${code}`);
  openBrowser(startUrl);
  const payload = await pollLogin(baseUrl, codeVerifier, print);
  const auth = {
    baseUrl: baseUrl,
    dashboardUrl: dashboard,
    token: payload.token,
    createdAt: new Date().toISOString(),
    ...(payload.user ? { user: payload.user } : {}),
    ...(payload.org ? { org: payload.org } : {}),
    ...(payload.account ? { account: payload.account } : {}),
  };
  await writeStoredAuth(auth);

  return auth;
}

export async function requireAuth(baseUrl?: string): Promise<StoredAuthConfig> {
  loadBroodsRuntimeConfig();
  const auth = readStoredAuth(baseUrl);
  if (!auth) {
    const dashboardUrl = process.env.BROODS_DASHBOARD_URL;
    const server =
      baseUrl ??
      process.env.BROODS_BASE_URL ??
      (dashboardUrl ? gatewayUrlForDashboard(dashboardUrl) : undefined);
    throw new Error(
      server
        ? `Not logged in to ${stripTrailingSlash(server)}. Run \`broods login\`.`
        : "Run `broods login` first, or set BROODS_TOKEN and BROODS_BASE_URL.",
    );
  }

  return auth;
}

export async function requireAuthOrLogin(
  dashboardUrl: string,
  baseUrl?: string,
): Promise<StoredAuthConfig> {
  try {
    return await requireAuth(baseUrl);
  } catch (error) {
    if (!process.stdin.isTTY) throw error;
    // Not stdout, which may be piped JSON, nor console.error, which --quiet drops.
    const print = (line: string): void => {
      process.stderr.write(`${line}\n`);
    };
    print("Not signed in yet. Opening your browser to sign in.");

    return await loginWithBrowser(dashboardUrl, print);
  }
}

export function resolveProjectStage(args: string[]): {
  project: string;
  stage: string;
} {
  loadBroodsRuntimeConfig();
  const project = optionValue(args, "--project") ?? process.env.BROODS_PROJECT;
  const stage = optionValue(args, "--stage") ?? process.env.BROODS_STAGE;
  if (!project) {
    throw new Error(
      "Project name is required. Pass --project <name> or set BROODS_PROJECT in .env.local.",
    );
  }
  if (!stage) {
    throw new Error(
      "Stage name is required. Pass --stage <name> or set BROODS_STAGE in .env.local.",
    );
  }

  return { project: project, stage: stage };
}

// --yes, or a yes at the prompt. A script has no prompt, and must not read "nothing done" as done.
export async function confirmed(
  args: string[],
  question: string,
): Promise<boolean> {
  if (hasFlag(args, "--yes")) return true;
  if (!process.stdin.isTTY)
    throw new Error(`${question} Pass --yes: there is no terminal to ask.`);
  if (await promptConfirm(question)) return true;
  console.log("Left it alone. Pass --yes to skip this prompt.");

  return false;
}

// An id, or a name only one of the records has.
export function pickId(
  kind: string,
  records: { id: string; name: string }[],
  needle: string,
): string {
  if (records.some((record): boolean => record.id === needle)) return needle;
  const named = records.filter((record): boolean => record.name === needle);
  if (named.length === 1 && named[0]) return named[0].id;
  if (named.length > 1)
    throw new Error(
      `${named.length} ${kind}s are named ${needle}. Pass one id: ${named.map((record): string => record.id).join(", ")}.`,
    );

  throw new Error(
    `No ${kind} ${needle}. Existing: ${records.map((record): string => `${record.name} (${record.id})`).join(", ") || "none"}.`,
  );
}

export function printResult(
  args: string[],
  value: unknown,
  text: string,
): void {
  console.log(wantsJson(args) ? JSON.stringify(value, null, 2) : text);
}

/** Throws on an argument past the first `count`, which the verb would drop without a word. */
export function refuseExtraArgs(args: string[], count: number): void {
  const extra = positionalArgs(args)[count];
  if (extra !== undefined) throw new Error(`Unexpected argument: ${extra}`);
}

// `--output json|text` wins; otherwise JSON with --json or when stdout is not a terminal.
export function wantsJson(args: string[]): boolean {
  const output = optionValue(args, "--output");
  if (output === "json") return true;
  if (output === "text") return false;
  if (hasFlag(args, "--output"))
    throw new Error(
      `--output takes json or text${output ? `, not ${output}` : ""}`,
    );

  return hasFlag(args, "--json") || !process.stdout.isTTY;
}

export async function promptConfirm(question: string): Promise<boolean> {
  if (!input.isTTY) return false;
  const rl = await openReadline({ input: input, output: output });
  try {
    const answer = (await rl.question(`${question} [y/N] `))
      .trim()
      .toLowerCase();

    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

/**
 * A TTY gives one line, a pipe every line to its end (a PEM key). Iterated, not
 * `rl.question`: a question never settles when input ends first (Ctrl+D).
 */
export async function promptSecret(
  label: string,
  options: { optional?: boolean } = {},
): Promise<string> {
  const muted = new Writable({
    write: (_chunk, _encoding, callback): void => callback(),
  });
  const terminal = input.isTTY === true;
  const rl = await openReadline({
    input: input,
    output: muted,
    terminal: terminal,
    // A CRLF split across two pipe chunks is one line break, however late the LF.
    crlfDelay: Infinity,
  });
  output.write(`${label}: `);
  try {
    const lines: string[] = [];
    for await (const line of rl) {
      lines.push(line);
      if (terminal) break;
    }
    const value = lines.join("\n");
    // An optional prompt takes an empty line as "skip"; input that ends
    // without one (Ctrl+D, Ctrl+C) still stops, so a user can always abort.
    if (!value && (!options.optional || lines.length === 0)) {
      throw new Error(`${label} is required`);
    }

    return value;
  } finally {
    rl.close();
    output.write("\n");
  }
}

export async function promptSelect<T>(
  label: string,
  options: T[],
  render: (option: T) => string,
  defaultIndex?: number,
): Promise<T> {
  if (options.length === 0) throw new Error(`${label}: no options available`);
  if (options.length === 1) return options[0]!;
  const fallback =
    defaultIndex !== undefined &&
    defaultIndex >= 0 &&
    defaultIndex < options.length
      ? defaultIndex
      : undefined;

  console.log(label);
  options.forEach((option, index): void => {
    console.log(
      formatChoiceRow(`${index + 1}. ${render(option)}`, index === fallback),
    );
  });

  const question =
    fallback === undefined
      ? `Choose 1-${options.length}: `
      : `Choose 1-${options.length} [${fallback + 1}]: `;
  const rl = await openReadline({ input: input, output: output });
  try {
    for (;;) {
      const answer = (await rl.question(question)).trim();
      if (answer === "" && fallback !== undefined) return options[fallback]!;
      const index = Number(answer);
      if (Number.isInteger(index) && index >= 1 && index <= options.length) {
        return options[index - 1]!;
      }
      console.log(`Enter a number from 1 to ${options.length}.`);
    }
  } finally {
    rl.close();
  }
}

export async function promptSelectOrText<T extends object>(
  label: string,
  options: T[],
  render: (option: T) => string,
  freeText: { hint: string; defaultValue: string },
): Promise<T | string> {
  console.log(label);
  options.forEach((option, index): void => {
    console.log(`  ${index + 1}. ${render(option)}`);
  });

  const range = options.length > 0 ? `Choose 1-${options.length}, or ` : "";
  const rl = await openReadline({ input: input, output: output });
  try {
    const answer = (
      await rl.question(`${range}${freeText.hint} [${freeText.defaultValue}]: `)
    ).trim();
    if (answer === "") return freeText.defaultValue;
    const index = Number(answer);
    if (Number.isInteger(index) && index >= 1 && index <= options.length) {
      return options[index - 1]!;
    }

    return answer;
  } finally {
    rl.close();
  }
}

// Enter keeps the `[default]`. No TTY returns the default, so CI fails on it instead of hanging.
export async function promptText(
  label: string,
  defaultValue?: string,
): Promise<string> {
  if (!input.isTTY) return defaultValue ?? "";
  const rl = await openReadline({ input: input, output: output });
  try {
    const answer = (
      await rl.question(
        defaultValue ? `${label} [${defaultValue}]: ` : `${label}: `,
      )
    ).trim();

    return answer || defaultValue || "";
  } finally {
    rl.close();
  }
}

export function openBrowser(url: string): void {
  const { command, args } = browserCommand(url);
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.on("error", (error): void => {
    console.error(
      formatWarning(
        `Could not open a browser (${error.message}). Open the URL above to continue.`,
        { stream: "stderr" },
      ),
    );
  });
  child.unref();
}

export async function waitForCallback<T>(
  expectedState: string,
  options: CallbackOptions<T>,
): Promise<{
  code: { callbackUrl: string; promise: Promise<T> };
  close: () => void;
}> {
  // Lazy: only `broods connect` waits for a provider's callback on an HTTP server.
  const { createServer } = await import("node:http");

  return new Promise((resolve, reject): void => {
    const server = createServer((req, res): void => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (
        url.pathname !== options.path ||
        url.searchParams.get("state") !== expectedState
      ) {
        res.writeHead(400).end("Invalid callback.");

        return;
      }
      try {
        const result = options.read(url.searchParams);
        res.writeHead(200, { "Content-Type": "text/plain" }).end(options.done);
        callbackResolve(result);
      } catch (error) {
        res
          .writeHead(400, { "Content-Type": "text/plain" })
          .end(error instanceof Error ? error.message : String(error));
        callbackReject(error);
      }
    });

    let callbackResolve!: (callback: T) => void;
    let callbackReject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej): void => {
      callbackResolve = res;
      callbackReject = rej;
    });

    server.on("error", (error: NodeJS.ErrnoException): void => {
      if (options.port !== 0 && error.code === "EADDRINUSE") {
        server.listen(0, "127.0.0.1");

        return;
      }
      reject(error);
    });
    server.listen(options.port, "127.0.0.1", (): void => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Failed to allocate callback port"));

        return;
      }
      resolve({
        code: {
          callbackUrl: `http://127.0.0.1:${address.port}${options.path}`,
          promise: promise,
        },
        close: (): void => {
          server.close();
        },
      });
    });
  });
}

export async function waitWithTimeout<T>(
  promise: Promise<T>,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject): void => {
    timer = setTimeout(
      (): void => reject(new Error(message)),
      LOGIN_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 8 consonants: no vowels to spell a word, none of the letters read as another.
// The dashboard works the same code out of the link, so the person must read it here.
export function loginCode(codeChallenge: string): string {
  const letters = Array.from(
    createHash("sha256").update(codeChallenge).digest().subarray(0, 8),
    (byte): string => LOGIN_CODE_ALPHABET[byte % LOGIN_CODE_ALPHABET.length]!,
  ).join("");

  return `${letters.slice(0, 4)}-${letters.slice(4)}`;
}

// The dashboard names the API host the login is collected from and used against.
async function loginConfig(
  dashboard: string,
): Promise<{ baseUrl: string; typesCode: boolean }> {
  const response = await cliFetch(`${dashboard}/cli-auth/config`, {});
  if (response.status >= 500) {
    throw new Error(
      `The broods login page failed: ${response.status} ${await response.text()}`,
    );
  }
  // A dashboard from before this route answers with its sign-in page, not JSON.
  const config = (await response.json().catch((): null => null)) as {
    base_url?: unknown;
    typed_code?: unknown;
  } | null;
  if (!response.ok || typeof config?.base_url !== "string") {
    throw new Error(
      `${dashboard} has no broods login page for this CLI. Check that --dashboard-url points at your broods dashboard, and that the dashboard is up to date.`,
    );
  }

  return {
    baseUrl: stripTrailingSlash(config.base_url),
    typesCode: config.typed_code === true,
  };
}

// Lazy: only a prompt needs readline.
async function openReadline(options: ReadLineOptions): Promise<Interface> {
  const { createInterface } = await import("node:readline/promises");

  return createInterface(options);
}

async function pollLogin(
  baseUrl: string,
  codeVerifier: string,
  print: (line: string) => void,
): Promise<LoginExchange> {
  const deadline = Date.now() + LOGIN_APPROVAL_TIMEOUT_MS;
  print("Waiting for approval in the browser (Ctrl-C to stop)...");
  while (Date.now() < deadline) {
    // A dropped connection, a deploy's 5xx or a rate limit must not lose the approval.
    const response = await cliFetch(`${baseUrl}/v1/account/auth/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code_verifier: codeVerifier }),
    }).catch((): null => null);
    if (response?.status === 200) {
      return (await response.json()) as LoginExchange;
    }
    if (
      response &&
      response.status !== 202 &&
      response.status !== 429 &&
      response.status < 500
    ) {
      const body = await response.text();
      throw new Error(
        `Login failed: ${response.status} ${errorEnvelope(body).message ?? body}\nRun \`broods login\` again.`,
      );
    }
    await new Promise(
      (resolve): void => void setTimeout(resolve, LOGIN_POLL_MS),
    );
  }
  throw new Error(
    "Timed out waiting for the login to be approved in the browser.\n" +
      "Run `broods login` again, open the link, and approve it while signed in as a\n" +
      "member of an organization with an active API account.",
  );
}
