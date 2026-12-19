// `broods machine setup`: this computer as a background service with its own key.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { BroodsAccountClient } from "../account.ts";
import { readStoredLogin } from "../config.ts";
import enclaveSource from "../desktop/broods-enclave.swift" with { type: "text" };
import menuSource from "../desktop/broods-menubar.swift" with { type: "text" };
import {
  createMachineKey,
  machineProof,
  type MachineKey,
} from "../machine-key.ts";
import {
  buildSwiftHelper,
  startDesktop,
  type DesktopPermissions,
} from "./desktop.ts";
import {
  bwrapProblem,
  bwrapShell,
  SYSTEMD_UNIT,
  systemdUnit,
  tpmCreateKey,
  tpmKey,
  tpmProblem,
  tpmPublicKey,
  unitFolder,
} from "./machine-linux.ts";
import { runMachineDaemon, type MachineAuditEntry } from "./machine.ts";
import { printSuccess, printWarning } from "./output.ts";
import {
  hasFlag,
  loginWithBrowser,
  optionValue,
  positionalArgs,
} from "./utils.ts";

const AGENT_WORK = new Set(["computer", "exec", "exit", "mcp"]);
const AUDIT_DETAIL_MAX = 4_000;
const AUDIT_MAX_BYTES = 10 * 1024 ** 2;
const CAFFEINATE = "/usr/bin/caffeinate";
const CONNECT_WAIT_MS = 20_000;
const GRANT_POLL_MS = 5_000;
const IDLE_GRACE_MS = 15 * 60_000;
const MAX_UNAVAILABLE_CHARS = 500;
const ORPHAN_CHECK_MS = 5_000;
const POWER_CHECK_MS = 30_000;
const PMSET = "/usr/bin/pmset";
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const SERVICE_LABEL = "app.broods.machine";
const SUDO = "/usr/bin/sudo";
const SUDOERS_FILE = "/etc/sudoers.d/broods-machine";
const VISUDO = "/usr/sbin/visudo";

const DISPLAY_NAME = "Broods";
const LINUX = process.platform === "linux";
const SERVICE_DIR = join(homedir(), ".broods", "machine");
const AUDIT_FILE = join(SERVICE_DIR, "audit.log");
const CONFIG_FILE = join(SERVICE_DIR, "service.json");
const KEY_FILE = join(SERVICE_DIR, "machine.key");
const LOG_FILE = join(SERVICE_DIR, "service.log");
const PAUSED_FILE = join(SERVICE_DIR, "paused");
const SCREEN_ASKED_FILE = join(SERVICE_DIR, "screen-asked");
const STATUS_FILE = join(SERVICE_DIR, "status.json");

/** What `setup` decided, read back by the service on every start. */
export interface MachineServiceConfig {
  allowApps?: string[];
  baseUrl: string;
  bash: boolean;
  /** Absent in a setup written before screen control existed. */
  computer?: boolean;
  cwd: string;
  denyApps?: string[];
  /** Where the private key lives. Absent in a Mac setup made before Linux support. */
  key?: "enclave" | "file" | "tpm";
  instance: string;
  lidClosed: boolean;
  mcpFile?: string;
  menu: boolean;
  /** Never idle-sleep while running, on any power. Absent in a setup made before it. */
  noSleep?: boolean;
  publicKey: string;
  sandbox: string;
  sandboxId: string;
  sandboxShell: boolean;
}

interface ScreenCheck {
  error?: string;
  permissions?: DesktopPermissions;
}

interface ServiceStatus {
  state: "connected" | "connecting" | "paused" | "stopped";
  sandbox: string;
  detail?: string;
  since: string;
  /** The macOS grants screen control needs, as the service itself sees them. */
  screen?: DesktopPermissions;
}

/** Lists, adds to or removes from the agents this computer serves, with the saved login. */
export async function machineAgents(args: string[]): Promise<void> {
  const config = readConfig();
  const [action = "list", ...ids] = positionalArgs(args);
  const login = readStoredLogin(config.baseUrl);
  if (!login) {
    throw new Error(`Run \`broods login\` for ${config.baseUrl} first.`);
  }
  const client = new BroodsAccountClient({
    baseUrl: config.baseUrl,
    accountSecret: login.token,
  });
  const current = (await client.listMachines()).find(
    (entry): boolean => entry.sandboxId === config.sandboxId,
  );
  if (!current) {
    throw new Error(
      "This computer is no longer registered. Run `broods machine setup` again.",
    );
  }
  if (
    action !== "list" &&
    (ids.length === 0 || !["add", "remove"].includes(action))
  ) {
    throw new Error(
      "Usage: broods machine agents [list | add <agentId>... | remove <agentId>...]",
    );
  }
  const next =
    action === "add"
      ? [...new Set([...current.allowedAgents, ...ids])]
      : current.allowedAgents.filter((id): boolean => !ids.includes(id));
  const allowed =
    action === "list"
      ? current.allowedAgents
      : ((await client.setMachineAgents(config.sandboxId, next))
          ?.allowedAgents ?? next);
  console.log(
    allowed.length === 0
      ? `${config.sandbox} serves no agent yet. Add one with \`broods machine agents add <agentId>\`.`
      : `${config.sandbox} serves:\n${allowed.map((id): string => `  ${id}`).join("\n")}`,
  );
}

