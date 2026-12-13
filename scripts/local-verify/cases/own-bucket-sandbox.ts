import type { AsyncStatus } from "../../../packages/broods/src/types.ts";
import { WORKSPACE_SANDBOX_HINT } from "../../../packages/convex/model/sandboxProviders.ts";
import {
  OK_AGENT,
  assertStep,
  runToTerminal,
  type VerifyContext,
} from "../harness.ts";

export async function ownBucketSandbox(context: VerifyContext): Promise<void> {
  const key = `own-bucket-${context.runId}`;
  const sandbox = await context.account.createSandbox({
    name: key,
    config: {
      provider: "custom",
      network: { mode: "allow-all" },
      options: { endpoint: "https://exec.example.com" },
    },
  });
  const workspace = await context.account.createWorkspace({
    name: key,
    config: {
      storage: {
        provider: "s3",
        bucket: `${key}-bucket`,
        prefix: "agents/",
        auth: {
          type: "assumeRole",
          roleArn: "arn:aws:iam::123456789012:role/broods-mount",
        },
      },
    },
  });
  const { agentId } = await context.account.createAgent({
    name: key,
    config: {
      ...context.model,
      agent: OK_AGENT,
      sandboxes: [sandbox.sandboxId],
      workspaces: [{ name: "byo", workspaceId: workspace.workspaceId }],
    },
  });
  const status = await context.measure(
    "own bucket on a custom-server run",
    (): Promise<AsyncStatus> =>
      runToTerminal(context, {
        agentId: agentId,
        conversationKey: key,
        eventId: key,
        text: "Say OK.",
      }),
  );
  // A custom server runs no `byeol mount`, so it holds no workspace.
  assertStep(
    "an own-bucket workspace on a custom sandbox is refused with the hint",
    status.status === "failed" &&
      (status.error ?? "").includes('Workspace "byo" cannot run on a custom') &&
      (status.error ?? "").includes(WORKSPACE_SANDBOX_HINT),
    JSON.stringify(status),
  );
}
