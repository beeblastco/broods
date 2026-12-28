import { createAiSdkHarnessSandbox } from "../../src/harness/ai-sdk-harness/sandbox.ts";
import { configScopedKey } from "../../src/harness/sandbox/utils.ts";
import {
  agentSandboxReservationKey,
  isolatedWorkspaceNamespace,
  workspaceNamespace,
} from "../../src/shared/workspaces.ts";

const ACCOUNT_ID = "acct_1";
const SANDBOX_ID = "sb_1";

// Of the harness that shares the agent's own machine, made by the code that reserves it.
export function sharedHarnessKey(provider: "lambda" | "sandbox"): string {
  return createAiSdkHarnessSandbox({
    compute: {
      provider: provider,
      persistent: true,
      controlPlane: {
        accountId: ACCOUNT_ID,
        sandboxConfigId: SANDBOX_ID,
        name: "box",
        specs: { vcpu: 1, memoryMb: 1024 },
      },
      options: { workdirUrl: "https://workdir.test", apiKey: "k" },
    },
    harnessV2: false,
    reservationKey: agentSandboxReservationKey(
      ACCOUNT_ID,
      "agent_1",
      SANDBOX_ID,
    ),
    shared: true,
    type: "pi",
  }).reservationKey;
}

/** The root, a user's folder, an agent's and a conversation's, under an alias the API allows. */
export function workspaceKeys(): string[] {
  const root = workspaceNamespace(ACCOUNT_ID, "ws_1");

  return [
    root,
    isolatedWorkspaceNamespace(root, undefined, { userConversationKey: "u" }),
    isolatedWorkspaceNamespace(root, "agent", { agentId: "agent_1" }),
    isolatedWorkspaceNamespace(root, "conversation", {
      conversationKey: "c",
      partition: { by: "conversation", alias: "team:a@b" },
    }),
  ].map((namespace) => configScopedKey(namespace, SANDBOX_ID));
}