/** Turns No sleep on or off like the menu-bar item, and restarts the service to apply it. */
export function machineNoSleep(args: string[]): void {
  const [value] = positionalArgs(args);
  if (LINUX || (value !== "on" && value !== "off")) {
    throw new Error("Run `broods machine no-sleep on` or `off` on macOS.");
  }
  const config = readConfig();
  if (Boolean(config.noSleep) === (value === "on")) {
    console.log(`No sleep is already ${value}.`);

    return;
  }
  writePrivate(
    CONFIG_FILE,
    JSON.stringify({ ...config, noSleep: value === "on" }, null, 2),
  );
  if (!serviceLoaded()) {
    printSuccess(`No sleep is ${value} from the next \`broods machine start\``);

    return;
  }
  // launchd restarts the job itself, so the menu reloads and nothing is rebuilt.
  const restart = launchctl(["kickstart", "-k", serviceTarget()]);
  if (restart.status !== 0) {
    throw new Error(
      `No sleep is ${value}, but the restart failed: ${restart.stderr.trim()}`,
    );
  }
  printSuccess(`No sleep is ${value}`);
}

/** What launchd runs. Serves until stopped, and exits 0 on a refusal a restart cannot fix. */
export async function machineServe(): Promise<void> {
  const config = readConfig();
  const key = await serviceKey(config);
  const stop = new AbortController();
  const onStop = (): void => stop.abort();
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);
  let screen: DesktopPermissions | undefined;
  let screenError: string | undefined;
  let currentState: ServiceStatus["state"] = "connecting";
  const status = (state: ServiceStatus["state"], detail?: string): void => {
    currentState = state;
    writePrivate(
      STATUS_FILE,
      JSON.stringify({
        state: state,
        sandbox: config.sandbox,
        detail: detail ?? screenUnavailable(screen, screenError),
        since: new Date().toISOString(),
        screen: screen,
      }),
    );
  };
  const log = (line: string): void =>
    console.log(`${new Date().toISOString()} ${line}`);
  const profile = LINUX ? "" : shellSandboxProfile(homedir());
  const power = config.lidClosed ? watchPower(log) : undefined;
  const sleep = LINUX ? undefined : watchSleep(Boolean(config.noSleep), log);
  // The helper that started this died without stopping it; its successor starts a new one.
  const parent = process.ppid;
  const orphaned = setInterval((): void => {
    if (process.ppid !== parent) stop.abort();
  }, ORPHAN_CHECK_MS);
  let fatal: string | undefined;
  try {
    while (!stop.signal.aborted) {
      if (existsSync(PAUSED_FILE)) {
        status("paused");
        power?.pause(true);
        sleep?.pause(true);
        await pausedChange(stop.signal);
        continue;
      }
      power?.pause(false);
      sleep?.pause(false);
      const checked = config.computer
        ? await screenGrants(log, !existsSync(SCREEN_ASKED_FILE))
        : undefined;
      screen = checked?.permissions;
      screenError = checked?.error;
      const initialMissing = !screenError ? missingGrants(screen) : undefined;
      if (initialMissing) log(initialMissing);
      // A stop during the grant check fired before the listener below exists.
      if (stop.signal.aborted) break;
      status("connecting");
      const run = new AbortController();
      const onAbort = (): void => run.abort();
      stop.signal.addEventListener("abort", onAbort, { once: true });
      const watcher = watch(SERVICE_DIR, (): void => {
        if (existsSync(PAUSED_FILE)) run.abort();
      });
      const computerReady = Boolean(
        screen?.screenRecording && screen.accessibility,
      );
      const stopGrantPoll = startGrantPoll({
        enabled: Boolean(screen && !screenError && !computerReady),
        initial: screen,
        log: log,
        onChange: (next): void => {
          screen = next;
          status(currentState);
        },
        onGranted: (): void => {
          log("screen control permissions granted, enabling screen control");
          run.abort();
        },
      });
      try {
        await runMachineDaemon({
          audit: (entry): void => {
            appendAudit(entry);
            sleep?.record(entry);
            if (entry.kind === "connected") status("connected");
            if (entry.kind === "disconnected")
              status("connecting", entry.detail);
          },
          allowApps: config.allowApps,
          baseUrl: config.baseUrl,
          bash: config.bash,
          computer: computerReady,
          computerUnavailable: config.computer
            ? screenUnavailable(screen, screenError)
            : undefined,
          credential: (): Promise<string> => machineProof(key),
          cwd: config.cwd,
          denyApps: config.denyApps,
          instance: config.instance,
          log: log,
          mcpFile: config.mcpFile,
          sandbox: config.sandbox,
          shell: !config.sandboxShell
            ? undefined
            : LINUX
              ? (code): string[] =>
                  bwrapShell(code, homedir(), process.env.XDG_RUNTIME_DIR)
              : (code): string[] => [
                  SANDBOX_EXEC,
                  "-p",
                  profile,
                  "/bin/bash",
                  "-lc",
                  code,
                ],
          signal: run.signal,
        });
      } finally {
        stopGrantPoll?.();
        watcher.close();
        stop.signal.removeEventListener("abort", onAbort);
      }
    }
  } catch (error) {
    fatal = error instanceof Error ? error.message : String(error);
    log(`stopped: ${fatal}`);
  } finally {
    clearInterval(orphaned);
    power?.stop();
    sleep?.stop();
    status("stopped", fatal);
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
  }
  // Node keeps the process alive on a socket whose close the peer never answered.
  process.exit(0);
}

