import type { CliHandChanges, CliStageDeploy, DiffEntry } from "../sync.ts";

const RESET = "\x1b[0m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const UNDERLINE = "\x1b[4m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";
const CYAN = "\x1b[36m";
const LABEL_BG_GREEN = "\x1b[42m\x1b[30m\x1b[1m";
const LABEL_BG_YELLOW = "\x1b[43m\x1b[30m\x1b[1m";

let quiet = false;

export interface FormatOptions {
  color?: boolean;
  now?: Date;
  /** The stream whose TTY decides color. */
  stream?: "stdout" | "stderr";
}

export interface DeploymentTarget {
  project: string;
  stage: string;
  dashboardUrl: string;
}

// Local state only: help prints it, so it must never cost a network call.
export interface HelpContext {
  loggedIn: boolean;
  org?: string;
  project?: string;
  projectGuess: string;
  server: string;
  stage: string;
}

export function formatChoiceRow(
  text: string,
  current: boolean,
  options: FormatOptions = {},
): string {
  const row = `${current ? "*" : " "} ${text}`;

  return current ? paint(row, `${BOLD}${CYAN}`, shouldUseColor(options)) : row;
}

export function formatContext(
  context: HelpContext,
  options: FormatOptions = {},
): string[] {
  const color = shouldUseColor(options);
  const label = (name: string): string => paint(name.padEnd(9), DIM, color);
  const org = !context.loggedIn
    ? paint("not logged in", YELLOW, color)
    : (context.org ?? paint("unknown, run broods whoami", DIM, color));
  const project =
    context.project ??
    `none ${paint(`(${context.projectGuess} from folder name)`, DIM, color)}`;

  return [
    `  ${label("org")}${org}`,
    `  ${label("project")}${project}`,
    `  ${label("stage")}${paintStage(context.stage, color)}`,
    `  ${label("server")}${context.server}`,
  ];
}

export function formatDeploymentTarget(
  target: DeploymentTarget,
  options: FormatOptions = {},
): string {
  const color = shouldUseColor(options);
  // Green only for Development, so syncing Production never looks routine.
  const stageLabel = stageDisplayName(target.stage);
  const development = stageLabel === "Development";
  const bar = paint("▌", development ? GREEN : YELLOW, color);
  const label = color
    ? `${development ? LABEL_BG_GREEN : LABEL_BG_YELLOW} ${stageLabel} ${RESET}`
    : `[${stageLabel}]`;
  const dashboardText = color
    ? paint("dashboard", UNDERLINE, color)
    : "dashboard";
  const deepLink = `${target.dashboardUrl}?project=${encodeURIComponent(target.project)}&stage=${encodeURIComponent(target.stage)}`;
  const url = paint(deepLink, `${DIM}${UNDERLINE}`, color);

  return [
    `${bar} Syncing ${stageLabel}: ${paint(target.project, "", color)}`,
    `${bar} ${label} ${target.stage} (${dashboardText})`,
    `${bar} ${paint("└─", DIM, color)} ${url}`,
  ].join("\n");
}

export function formatDiffEntries(
  entries: DiffEntry[],
  options: FormatOptions = {},
): string[] {
  const color = shouldUseColor(options);

  return entries.map((entry): string => {
    const marker = formatDiffMarker(entry.operation, color);
    if (entry.operation === "rename" && entry.previousName) {
      return `  ${marker} ${entry.kind}:${entry.previousName} -> ${entry.name}`;
    }

    return `  ${marker} ${entry.kind}:${entry.name}`;
  });
}

export function formatEnvSync(
  names: string[],
  options: FormatOptions = {},
): string {
  const color = shouldUseColor(options);
  const bar = paint("▌", GREEN, color);
  const arrow = paint("↑", GREEN, color);

  return `${bar} ${arrow} Synced ${names.length} env var(s) from .env.local: ${names.join(", ")}`;
}

export function formatError(
  message: string,
  options: FormatOptions = {},
): string {
  return `${paint("✖", RED, shouldUseColor(options))} ${message}`;
}

const DEPLOY_FROM: Record<CliStageDeploy["origin"], string> = {
  apply: "Apply",
  cli: "laptop",
  github: "CI",
};

/** What `broods deploys` prints: one line per deploy, then what it changed or why it failed. */
export function formatDeploys(
  deploys: readonly CliStageDeploy[],
  now: number,
): string {
  const rows = deploys.map((deploy): string[] => [
    `#${deploy.number}`,
    deploy.status,
    formatAgo(now - deploy.createdAt),
    deploy.by,
    DEPLOY_FROM[deploy.origin],
    deploy.commitSha
      ? `${deploy.commitSha.slice(0, 7)}${deploy.dirty ? "+" : ""}`
      : "-",
    deploy.title ?? "",
  ]);
  const widths = [0, 1, 2, 3, 4, 5].map((column): number =>
    Math.max(...rows.map((row): number => row[column]!.length)),
  );

  return deploys
    .flatMap((deploy, index): string[] => [
      rows[index]!.map((cell, column): string =>
        cell.padEnd(widths[column] ?? 0),
      )
        .join("  ")
        .trimEnd(),
      ...(deploy.error ? [`    ${deploy.error.split("\n")[0]}`] : []),
      ...deploy.changes.map(
        (entry): string =>
          `    ${entry.change} ${entry.kind} ${entry.name}${entry.fields?.length ? ` (${entry.fields.join(", ")})` : ""}`,
      ),
    ])
    .join("\n");
}

/** The refusal `deploy` prints; `declared` holds the `kind:name` of everything the code defines. */
export function formatHandChanges(
  target: string,
  hand: CliHandChanges,
  declared: ReadonlySet<string>,
  now: number,
): string {
  const rows = hand.changes.map((entry): string[] => [
    entry.change,
    entry.kind,
    entry.name,
    `${entry.by}, ${formatAgo(now - entry.at)}`,
    !declared.has(`${entry.kind}:${entry.name}`)
      ? ""
      : entry.change === "removed"
        ? "code owns this: deploy creates it again"
        : "code owns this: deploy puts the code's version back",
  ]);
  const widths = [0, 1, 2, 3].map((column): number =>
    Math.max(...rows.map((row): number => row[column]!.length)),
  );
  const since =
    hand.syncedAt === null ? "" : ` (${formatAgo(now - hand.syncedAt)})`;

  const unchecked =
    hand.unchecked === "old"
      ? "The last deploy is older than the account keeps its audit records, so older changes are not listed."
      : hand.unchecked === "busy"
        ? "The account changed too much since the last deploy to read every change."
        : null;

  return [
    rows.length > 0
      ? `Deploy stopped: ${target} was changed by hand since the last deploy${since}.`
      : `Deploy stopped: ${target} could not be checked for changes made by hand since the last deploy${since}.`,
    "",
    ...rows.map((row): string =>
      `  ${row.map((cell, column): string => cell.padEnd(widths[column] ?? 0)).join("   ")}`.trimEnd(),
    ),
    ...(rows.length > 0 && unchecked ? [""] : []),
    ...(unchecked ? [`  ${unchecked}`] : []),
    "",
    "Nothing was deployed.",
    "  To keep a change to something code owns, copy it into broods/ first.",
    "  To go ahead, run the same command again with --overwrite.",
  ].join("\n");
}

export function formatNext(
  entries: readonly (readonly [string, string])[],
  options: FormatOptions = {},
): string[] {
  const color = shouldUseColor(options);
  const width =
    Math.max(...entries.map(([command]): number => command.length)) + 2;

  return entries.map(
    ([command, reason]): string =>
      `  ${command.padEnd(width)}${paint(reason, DIM, color)}`,
  );
}

export function formatReadyLine(
  durationMs: number,
  options: FormatOptions = {},
): string {
  const time = (options.now ?? new Date()).toTimeString().slice(0, 8);

  return `${paint("✔", GREEN, shouldUseColor(options))} ${time} Resources ready! (${formatDuration(durationMs)})`;
}

export function formatSuccess(
  message: string,
  options: FormatOptions = {},
): string {
  return `${paint("✔", GREEN, shouldUseColor(options))} ${message}`;
}

export function formatTarget(
  project: string,
  stage: string,
  options: FormatOptions & { note?: string } = {},
): string {
  const color = shouldUseColor(options);
  const suffix = options.note
    ? `  ${paint(`(${options.note})`, DIM, color)}`
    : "";

  return `  ${paint("now", DIM, color)}  ${project} → ${paintStage(stage, color)}${suffix}`;
}

export function formatWarning(
  message: string,
  options: FormatOptions = {},
): string {
  return paint(`! ${message}`, YELLOW, shouldUseColor(options));
}

export function printDeploymentTarget(target: DeploymentTarget): void {
  console.error(formatDeploymentTarget(target));
}

export function printDiffEntries(entries: DiffEntry[]): void {
  for (const line of formatDiffEntries(entries)) console.log(line);
}

export function printEnvSync(names: string[]): void {
  console.error(formatEnvSync(names));
}

// Straight to stderr, so --quiet never hides it.
export function printError(message: string): void {
  process.stderr.write(`${formatError(message, { stream: "stderr" })}\n`);
}

export function printReadyLine(durationMs: number): void {
  console.error(formatReadyLine(durationMs));
}

export function printSuccess(message: string): void {
  console.log(formatSuccess(message, { stream: "stdout" }));
}

export function printWarning(message: string): void {
  if (quiet) return;
  console.log(formatWarning(message, { stream: "stdout" }));
}

// --quiet: results on stdout and errors stay; notices, warnings and progress on stderr go.
export function silenceNotices(): void {
  quiet = true;
  console.error = (): void => {};
  console.warn = (): void => {};
}

// --verbose: each HTTP request's method, path, status and time on stderr. Queries and
// download tokens are left out, since both can carry credentials.
export function traceRequests(): void {
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : input);
      const method =
        init?.method ?? (input instanceof Request ? input.method : "GET");
      const path = url.pathname.replace(
        /^(\/v1\/(?:downloads|uploads)\/).+/,
        "$1…",
      );
      const started = performance.now();
      const line = (outcome: string): boolean =>
        process.stderr.write(
          `${method} ${url.origin}${path} ${outcome} ${Math.round(performance.now() - started)}ms\n`,
        );
      try {
        const response = await original(input, init);
        line(String(response.status));

        return response;
      } catch (error) {
        line("failed");
        throw error;
      }
    },
    original,
  );
}

