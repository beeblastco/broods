import { Buffer } from "node:buffer";
import type {
  SandboxJobCallback,
  SandboxJobRead,
  SandboxJobReadRequest,
  SandboxJobStatus,
} from "./types.ts";
import { shellQuote } from "./utils.ts";

const BOOT_ID_FILE = "/proc/sys/kernel/random/boot_id";
// Linux reports process times in 1/100 s to programs, whatever the kernel's own tick is.
const CPU_TICKS_PER_SECOND = 100;
// CPU of the job's session and of every descendant, so a child in a session of its own counts.
const CPU_TICKS_SCRIPT = [
  "declare -A up ses cpu own",
  "for s in /proc/[0-9]*/stat; do",
  '  IFS= read -rd "" l 2>/dev/null < "$s"; [ -n "$l" ] || continue',
  "  p=${l%% *}; f=(${l##*) })",
  "  up[$p]=${f[1]}; ses[$p]=${f[3]}; cpu[$p]=$((f[11] + f[12] + f[13] + f[14]))",
  "done 2>/dev/null",
  "own[$1]=1; n=0; more=1",
  "while [ $more = 1 ]; do more=0",
  '  for p in "${!cpu[@]}"; do',
  '    if [ -z "${own[$p]}" ] && { [ "${ses[$p]}" = "$1" ] || [ -n "${own[${up[$p]}]}" ]; }; then own[$p]=1; more=1; fi',
  "  done",
  "done",
  'for p in "${!own[@]}"; do n=$((n + ${cpu[$p]:-0})); done',
  "echo $n",
].join("\n");

// `kill -0` also finds a dead process that the machine's init never reaped.
const JOB_ALIVE = `kill -0 "$j" 2>/dev/null && ! grep -q '^State:[[:space:]]*Z' "/proc/$j/status" 2>/dev/null`;

export interface LaunchOptions {
  maxConcurrentJobs: number;
  callback?: SandboxJobCallback;
}

// The token rides the launching exec's env, never the script text.
export function callbackEnv(
  callback: SandboxJobCallback | undefined,
): Record<string, string> {
  return callback ? { __CB_TOKEN: callback.token } : {};
}

// python3 ships in every sandbox image; a failed POST is swallowed and async_status still polls.
export function callbackSnippet(
  callback: SandboxJobCallback,
  logFile: string,
): string {
  const env = [
    `__CB_URL=${shellQuote(callback.url)}`,
    `__CB_LOG=${shellQuote(logFile)}`,
    `__CB_CODE="$__rc"`,
    `__CB_TOKEN="\${__token:-$__CB_TOKEN}"`,
  ].join(" ");
  const py = [
    `import json,os,urllib.request`,
    `code=os.environ.get("__CB_CODE","")`,
    `try:`,
    `    with open(os.environ["__CB_LOG"],"rb") as fh: logs=fh.read()[-32768:].decode("utf-8","replace")`,
    `except Exception: logs=""`,
    `try: ec=int(code)`,
    `except Exception: ec=None`,
    `ok = code=="0"`,
    `body={"status":"completed" if ok else "failed","response":{"exitCode":ec,"logs":logs}}`,
    `if not ok: body["error"]="Background job exited with code %s\\n%s"%(code,logs)`,
    `req=urllib.request.Request(os.environ["__CB_URL"],data=json.dumps(body).encode("utf-8"),method="POST",headers={"Content-Type":"application/json","x-job-token":os.environ["__CB_TOKEN"]})`,
    `try: urllib.request.urlopen(req,timeout=15)`,
    `except Exception: pass`,
  ].join("\n");

  return `${env} python3 - <<'__FPCB__' >/dev/null 2>&1 || true\n${py}\n__FPCB__`;
}