/** Registers this computer with a hardware key and installs the service. */
export async function machineSetup(
  args: string[],
  dashboardUrl: string,
): Promise<void> {
  const keyKind = setupKey(args);
  const name =
    positionalArgs(args)[0] ??
    (hostname().split(".")[0] ?? "computer").toLowerCase();
  const previous = existsSync(CONFIG_FILE) ? readConfig() : undefined;
  const rotate = hasFlag(args, "--rotate");
  if (previous && (previous.key ?? "enclave") !== keyKind && !rotate) {
    throw new Error(
      `${previous.sandbox} keeps its key in another place. Pass --rotate to replace the key, which disconnects it until setup finishes.`,
    );
  }
  mkdirSync(SERVICE_DIR, { recursive: true, mode: 0o700 });
  // Always a fresh approval in the browser: a login an agent's shell could read is not reused.
  const auth = await loginWithBrowser(dashboardUrl);
  const client = new BroodsAccountClient({
    baseUrl: auth.baseUrl,
    accountSecret: auth.token,
  });
  const { allowedAgents, publicKey, sandboxId } = await registerComputer(
    client,
    name,
    keyKind,
    rotate,
    optionValue(args, "--agents")?.split(","),
  );
  const mcpFile = optionValue(args, "--mcp");
  const allowApps = csvList(optionValue(args, "--allow-apps"));
  const denyApps = csvList(optionValue(args, "--deny-apps"));
  const config: MachineServiceConfig = {
    ...(allowApps ? { allowApps: allowApps } : {}),
    baseUrl: auth.baseUrl,
    bash: !hasFlag(args, "--no-bash"),
    computer: hasFlag(args, "--computer"),
    cwd: resolve(optionValue(args, "--cwd") ?? homedir()),
    ...(denyApps ? { denyApps: denyApps } : {}),
    instance: previous?.instance ?? crypto.randomUUID(),
    key: keyKind,
    lidClosed: hasFlag(args, "--lid-closed"),
    menu: !LINUX && !hasFlag(args, "--no-menu"),
    noSleep: hasFlag(args, "--no-sleep"),
    ...(mcpFile ? { mcpFile: resolve(mcpFile) } : {}),
    publicKey: publicKey,
    sandbox: name,
    sandboxId: sandboxId,
    sandboxShell: !hasFlag(args, "--no-sandbox"),
  };
  if (config.lidClosed) installSleepRule();
  else if (previous?.lidClosed) removeSleepRule();
  writePrivate(CONFIG_FILE, JSON.stringify(config, null, 2));
  rmSync(PAUSED_FILE, { force: true });
  rmSync(SCREEN_ASKED_FILE, { force: true });
  installService(config.menu);
  printSuccess(`${name} is registered and its service is installed`);
  const state = await waitForState("connected");
  console.log(
    state === "connected"
      ? `Connected to ${config.baseUrl} as ${name} (${sandboxId}).`
      : `Not connected yet (${state}). See \`broods machine status\` and ${LOG_FILE}.`,
  );
  setupNotices(config, allowedAgents.length);
}

/** Starts an installed service again after `stop`, or resumes one paused from the menu bar. */
export function machineStart(): void {
  rmSync(PAUSED_FILE, { force: true });
  installService(readConfig().menu);
  printSuccess("Service started");
}

/** Prints whether the service runs, what it last reported and how it is set up. */
export function machineStatus(): void {
  if (!existsSync(CONFIG_FILE)) {
    console.log("Not set up on this computer. Run `broods machine setup`.");

    return;
  }
  const config = readConfig();
  const loaded = serviceLoaded();
  const status = readStatus();
  const state = serviceState(loaded, status);
  console.log(
    [
      `${config.sandbox} (${config.sandboxId}) on ${config.baseUrl}`,
      `  state     ${state}${status?.detail ? ` (${status.detail})` : ""}${status ? `, since ${status.since}` : ""}`,
      `  service   ${loaded ? "loaded" : "not loaded, run `broods machine start`"}`,
      `  key       ${{ enclave: "Secure Enclave", file: "a file in ~/.broods, copyable", tpm: "TPM chip" }[config.key ?? "enclave"]}`,
      `  bash      ${config.bash ? (config.sandboxShell ? "on, sandboxed away from ~/.broods" : "on, not sandboxed") : "off"}`,
      ...(LINUX
        ? []
        : [
            `  screen    ${screenStatusLine(config.computer, status)}`,
            `  lid       ${config.lidClosed ? "stays awake when closed, on power only" : "sleeps when closed"}`,
            `  sleep     ${config.noSleep ? "never while running" : "on battery, 15 minutes after agents stop working"}`,
          ]),
      `  folder    ${config.cwd}`,
      `  audit log ${AUDIT_FILE}`,
    ].join("\n"),
  );
}

/** Stops the service and its menu-bar icon until `start` or the next `setup`. */
export function machineStop(): void {
  unload();
  printSuccess("Service stopped. `broods machine start` runs it again.");
}

/** One line on this computer's service and the command that moves it on, for `broods machine`. */
export function machineSummary(): string | undefined {
  if (!existsSync(CONFIG_FILE)) return undefined;
  const sandbox = readConfig().sandbox;
  const status = readStatus();
  const state = serviceState(serviceLoaded(), status);
  const next = status?.detail
    ? `${status.detail}, see \`broods machine status\``
    : state === "stopped" || state === "paused"
      ? "run `broods machine start`"
      : state === "connected"
        ? "agents on its list can reach it"
        : "see `broods machine status`";

  return `  this computer  ${sandbox}, ${state}: ${next}`;
}

