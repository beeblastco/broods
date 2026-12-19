// `config.services`: a shell supervisor per service and the status files it writes.
// The lambda image's supervisor (POST /services) writes the same files, so one reader serves all.

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import type { SandboxService } from "@broods/convex/model/sandboxRules";
import type { SandboxExecutor, SandboxExecutorConfig } from "./types.ts";
import { shellQuote } from "./utils.ts";

const SERVICES_DIR = "/tmp/broods-services";
const BOOT_ID_FILE = "/proc/sys/kernel/random/boot_id";
const MAX_BACKOFF_SECONDS = 30;
// A run this long resets the backoff to one second.
const HEALTHY_SECONDS = 10;
const LOG_KEEP_BYTES = 512 * 1024;
const STATUS_SECONDS = 30;

export type SandboxServiceState = "running" | "backoff" | "stopped";

export interface SandboxServiceStatus {
  name: string;
  state: SandboxServiceState;
  restarts: number;
}

/** Where the supervisors keep their files; a machine is shared, so each config gets its own. */
export function serviceDir(config: SandboxExecutorConfig): string {
  return config.provider === "machine"
    ? `${SERVICES_DIR}/${config.controlPlane?.sandboxConfigId ?? "default"}`
    : SERVICES_DIR;
}

/** The lifecycle hooks' `services` argument; none when the config declares no service. */
export function declaredServices(
  config: SandboxExecutorConfig,
): { dir: string; list: readonly SandboxService[] } | undefined {
  return config.services?.length
    ? { dir: serviceDir(config), list: config.services }
    : undefined;
}

/**
 * Starts a supervisor for each service with none alive from this boot, restarts one whose
 * command changed, and stops the supervisors of services no longer declared. Idempotent.
 */
export function ensureServicesScript(
  dir: string,
  services: readonly SandboxService[],
): string {
  const d = shellQuote(dir);
  const names = services.map((service) => service.name).join(" ");

  return [
    `__sd=${d}`,
    `mkdir -p -m 700 "$__sd" || exit 1`,
    `__boot=$(cat ${BOOT_ID_FILE} 2>/dev/null); [ -n "$__boot" ] || __boot=none`,
    `__live() { [ -f "$__sd/$1.sup" ] || return 1; read -r p b h < "$__sd/$1.sup"; [ "$b" = "$__boot" ] && [ "$h" = "$2" ] && kill -0 "$p" 2>/dev/null; }`,
    `__stop() { if [ -f "$__sd/$1.sup" ]; then read -r p b h < "$__sd/$1.sup"; if [ "$b" = "$__boot" ]; then kill -TERM -"$p" 2>/dev/null; (sleep 2; kill -KILL -"$p" 2>/dev/null) >/dev/null 2>&1 & fi; rm -f "$__sd/$1.sup"; fi; }`,
    `for __f in "$__sd"/*.sup; do [ -e "$__f" ] || continue; __n=$(basename "$__f" .sup); case " ${names} " in *" $__n "*) ;; *) __stop "$__n"; rm -f "$__sd/$__n".*;; esac; done`,
    ...services.map((service): string => {
      const hash = serviceHash(service);
      const wrapper = Buffer.from(supervisorScript(dir, service), "utf8");
      const n = shellQuote(service.name);

      return `__live ${n} ${hash} || { __stop ${n}; setsid bash -c "$(printf %s ${shellQuote(wrapper.toString("base64"))} | base64 -d)" < /dev/null > /dev/null 2>&1 & echo "$! $__boot ${hash}" > "$__sd/"${n}.sup; }`;
    }),
    "true",
  ].join("\n");
}

/** One line per declared service; a service without a live supervisor from this boot is stopped. */
export function serviceStatusScript(
  dir: string,
  names: readonly string[],
): string {
  return [
    `__sd=${shellQuote(dir)}`,
    `__boot=$(cat ${BOOT_ID_FILE} 2>/dev/null); [ -n "$__boot" ] || __boot=none`,
    `for __n in ${names.map(shellQuote).join(" ")}; do`,
    `  __st=stopped`,
    `  if [ -f "$__sd/$__n.sup" ]; then read -r p b h < "$__sd/$__n.sup"; if [ "$b" = "$__boot" ] && kill -0 "$p" 2>/dev/null; then __st=$(cat "$__sd/$__n.state" 2>/dev/null || echo running); fi; fi`,
    `  printf '%s\\t%s\\t%s\\n' "$__n" "$__st" "$(cat "$__sd/$__n.restarts" 2>/dev/null || echo 0)"`,
    `done`,
  ].join("\n");
}

export function parseServiceStatus(stdout: string): SandboxServiceStatus[] {
  return stdout
    .split("\n")
    .filter((line) => line.includes("\t"))
    .map((line): SandboxServiceStatus => {
      const [name = "", state = "", restarts = "0"] = line.split("\t");

      return {
        name: name,
        state: state === "running" || state === "backoff" ? state : "stopped",
        restarts: Number.parseInt(restarts, 10) || 0,
      };
    });
}

/** The declared services' state on one reservation; on most providers it wakes a suspended one. */
export async function readServices(
  executor: SandboxExecutor,
  config: SandboxExecutorConfig,
  reservationKey: string,
): Promise<SandboxServiceStatus[]> {
  const names = (config.services ?? []).map((service) => service.name);
  if (names.length === 0) return [];
  const result = await executor.run({
    code: serviceStatusScript(serviceDir(config), names),
    reservationKey: reservationKey,
    timeoutSeconds: STATUS_SECONDS,
    outputLimitBytes: 64 * 1024,
  });
  if (result.exitCode !== 0)
    throw new Error(
      result.stderr.trim() || `the service status exited ${result.exitCode}`,
    );

  return parseServiceStatus(result.stdout);
}

// The loop each service runs under: restart on exit, backoff doubling to 30 s, a capped log.
function supervisorScript(dir: string, service: SandboxService): string {
  const f = (ext: string): string =>
    shellQuote(`${dir}/${service.name}.${ext}`);

  return [
    `echo 0 > ${f("restarts")}`,
    ...(service.cwd ? [`cd ${shellQuote(service.cwd)} || exit 1`] : []),
    `r=0; w=1`,
    `while :; do`,
    `  if [ "$(wc -c < ${f("log")} 2>/dev/null || echo 0)" -gt ${LOG_KEEP_BYTES * 2} ]; then tail -c ${LOG_KEEP_BYTES} ${f("log")} > ${f("log.tmp")} && mv -f ${f("log.tmp")} ${f("log")}; fi`,
    `  echo running > ${f("state")}`,
    `  s=$(date +%s)`,
    `  (\n${service.command}\n) < /dev/null >> ${f("log")} 2>&1`,
    `  r=$((r + 1)); echo "$r" > ${f("restarts")}; echo backoff > ${f("state")}`,
    `  if [ $(($(date +%s) - s)) -ge ${HEALTHY_SECONDS} ]; then w=1; fi`,
    `  sleep "$w"; w=$((w * 2)); if [ "$w" -gt ${MAX_BACKOFF_SECONDS} ]; then w=${MAX_BACKOFF_SECONDS}; fi`,
    `done`,
  ].join("\n");
}

function serviceHash(service: SandboxService): string {
  return createHash("sha256")
    .update(JSON.stringify([service.command, service.cwd ?? ""]))
    .digest("hex")
    .slice(0, 16);
}