export function generateJobId(): string {
  return `job_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

// The boot id in `.running` lets a poll tell a live job from one lost to a sandbox recreate.
export function launchScript(
  jobsDir: string,
  jobId: string,
  workDir: string,
  code: string,
  options: LaunchOptions,
): string {
  assertSafeJobId(jobId);
  const q = shellQuote;
  const f = (ext: string): string => q(`${jobsDir}/${jobId}.${ext}`);
  // Taken out of the env first, so a job that prints its env does not print the token.
  const wrapper = [
    `__token="$__CB_TOKEN"; unset __CB_TOKEN`,
    `echo $$ > ${f("pid")}`,
    `cd ${q(workDir)}`,
    // A subshell: an `exit` in the job must not end the wrapper before it stores the exit code.
    `(\n${code}\n) > ${f("log")} 2>&1`,
    `__rc=$?`,
    `echo $__rc > ${f("exit")}`,
    ...(options.callback
      ? [callbackSnippet(options.callback, `${jobsDir}/${jobId}.log`)]
      : []),
    `rm -f ${f("running")}`,
  ].join("\n");
  const wrapperB64 = Buffer.from(wrapper, "utf8").toString("base64");

  return [
    `mkdir -p ${q(jobsDir)}`,
    `__running=$(ls ${q(jobsDir)}/*.running 2>/dev/null | wc -l)`,
    `if [ "$__running" -ge ${options.maxConcurrentJobs} ]; then echo "background job limit reached (${options.maxConcurrentJobs} concurrent)" >&2; exit 1; fi`,
    `cat ${q(BOOT_ID_FILE)} > ${f("running")} 2>/dev/null || : > ${f("running")}`,
    `setsid bash -c "$(printf %s ${q(wrapperB64)} | base64 -d)" < /dev/null > /dev/null 2>&1 &`,
  ].join("\n");
}

/**
 * `onCreate` once per machine, then `onResume`. Machines share a mounted workspace, so there the
 * marker and the lock lie on the machine's own disk.
 */
export function lifecycleScript(
  workDir: string,
  onCreate?: string[],
  onResume?: string[],
): string | undefined {
  if (!onCreate?.length && !onResume?.length) return undefined;
  const ownDir = `/var/tmp/fp-setup${workDir.replaceAll("/", "-")}`;
  const marker = '"$__setup/.fp-setup-done"';
  // Runs sharing a machine run onCreate once; a lock held 10 minutes was left by a killed run.
  const lock = '"$__setup/.fp-setup-lock"';

  return [
    "set -e",
    `mkdir -p ${shellQuote(workDir)}`,
    `cd ${shellQuote(workDir)}`,
    ...(onCreate?.length
      ? [
          `__setup=${shellQuote(workDir)}`,
          `if mountpoint ${shellQuote(workDir)} >/dev/null 2>&1; then __setup=${shellQuote(ownDir)}; mkdir -p "$__setup"; fi`,
          `if [ ! -f ${marker} ]; then`,
          "  __waited=0",
          `  until mkdir ${lock} 2>/dev/null; do`,
          '    if [ "$__waited" -ge 600 ]; then break; fi',
          "    sleep 1",
          "    __waited=$((__waited + 1))",
          "  done",
          `  trap 'rmdir ${lock} 2>/dev/null' EXIT`,
          `  if [ ! -f ${marker} ]; then`,
          ...onCreate,
          `    touch ${marker}`,
          "  fi",
          `  rmdir ${lock} 2>/dev/null || true`,
          "  trap - EXIT",
          "fi",
        ]
      : []),
    ...(onResume ?? []),
  ].join("\n");
}

export function logsScript(
  jobsDir: string,
  jobId: string,
  bytes: number,
): string {
  assertSafeJobId(jobId);

  return `tail -c ${bytes} ${shellQuote(`${jobsDir}/${jobId}.log`)} 2>/dev/null || true`;
}

export function parseJobRead(jobId: string, stdout: string): SandboxJobRead {
  const [status = "", chunk = "", used = ""] = stdout.split("\n");
  // A cut-off reply is no news of the job; only the script's own words may settle it.
  if (!/^(running|unknown|done \d+)$/.test(status.trim())) {
    throw new Error("job read returned no status");
  }
  const { state, exitCode } = parseJobStatus(jobId, status);
  const usage = /^(\d+) (\d+)$/.exec(used.trim());

  return {
    state: state,
    exitCode: exitCode,
    chunk: Buffer.from(chunk, "base64"),
    ...(usage
      ? {
          usage: {
            cpuSeconds: Number(usage[1]) / CPU_TICKS_PER_SECOND,
            outputBytes: Number(usage[2]),
          },
        }
      : {}),
  };
}

export function parseJobStatus(
  jobId: string,
  stdout: string,
): SandboxJobStatus {
  const text = stdout.trim();
  if (text.startsWith("done")) {
    const code = Number(text.split(/\s+/)[1]);
    const exitCode = Number.isFinite(code) ? code : null;

    return {
      jobId: jobId,
      state: exitCode === 0 ? "completed" : "failed",
      exitCode: exitCode,
    };
  }

  return { jobId: jobId, state: text === "running" ? "running" : "unknown" };
}

// State first: a job seen as done has written all of its output. base64 keeps the offset exact.
export function readScript(
  jobsDir: string,
  request: SandboxJobReadRequest,
): string {
  const log = shellQuote(`${jobsDir}/${request.jobId}.log`);
  const pid = shellQuote(`${jobsDir}/${request.jobId}.pid`);

  return [
    statusScript(jobsDir, request.jobId),
    `tail -c ${request.offset < 0 ? -request.offset : `+${request.offset + 1}`} ${log} 2>/dev/null | head -c ${request.maxBytes} | base64 | tr -d '\\n'; echo`,
    `echo "$(bash -c ${shellQuote(CPU_TICKS_SCRIPT)} cpu "$(cat ${pid} 2>/dev/null)" 2>/dev/null) $(wc -c < ${log} 2>/dev/null | tr -d ' ')"`,
  ].join("\n");
}

export function statusScript(jobsDir: string, jobId: string): string {
  assertSafeJobId(jobId);
  const f = (ext: string): string => shellQuote(`${jobsDir}/${jobId}.${ext}`);

  // A boot-id mismatch (sandbox recreated) or a dead pid with no exit means the job was killed.
  // A job writes its exit code before it goes, so the code is read last and never while empty.
  return [
    `state=unknown;`,
    `if [ -f ${f("exit")} ]; then state=done; fi;`,
    `if [ -f ${f("running")} ]; then`,
    `  if [ -f ${f("pid")} ] && [ ! -s ${f("pid")} ]; then sleep 1; fi;`,
    `  stored=$(cat ${f("running")} 2>/dev/null);`,
    `  current=$(cat ${shellQuote(BOOT_ID_FILE)} 2>/dev/null);`,
    `  if [ -n "$current" ] && [ -n "$stored" ] && [ "$stored" != "$current" ]; then state="done 137";`,
    `  elif [ -f ${f("pid")} ] && { j=$(cat ${f("pid")}); ! { ${JOB_ALIVE}; }; }; then state="done 137";`,
    `  else state=running; fi;`,
    `fi;`,
    `if [ -s ${f("exit")} ]; then echo "done $(cat ${f("exit")})"; else echo "$state"; fi`,
  ].join("\n");
}

// A job counts until it exits (its callback may still be running), if from this boot and alive.
export function liveJobCountScript(jobsDir: string): string {
  return [
    "n=0",
    `b=$(cat ${shellQuote(BOOT_ID_FILE)} 2>/dev/null)`,
    `for r in ${shellQuote(jobsDir)}/*.running; do`,
    '  [ -e "$r" ] || continue',
    '  [ -f "${r%.running}.exit" ] && continue',
    '  s=$(cat "$r" 2>/dev/null)',
    '  if [ -n "$b" ] && [ -n "$s" ] && [ "$s" != "$b" ]; then continue; fi',
    '  p="${r%.running}.pid"',
    `  if [ ! -f "$p" ] || { j=$(cat "$p"); ${JOB_ALIVE}; }; then n=$((n + 1)); fi`,
    "done",
    'echo "$n"',
  ].join("\n");
}

export function stopScript(jobsDir: string, jobId: string): string {
  assertSafeJobId(jobId);
  const f = (ext: string): string => shellQuote(`${jobsDir}/${jobId}.${ext}`);

  return [
    `if [ -f ${f("pid")} ]; then kill -TERM -"$(cat ${f("pid")})" 2>/dev/null || true; sleep 1; kill -KILL -"$(cat ${f("pid")})" 2>/dev/null || true; fi`,
    `[ -f ${f("exit")} ] || echo 143 > ${f("exit")}`,
    `rm -f ${f("running")}`,
  ].join("; ");
}

function assertSafeJobId(jobId: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(jobId)) {
    throw new Error(`Invalid job id: ${jobId}`);
  }
}