/** Removes the service. With --revoke it also revokes the registration and deletes the key. */
export async function machineUninstall(args: string[]): Promise<void> {
  const config = existsSync(CONFIG_FILE) ? readConfig() : undefined;
  unload();
  rmSync(serviceFile(), { force: true });
  if (LINUX) systemctl(["daemon-reload"]);
  if (config?.lidClosed) removeSleepRule();
  if (!hasFlag(args, "--revoke") || !config) {
    printSuccess(
      "Service removed. The registration and key stay; add --revoke to remove them too.",
    );

    return;
  }
  const login = readStoredLogin(config.baseUrl);
  if (!login) {
    throw new Error(
      `Service removed, registration kept: run \`broods login\` for ${config.baseUrl}, then this command again.`,
    );
  }
  await new BroodsAccountClient({
    baseUrl: config.baseUrl,
    accountSecret: login.token,
  }).revokeMachine(config.sandboxId);
  rmSync(SERVICE_DIR, { recursive: true, force: true });
  printSuccess(`Service removed and ${config.sandbox} revoked`);
}

/** A launchd agent's property list. launchd restarts it after anything but a clean exit. */
export function launchdPlist(options: {
  label: string;
  programArguments: string[];
  logFile: string;
  path: string;
}): string {
  const text = (value: string): string =>
    `<string>${value.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</string>`;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    `<key>Label</key>${text(options.label)}`,
    `<key>ProgramArguments</key><array>${options.programArguments.map(text).join("")}</array>`,
    "<key>RunAtLoad</key><true/>",
    "<key>LimitLoadToSessionType</key><string>Aqua</string>",
    "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
    "<key>ThrottleInterval</key><integer>10</integer>",
    `<key>StandardOutPath</key>${text(options.logFile)}`,
    `<key>StandardErrorPath</key>${text(options.logFile)}`,
    `<key>EnvironmentVariables</key><dict><key>PATH</key>${text(options.path)}</dict>`,
    "</dict></plist>",
  ];

  return `${lines.join("\n")}\n`;
}

/** True when `pmset -g batt` reports the charger as the power source. */
export function onAcPower(pmsetBatt: string): boolean {
  return pmsetBatt.includes("'AC Power'");
}

/** The sandbox an agent's bash runs in: everything allowed except Broods' own files. */
export function shellSandboxProfile(homeFolder: string): string {
  // The sandbox matches resolved paths, so a home behind a symlink needs its real one.
  const home = realpathSync(homeFolder);
  const quoted = (path: string): string => JSON.stringify(path);

  return [
    "(version 1)",
    "(allow default)",
    `(deny file-read* file-write* (subpath ${quoted(join(home, ".broods"))}))`,
    `(deny file-write* (regex ${quoted(`^${join(home, "Library/LaunchAgents")}/app\\.broods\\.`)}))`,
  ].join("");
}

/** Lets this user switch lid-close sleep without a password, and nothing else. */
export function sleepSudoersRule(user: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(user)) {
    throw new Error(`Cannot write a sudo rule for the user name ${user}.`);
  }

  return `${user} ALL=(root) NOPASSWD: ${PMSET} -a disablesleep 0, ${PMSET} -a disablesleep 1\n`;
}

/** Returns a local diagnosis when `broods machine <sandbox>` targets this computer's service. */
export function localServiceNotice(
  sandbox: string,
  wantComputer: boolean,
  baseUrl?: string,
): string | undefined {
  if (!existsSync(CONFIG_FILE)) return undefined;
  const config = readConfig();
  if (config.sandbox !== sandbox) return undefined;
  if (baseUrl && normalizeUrl(baseUrl) !== normalizeUrl(config.baseUrl)) {
    return undefined;
  }
  const status = readStatus();
  const state = serviceState(serviceLoaded(), status);

  return formatLocalServiceNotice({
    computer: Boolean(config.computer),
    detail: status?.detail,
    sandbox: sandbox,
    screen: status?.screen,
    state: state,
    wantComputer: wantComputer,
  });
}

/** Pure formatter for local service mismatch diagnostics. */
export function formatLocalServiceNotice(input: {
  computer: boolean;
  detail?: string;
  sandbox: string;
  screen?: DesktopPermissions;
  state: ServiceStatus["state"] | "starting";
  wantComputer: boolean;
}): string {
  const missing = input.computer ? missingGrants(input.screen) : undefined;
  if (input.state === "stopped") {
    return `${input.sandbox} is registered as this computer's background service, and it is stopped. Run \`broods machine start\`.`;
  }
  if (input.state === "paused") {
    return `${input.sandbox} is registered as this computer's background service, and it is paused. Resume it in the Broods menu or run \`broods machine start\`.`;
  }
  if (input.wantComputer && !input.computer) {
    return `${input.sandbox} is registered as this computer's background service with screen control off. Turn on "Screen control" in the Broods menu (do not run \`broods machine ${input.sandbox} --computer\`).`;
  }
  if (missing) {
    return `${input.sandbox} is registered as this computer's background service (${input.state}), and ${missing}.`;
  }
  if (input.computer && input.detail?.startsWith("screen control ")) {
    return `${input.sandbox} is registered as this computer's background service (${input.state}), and ${input.detail}.`;
  }

  return `${input.sandbox} is already running as this computer's background service (${input.state}). Run \`broods machine status\` to inspect it.`;
}

/** What to tell the user while screen control lacks a macOS grant, or nothing when it has both. */
export function missingGrants(
  screen: DesktopPermissions | undefined,
): string | undefined {
  const missing = [
    ...(screen?.screenRecording === false ? ["Screen Recording"] : []),
    ...(screen?.accessibility === false ? ["Accessibility"] : []),
  ];

  return missing.length > 0
    ? `screen control needs ${missing.join(" and ")} for Broods in System Settings > Privacy & Security (open Privacy Settings from the Broods menu; it turns on automatically once granted)`
    : undefined;
}

