import type { AsyncStatus } from "../../../packages/broods/src/types.ts";
import { fakeModelAsks } from "../fake-model.ts";
import {
  LOCAL_MICROVM,
  startFakeMicrovms,
  type FakeMicrovm,
} from "../fake-microvm.ts";
import {
  assertStep,
  pollUntil,
  runToTerminal,
  type VerifyContext,
} from "../harness.ts";
import { ensureBucket, s3Request } from "../s3.ts";

// A `lambda` sandbox on the default network, `deny-all`, works in a workspace on the customer's
// own bucket and reaches nothing else: not that bucket, not its keys, not the internet.
export async function closedLambdaWorkspace(
  context: VerifyContext,
): Promise<void> {
  const host = startFakeMicrovms(context.workdirPort, context.fileSystem);
  try {
    await withOwnBucket(context, host);
    await withoutWorkspace(context, host);
  } finally {
    host.stop();
  }
}

async function withOwnBucket(
  context: VerifyContext,
  host: FakeMicrovm,
): Promise<void> {
  const { account, s3 } = context;
  const name = `closed-${context.runId}`;
  const bucket = name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .slice(0, 63);
  await ensureBucket(s3, bucket);
  await s3Request(s3, "PUT", `/${bucket}/agents/theirs.txt`, {
    body: "from the customer",
  });
  await account.setEnvVar("CLOSED_KEY_ID", s3.accessKeyId);
  await account.setEnvVar("CLOSED_SECRET", s3.secretAccessKey);
  const sandbox = await account.createSandbox({
    name: name,
    config: { provider: "lambda", permissionMode: "bypass", persistent: true },
  });
  const { workspaceId } = await account.createWorkspace({
    name: name,
    config: {
      storage: {
        provider: "s3",
        bucket: bucket,
        prefix: "agents/",
        endpoint: s3.endpoint,
        auth: {
          type: "keys",
          accessKeyId: "${CLOSED_KEY_ID}",
          secretAccessKey: "${CLOSED_SECRET}",
        },
      },
    },
  });
  try {
    const { agentId } = await account.createAgent({
      name: name,
      config: {
        ...context.fakeModel,
        sandboxes: [sandbox.sandboxId],
        workspaces: [{ name: "byo", workspaceId: workspaceId }],
      },
    });
    const run = await context.measure(
      "a closed MicroVM starts and mounts an own bucket",
      () => bash(context, agentId, "tr a-z A-Z < theirs.txt > ours.txt"),
    );
    const [id = "", vm] = [...host.vms][0] ?? [];
    assertStep(
      "a deny-all lambda run on an own-bucket workspace gets the workspace connector",
      run.status === "completed" &&
        vm?.connectors.join() === LOCAL_MICROVM.workspaceConnector,
      JSON.stringify({ run: run, vms: [...host.vms] }),
    );
    const object = await pollUntil(
      { initialIntervalMs: 500, maxIntervalMs: 2_000, timeoutMs: 60_000 },
      async (): Promise<string | null> => {
        const got = await s3Request(s3, "GET", `/${bucket}/agents/ours.txt`);

        return got.ok ? await got.text() : null;
      },
    );
    assertStep(
      "it read the customer's file, and what it wrote is an object in their bucket",
      object === "FROM THE CUSTOMER",
      String(object),
    );
    const reached = host.inside(
      id,
      `for to in 1.1.1.1/443 ${new URL(s3.endpoint).host.replace(":", "/")} ::1/443; do
        timeout 3 bash -c "exec 3<>/dev/tcp/$to" 2>/dev/null && echo "reached $to"
      done
      timeout 3 bash -c 'exec 3<>/dev/tcp/::1/${LOCAL_MICROVM.mountPort}' && echo mount-port`,
    );
    const keys = host.inside(
      id,
      `grep -rlaF -e '${s3.secretAccessKey}' -e '${context.fileSystem.adminSecret}' -e '${context.fileSystem.tokenSecret}' /proc/[0-9]*/environ /root /tmp /mnt /var 2>/dev/null; true`,
    );
    assertStep(
      "from inside, as root, only the file server's mount port answers and no bucket key or server secret is there",
      reached.output.trim() === "mount-port" && keys.output.trim() === "",
      JSON.stringify({ reached: reached, keys: keys }),
    );
  } finally {
    await account.deleteSandbox(sandbox.sandboxId);
    await account.deleteWorkspace(workspaceId, { purge: true });
    await account.deleteEnvVar("CLOSED_KEY_ID").catch((): boolean => false);
    await account.deleteEnvVar("CLOSED_SECRET").catch((): boolean => false);
  }
}

async function withoutWorkspace(
  context: VerifyContext,
  host: FakeMicrovm,
): Promise<void> {
  const name = `closed-bare-${context.runId}`;
  const sandbox = await context.account.createSandbox({
    name: name,
    config: { provider: "lambda", permissionMode: "bypass", persistent: true },
  });
  const { agentId } = await context.account.createAgent({
    name: name,
    config: { ...context.fakeModel, sandboxes: [sandbox.sandboxId] },
  });
  const run = await bash(context, agentId, "true");
  const [id = "", vm] = [...host.vms].at(-1) ?? [];
  const reached = host.inside(
    id,
    `timeout 3 bash -c 'exec 3<>/dev/tcp/::1/${LOCAL_MICROVM.mountPort}' 2>/dev/null && echo mount-port; true`,
  );
  assertStep(
    "a deny-all lambda sandbox without a workspace keeps the connector that reaches no file server",
    run.status === "completed" &&
      vm?.connectors.join() === LOCAL_MICROVM.closedConnector &&
      reached.output.trim() === "",
    JSON.stringify({ run: run, vms: [...host.vms], reached: reached }),
  );
  await context.account.deleteSandbox(sandbox.sandboxId);
}

async function bash(
  context: VerifyContext,
  agentId: string,
  command: string,
): Promise<AsyncStatus> {
  const key = `closed-${crypto.randomUUID()}`;

  return await runToTerminal(context, {
    agentId: agentId,
    conversationKey: key,
    eventId: key,
    text: fakeModelAsks("bash", { command: command }),
  });
}