function formatDiffMarker(
  operation: DiffEntry["operation"],
  color: boolean,
): string {
  if (operation === "create") return `[${paint("+", GREEN, color)}]`;
  if (operation === "rename") return `[${paint("~", YELLOW, color)}]`;
  if (operation === "update") return `[${paint("*", CYAN, color)}]`;

  return `[${paint("-", RED, color)}]`;
}

function formatAgo(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);

  return days === 1 ? "yesterday" : `${days} days ago`;
}

export function formatDuration(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;

  return `${Math.max(ms, 0).toFixed(1)}ms`;
}

function paint(value: string, style: string, color: boolean): string {
  return color ? `${style}${value}${RESET}` : value;
}

function paintStage(stage: string, color: boolean): string {
  const development = stageDisplayName(stage) === "Development";

  return paint(stage, development ? GREEN : YELLOW, color);
}

function shouldUseColor(options: FormatOptions): boolean {
  if (options.color !== undefined) return options.color;
  if (Object.hasOwn(process.env, "NO_COLOR")) return false;
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== "0") return true;

  const stream = options.stream === "stdout" ? process.stdout : process.stderr;

  return stream.isTTY && process.env.TERM !== "dumb";
}

// The backend canonicalizes the reserved `development` and `production`; others stay verbatim.
function stageDisplayName(stage: string): string {
  const normalized = stage.trim().toLowerCase();
  if (normalized === "development") return "Development";
  if (normalized === "production") return "Production";

  return stage.trim();
}