/** Polls macOS grants while waiting for permission, stopping once both are granted. */
export function watchScreenGrants(options: {
  check: () => Promise<DesktopPermissions | undefined>;
  initial: DesktopPermissions;
  intervalMs?: number;
  onChange: (permissions: DesktopPermissions) => void;
  onGranted: () => void;
}): () => void {
  let current = options.initial;
  let checking = false;
  let stopped = false;
  const stop = (): void => {
    stopped = true;
    clearInterval(timer);
  };
  const poll = async (): Promise<void> => {
    if (checking || stopped) return;
    checking = true;
    try {
      const next = await options.check();
      if (stopped || !next) return;
      if (
        next.screenRecording === current.screenRecording &&
        next.accessibility === current.accessibility
      ) {
        return;
      }
      current = next;
      options.onChange(next);
      if (next.screenRecording && next.accessibility) {
        stop();
        options.onGranted();
      }
    } finally {
      checking = false;
    }
  };
  const timer = setInterval((): void => {
    void poll();
  }, options.intervalMs ?? GRANT_POLL_MS);

  return stop;
}

/** Re-prompts macOS for Broods' missing screen grants and opens Privacy Settings. */
export function repairServiceScreenGrants(): boolean {
  if (LINUX || !existsSync(CONFIG_FILE)) return false;
  const config = readConfig();
  if (!config.computer) return false;
  const screen = readStatus()?.screen;
  if (!screen || (screen.screenRecording && screen.accessibility)) return false;
  rmSync(SCREEN_ASKED_FILE, { force: true });
  installService(config.menu);
  const pane = !screen.screenRecording
    ? "Privacy_ScreenCapture"
    : "Privacy_Accessibility";
  spawnSync("/usr/bin/open", [
    `x-apple.systempreferences:com.apple.preference.security?${pane}`,
  ]);

  return true;
}

/** Returns the service's current state and last reported screen grants on macOS. */
export function serviceScreenStatus():
  | {
      computer: boolean;
      detail?: string;
      sandbox: string;
      screen?: DesktopPermissions;
      state: ServiceStatus["state"] | "starting";
    }
  | undefined {
  if (LINUX || !existsSync(CONFIG_FILE)) return undefined;
  const config = readConfig();
  const status = readStatus();

  return {
    computer: Boolean(config.computer),
    detail: status?.detail,
    sandbox: config.sandbox,
    screen: status?.screen,
    state: serviceState(serviceLoaded(), status),
  };
}

/** The path that keeps naming this binary after an upgrade moves the versioned one. */
export function stableBinary(binary: string, searchPath: string): string {
  const stable = searchPath
    .split(delimiter)
    .map((folder): string => join(folder, basename(binary)))
    .find(
      (candidate): boolean =>
        existsSync(candidate) && realpathSync(candidate) === binary,
    );

  return stable ?? binary;
}

/** True while agents keep the Mac awake: a command runs, or work ended under 15 minutes ago. */
export function staysAwake(input: {
  lastWork: number;
  now: number;
  running: number;
}): boolean {
  return input.running > 0 || input.now - input.lastWork < IDLE_GRACE_MS;
}

function appendAudit(entry: MachineAuditEntry): void {
  if (existsSync(AUDIT_FILE) && statSync(AUDIT_FILE).size > AUDIT_MAX_BYTES) {
    renameSync(AUDIT_FILE, `${AUDIT_FILE}.1`);
  }
  appendFileSync(
    AUDIT_FILE,
    `${JSON.stringify({
      time: new Date().toISOString(),
      ...entry,
      detail: entry.detail.slice(0, AUDIT_DETAIL_MAX),
    })}\n`,
    { mode: 0o600 },
  );
}

// Makes this computer's key on first use, or reads the public half of the one it has.
async function createOrReadKey(
  kind: NonNullable<MachineServiceConfig["key"]>,
): Promise<string> {
  const exists = existsSync(KEY_FILE);
  if (kind === "enclave") return enclave(exists ? "pub" : "init");
  if (kind === "tpm") {
    return exists ? tpmPublicKey(KEY_FILE) : tpmCreateKey(KEY_FILE);
  }
  const key = await createMachineKey(
    exists ? readFileSync(KEY_FILE, "utf8") : undefined,
  );
  if (!exists) writePrivate(KEY_FILE, key.privateKey);

  return key.publicKey;
}

// Runs the Secure Enclave helper on this computer's key blob and returns what it printed.
function csvList(raw: string | undefined): string[] | undefined {
  const list = raw
    ?.split(",")
    .map((entry): string => entry.trim())
    .filter(Boolean);

  return list?.length ? list : undefined;
}

function enclave(command: "init" | "pub" | "sign", input?: string): string {
  const run = spawnSync(
    buildSwiftHelper("broods-enclave", enclaveSource),
    [KEY_FILE, command],
    { encoding: "utf8", input: input },
  );
  if (run.status === 2) {
    throw new Error(
      "This Mac has no Secure Enclave, so its key cannot be kept in hardware. broods machine setup needs one.",
    );
  }
  if (run.status !== 0) {
    throw new Error(`The Secure Enclave helper failed: ${run.stderr.trim()}`);
  }

  return run.stdout.trim();
}

