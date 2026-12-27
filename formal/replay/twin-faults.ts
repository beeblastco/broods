export interface TwinFault {
  name: string;
  twin: string;
  file: string;
  find: string;
  replace: string;
  cwd: string;
  tests: readonly string[];
}

const CONTINUATION = "apps/core/src/harness/continuation.ts";
const PASSES = `${CONTINUATION}#runParentPasses`;
const PASS_TESTS = ["tests/continuation.test.ts", "tests/ingress.test.ts"];

function passFault(name: string, find: string, replace: string): TwinFault {
  return {
    name: name,
    twin: PASSES,
    file: CONTINUATION,
    find: find,
    replace: replace,
    cwd: "apps/core",
    tests: PASS_TESTS,
  };
}

const STATUS_CALL = "await queueMirrorStatus(context, status);";
const AUDIT_CALL = 'await context.audit("ok", { status: status });';

// The twin waits for the status write, then the audit, so each entry changes only who waits.
function waitFault(name: string, replace: string): TwinFault {
  return {
    name: name,
    twin: "apps/core/src/accounts/handler.ts#suspendOrResumeSandbox",
    file: "apps/core/src/accounts/handler.ts",
    find: `${STATUS_CALL}\n  ${AUDIT_CALL}`,
    replace: replace,
    cwd: "apps/core",
    tests: ["tests/sandbox-audit-actor.test.ts"],
  };
}

// One plausible bug per entry, in a function a traced twin claims to represent.
export const FAULTS: readonly TwinFault[] = [
  passFault(
    "a failed pass counts as success",
    "if (stream.didFail()) {",
    "if (!stream.didFail()) {",
  ),
  passFault(
    "questions are ignored",
    "if (questions.length > 0) {",
    "if (questions.length < 0) {",
  ),
  passFault(
    "a yielded pass does not resume",
    "if (stream.yielded()) {",
    "if (false as boolean) {",
  ),
  passFault(
    "hooks are not attached",
    "options.subagentCoordinator.attachHooks(hooks);",
    "",
  ),
  passFault(
    "a stream is not consumed",
    "await options.consumeStream(stream);",
    "",
  ),
  waitFault(
    "two awaited calls overlap",
    `const wrote = queueMirrorStatus(context, status);\n  ${AUDIT_CALL}\n  await wrote;`,
  ),
  waitFault(
    "a call the twin waits for is discarded",
    `void queueMirrorStatus(context, status).catch(() => {});\n  ${AUDIT_CALL}`,
  ),
  waitFault(
    "a discarded call the twin leaves out",
    `${STATUS_CALL}\n  ${AUDIT_CALL}\n  void queueMirrorStatus(context, status).catch(() => {});`,
  ),
  {
    name: "a refreshed credential is never stored",
    twin: "apps/core/src/harness/sandbox/machine-executor.ts#refreshCredential",
    file: "apps/core/src/harness/sandbox/machine-executor.ts",
    find: "socket.data.authorization = authorization;",
    replace: "void authorization;",
    cwd: "apps/core",
    tests: ["tests/machine-expiry.test.ts"],
  },
  {
    name: "a released worker forgets its tenant",
    twin: "apps/core/src/harness/isolate/executor.ts#releaseWorker",
    file: "apps/core/src/harness/isolate/executor.ts",
    find: "if (worker.alive) worker.tenants.add(tenantId);",
    replace: "void tenantId;",
    cwd: "apps/core",
    tests: ["tests/isolate-executor.test.ts"],
  },
  {
    name: "a read-only disk token can write",
    twin: "apps/core/src/file-system-files.ts#handleFileSystemFilesRequest",
    file: "apps/core/src/file-system-files.ts",
    find: "(!reads && !claims.write)",
    replace: "(!reads && false)",
    cwd: "apps/core",
    tests: ["tests/file-system-files.test.ts"],
  },
];