// macOS: one launchd agent, the Broods helper, which runs the service and shows the menu icon.
// Linux: one systemd user unit that runs the service.
function installService(menu: boolean): void {
  const entry = realpathSync(process.argv[1] ?? "");
  if (/\/(_npx|bunx-[^/]*)\//.test(entry)) {
    throw new Error(
      "The service needs an installed CLI, not a one-off run. Install it with `npm install -g broods`, then run setup again.",
    );
  }
  const path = process.env.PATH ?? "/usr/bin:/bin";
  const command = [
    stableBinary(process.execPath, path),
    entry,
    "machine",
    "serve",
  ];
  if (LINUX) {
    restartWith(
      systemdUnit({ execStart: command, logFile: LOG_FILE, path: path }),
    );
    startUnit();

    return;
  }
  // Built before the old service stops, so a failed Swift build leaves it running.
  const menuBinary = buildSwiftHelper(DISPLAY_NAME, menuSource);
  const previousPlist = existsSync(serviceFile())
    ? readFileSync(serviceFile(), "utf8")
    : undefined;
  const plist = launchdPlist({
    label: SERVICE_LABEL,
    programArguments: [
      menuBinary,
      STATUS_FILE,
      PAUSED_FILE,
      CONFIG_FILE,
      serviceTarget(),
      menu ? "menu" : "headless",
      LOG_FILE,
      ...command,
    ],
    logFile: LOG_FILE,
    path: path,
  });
  // A rebuilt Broods binary gets a new macOS TCC identity and needs grants requested again.
  if (previousPlist && !previousPlist.includes(menuBinary)) {
    rmSync(SCREEN_ASKED_FILE, { force: true });
  }
  restartWith(plist);
  const loaded = launchctl([
    "bootstrap",
    `gui/${userInfo().uid}`,
    serviceFile(),
  ]);
  if (loaded.status !== 0) {
    throw new Error(`launchd refused the service: ${loaded.stderr.trim()}`);
  }
}

// Lingering starts the user's systemd at boot, so the service runs before anyone logs in.
function startUnit(): void {
  systemctl(["daemon-reload"]);
  const started = systemctl(["enable", "--now", SYSTEMD_UNIT]);
  if (started.status !== 0) {
    throw new Error(`systemd refused the service: ${started.stderr.trim()}`);
  }
  const user = userInfo().username;
  const linger = spawnSync(
    "loginctl",
    ["show-user", user, "--property=Linger", "--value"],
    { encoding: "utf8" },
  );
  if (
    linger.stdout?.trim() !== "yes" &&
    spawnSync("loginctl", ["enable-linger", user]).status !== 0
  ) {
    printWarning(
      `It runs only while you are logged in. Run \`sudo loginctl enable-linger ${user}\` to run it from boot.`,
    );
  }
}

// Asks for the password once. The rule goes to root over stdin, never through a file here.
function installSleepRule(): void {
  console.log(
    "macOS asks for your password to let this service keep the Mac awake with the lid closed, on power only:",
  );
  const written = spawnSync(
    SUDO,
    ["/bin/sh", "-c", `umask 337 && /bin/cat > ${SUDOERS_FILE}`],
    {
      input: sleepSudoersRule(userInfo().username),
      stdio: ["pipe", "inherit", "inherit"],
    },
  );
  const valid =
    written.status === 0 &&
    spawnSync(SUDO, [VISUDO, "-cf", SUDOERS_FILE], { stdio: "inherit" })
      .status === 0;
  if (!valid) {
    spawnSync(SUDO, ["/bin/rm", "-f", SUDOERS_FILE], { stdio: "inherit" });
    throw new Error(
      "The sleep rule was not installed, so --lid-closed is not active.",
    );
  }
}

function launchctl(args: string[]): { status: number | null; stderr: string } {
  const run = spawnSync("/bin/launchctl", args, { encoding: "utf8" });

  return { status: run.status, stderr: run.stderr ?? "" };
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

function screenStatusLine(
  computer: boolean | undefined,
  status: ServiceStatus | undefined,
): string {
  if (!computer) return "off";

  return (
    missingGrants(status?.screen) ??
    (status?.detail?.startsWith("screen control ")
      ? status.detail
      : "agents can see and control it, outside the bash sandbox")
  );
}

function screenUnavailable(
  screen: DesktopPermissions | undefined,
  error: string | undefined,
): string | undefined {
  const message = error
    ? `screen control could not start: ${error}`
    : missingGrants(screen);

  return message?.slice(0, MAX_UNAVAILABLE_CHARS);
}

function startGrantPoll(options: {
  enabled: boolean;
  initial: DesktopPermissions | undefined;
  log: (line: string) => void;
  onChange: (permissions: DesktopPermissions) => void;
  onGranted: () => void;
}): (() => void) | undefined {
  if (!options.enabled || !options.initial) return undefined;

  return watchScreenGrants({
    check: async (): Promise<DesktopPermissions | undefined> =>
      (await screenGrants(options.log, false)).permissions,
    initial: options.initial,
    onChange: options.onChange,
    onGranted: options.onGranted,
  });
}

// Resolves when the paused file appears or goes, or on a stop.
function pausedChange(signal: AbortSignal): Promise<void> {
  return new Promise((done): void => {
    const paused = existsSync(PAUSED_FILE);
    const finish = (): void => {
      watcher.close();
      signal.removeEventListener("abort", finish);
      done();
    };
    const watcher = watch(SERVICE_DIR, (): void => {
      if (existsSync(PAUSED_FILE) !== paused) finish();
    });
    signal.addEventListener("abort", finish, { once: true });
  });
}

function readConfig(): MachineServiceConfig {
  if (!existsSync(CONFIG_FILE)) {
    throw new Error("Not set up on this computer. Run `broods machine setup`.");
  }
  const config: MachineServiceConfig = JSON.parse(
    readFileSync(CONFIG_FILE, "utf8"),
  );

  return config;
}

// Undefined while the service is mid-write or has removed the file: the next read sees it whole.
function readStatus(): ServiceStatus | undefined {
  try {
    const status: ServiceStatus = JSON.parse(readFileSync(STATUS_FILE, "utf8"));

    return status;
  } catch {
    return undefined;
  }
}

// Finds or creates the account-level record, puts this computer's key on it and sets its list.
async function registerComputer(
  client: BroodsAccountClient,
  name: string,
  keyKind: NonNullable<MachineServiceConfig["key"]>,
  rotate: boolean,
  agents: string[] | undefined,
): Promise<{ allowedAgents: string[]; publicKey: string; sandboxId: string }> {
  const named = (await client.listSandboxes()).filter(
    (entry): boolean => entry.name === name,
  );
  const existing = named.find(
    (entry): boolean =>
      entry.projectId === undefined && entry.config.provider === "machine",
  );
  if (!existing && named.length > 0) {
    throw new Error(
      `Another sandbox of this account is named ${name}. Pass another name: broods machine setup <name>.`,
    );
  }
  const sandbox =
    existing ??
    (await client.createSandbox({
      name: name,
      description: `${hostname()}, registered by broods machine setup`,
      config: { provider: "machine", network: { mode: "allow-all" } },
    }));
  const registered = (await client.listMachines()).find(
    (entry): boolean => entry.sandboxId === sandbox.sandboxId,
  );
  if (rotate) rmSync(KEY_FILE, { force: true });
  const publicKey = await createOrReadKey(keyKind);
  const ours = registered?.keyId === sha256(publicKey);
  if (registered && !ours && !rotate) {
    throw new Error(
      `${name} is already registered with another key. Pass --rotate to replace it, which disconnects the computer that holds it.`,
    );
  }
  if (!ours) {
    await client.registerMachine(sandbox.sandboxId, publicKey, {
      rotate: registered !== undefined,
    });
  }
  const wanted = agents?.filter((id): boolean => id.trim() !== "");
  if (wanted) await client.setMachineAgents(sandbox.sandboxId, wanted);

  return {
    allowedAgents: wanted ?? registered?.allowedAgents ?? [],
    publicKey: publicKey,
    sandboxId: sandbox.sandboxId,
  };
}

// Asked from inside the service, so macOS lists the grants under Broods, not a terminal.
// The prompts show once per setup. A helper that cannot start leaves screen control off.
async function screenGrants(
  log: (line: string) => void,
  request: boolean,
): Promise<ScreenCheck> {
  try {
    const desktop = await startDesktop(request, { overlay: false });
    desktop.driver.stop();
    if (request) writePrivate(SCREEN_ASKED_FILE, "");

    return { permissions: desktop.permissions };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`screen control is off: ${message}`);

    return { error: message };
  }
}

function removeSleepRule(): void {
  spawnSync(SUDO, ["-n", PMSET, "-a", "disablesleep", "0"], {
    stdio: "ignore",
  });
  console.log(
    "macOS asks for your password to remove the lid-closed sleep rule:",
  );
  spawnSync(SUDO, ["/bin/rm", "-f", SUDOERS_FILE], { stdio: "inherit" });
}

// Stops the old service and writes the new definition in its place.
function restartWith(definition: string): void {
  mkdirSync(join(serviceFile(), ".."), { recursive: true });
  unload();
  rmSync(STATUS_FILE, { force: true });
  if (!existsSync(LOG_FILE)) writePrivate(LOG_FILE, "");
  writeFileSync(serviceFile(), definition);
}

function serviceFile(): string {
  return LINUX
    ? join(unitFolder(), SYSTEMD_UNIT)
    : join(homedir(), "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
}

async function serviceKey(config: MachineServiceConfig): Promise<MachineKey> {
  const kind = config.key ?? "enclave";
  if (kind === "tpm") return tpmKey(KEY_FILE, config.publicKey);
  if (kind === "file") return createMachineKey(readFileSync(KEY_FILE, "utf8"));

  return {
    publicKey: config.publicKey,
    sign: (message: string): Promise<Uint8Array> =>
      Promise.resolve(
        new Uint8Array(Buffer.from(enclave("sign", message), "base64")),
      ),
  };
}

function serviceLoaded(): boolean {
  return LINUX
    ? systemctl(["is-enabled", "--quiet", SYSTEMD_UNIT]).status === 0
    : launchctl(["print", serviceTarget()]).status === 0;
}

function serviceRunning(): boolean {
  return LINUX
    ? systemctl(["is-active", "--quiet", SYSTEMD_UNIT]).status === 0
    : serviceLoaded();
}

// A saved state is stale while systemd waits to restart a crashed service.
function serviceState(
  loaded: boolean,
  status: ServiceStatus | undefined,
): ServiceStatus["state"] | "starting" {
  if (!loaded) return "stopped";

  const running = LINUX ? serviceRunning() : loaded;

  return running ? (status?.state ?? "starting") : "starting";
}

function serviceTarget(): string {
  return `gui/${userInfo().uid}/${SERVICE_LABEL}`;
}

// Where the key lives. Refuses before the browser login when this computer lacks what it needs.
function setupKey(args: string[]): NonNullable<MachineServiceConfig["key"]> {
  if (!LINUX) {
    if (process.platform === "darwin") return "enclave";
    throw new Error(
      "broods machine setup runs on macOS and Linux. Elsewhere run `broods machine <sandbox>` under your own service manager.",
    );
  }
  const macOnly = ["--computer", "--lid-closed", "--no-sleep"].filter(
    (flag): boolean => hasFlag(args, flag),
  );
  if (macOnly.length > 0) {
    throw new Error(`${macOnly.join(", ")} work on macOS only.`);
  }
  const software = hasFlag(args, "--software-key");
  const key = software ? undefined : tpmProblem();
  if (key) throw new Error(key);
  const lock = hasFlag(args, "--no-sandbox") ? undefined : bwrapProblem();
  if (lock) {
    throw new Error(
      `${lock}\nOr pass --no-sandbox to let agents' bash read ~/.broods.`,
    );
  }

  return software ? "file" : "tpm";
}

// What setup tells the user once the service runs.
function setupNotices(config: MachineServiceConfig, agents: number): void {
  if (agents === 0) {
    printWarning(
      "It serves no agent yet. Allow one with `broods machine agents add <agentId>`, and list its name in the agent's sandboxes.",
    );
  }
  const grants = config.computer
    ? missingGrants(readStatus()?.screen)
    : undefined;
  if (grants) printWarning(`${grants[0]?.toUpperCase()}${grants.slice(1)}.`);
  if (config.key === "file") {
    printWarning(
      "Its key is a file in ~/.broods, not in a TPM chip: anyone who copies the file can connect as this computer.",
    );
  }
  if (!LINUX && !config.noSleep) {
    console.log(
      "On battery it may sleep 15 minutes after agents stop working. Add --no-sleep to keep it awake.",
    );
  }
  if (!LINUX && !config.lidClosed) {
    console.log(
      "It stays awake on power with the lid open. Add --lid-closed to keep it reachable with the lid closed while charging.",
    );
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function systemctl(args: string[]): { status: number | null; stderr: string } {
  const run = spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });

  return { status: run.status, stderr: run.stderr ?? "" };
}

// launchd answers a bootout before the process is gone, and refuses a bootstrap until it is.
function unload(): void {
  if (LINUX) {
    systemctl(["disable", "--now", SYSTEMD_UNIT]);

    return;
  }
  launchctl(["bootout", serviceTarget()]);
  for (let tries = 0; tries < 50; tries += 1) {
    if (launchctl(["print", serviceTarget()]).status !== 0) return;
    spawnSync("/bin/sleep", ["0.2"]);
  }
}

async function waitForState(wanted: ServiceStatus["state"]): Promise<string> {
  const deadline = Date.now() + CONNECT_WAIT_MS;
  let state = "starting";
  while (Date.now() < deadline) {
    state = readStatus()?.state ?? state;
    if (state === wanted || state === "stopped") break;
    await new Promise((next): void => void setTimeout(next, 500));
  }

  return state;
}

// Lid-close sleep is off only on the charger and while not paused, and always back on at exit.
function watchPower(log: (line: string) => void): {
  pause: (paused: boolean) => void;
  stop: () => void;
} {
  let awake: boolean | undefined;
  let paused = false;
  const apply = (wanted: boolean): void => {
    if (wanted === awake) return;
    const run = spawnSync(
      SUDO,
      ["-n", PMSET, "-a", "disablesleep", wanted ? "1" : "0"],
      { encoding: "utf8" },
    );
    if (run.status !== 0) {
      log(`could not change lid-close sleep: ${(run.stderr ?? "").trim()}`);

      return;
    }
    awake = wanted;
    log(
      wanted
        ? "on power: staying awake with the lid closed"
        : "lid-close sleep is back on",
    );
  };
  const check = (): void =>
    apply(
      !paused &&
        onAcPower(
          spawnSync(PMSET, ["-g", "batt"], { encoding: "utf8" }).stdout ?? "",
        ),
    );
  check();
  const timer = setInterval(check, POWER_CHECK_MS);

  return {
    pause: (value: boolean): void => {
      paused = value;
      check();
    },
    stop: (): void => {
      clearInterval(timer);
      apply(false);
    },
  };
}

// One caffeinate while connected: -s holds sleep off on power, -is also on battery during work.
function watchSleep(
  noSleep: boolean,
  log: (line: string) => void,
): {
  pause: (paused: boolean) => void;
  record: (entry: MachineAuditEntry) => void;
  stop: () => void;
} {
  let flags = "";
  let grace: ReturnType<typeof setTimeout> | undefined;
  let hold: ChildProcess | undefined;
  let lastWork = 0;
  let paused = true;
  let running = 0;
  const apply = (): void => {
    const busy =
      noSleep ||
      staysAwake({ lastWork: lastWork, now: Date.now(), running: running });
    const wanted = paused ? "" : busy ? "-is" : "-s";
    if (wanted === flags) return;
    hold?.kill();
    hold = wanted
      ? spawn(CAFFEINATE, [wanted, "-w", String(process.pid)], {
          stdio: "ignore",
        })
      : undefined;
    // Pause and resume are logged by the service already.
    if (flags && wanted) {
      log(
        busy
          ? "agents at work: idle sleep is off on battery too"
          : "no agent work for 15 minutes: idle sleep is allowed on battery",
      );
    }
    flags = wanted;
  };

  return {
    pause: (value: boolean): void => {
      paused = value;
      apply();
    },
    record: (entry: MachineAuditEntry): void => {
      if (!AGENT_WORK.has(entry.kind)) return;
      if (entry.kind === "exec" && entry.exitCode === undefined) running += 1;
      if (entry.kind === "exit") running = Math.max(0, running - 1);
      lastWork = Date.now();
      clearTimeout(grace);
      // The timer is reset on every entry, so when it fires the work is 15 minutes old.
      grace = setTimeout((): void => {
        lastWork = 0;
        apply();
      }, IDLE_GRACE_MS);
      apply();
    },
    stop: (): void => {
      clearTimeout(grace);
      paused = true;
      apply();
    },
  };
}

function writePrivate(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}
