"use client";

import { DetailsTab } from "@/app/components/side-panel/DetailsTab";
import { useHydrated } from "@/app/hooks/useHydrated";
import type { Doc, Id } from "@broods/convex/_generated/dataModel";
import { useState } from "react";

const AGENT: Doc<"agentConfigs"> = {
  _id: "fixture-agent" as Id<"agentConfigs">,
  _creationTime: 0,
  authId: "fixture",
  projectId: "fixture-project" as Id<"projects">,
  stageId: "fixture-stage" as Id<"stages">,
  name: "support",
  description: "Answers the support inbox.",
  provider: "google",
  modelId: "gemini-3-pro",
  providerOptions: { google: { thinkingConfig: { thinkingBudget: 2048 } } },
  searchToolEnabled: true,
  outputFormat: { type: "object", schema: { type: "object" } },
  extraConfig: {
    browser: { enabled: true },
    channels: { telegram: { botToken: "${TELEGRAM_TOKEN}" } },
  },
  updatedAt: 0,
};

/** The agent Details tab, code-managed and not, for the code-set lock spec. */
export function CodeSetStandIn(): React.JSX.Element {
  const hydrated = useHydrated();

  return (
    <main
      className="grid grid-cols-2 gap-8 p-8"
      data-hydrated={hydrated ? "true" : undefined}
    >
      <DetailsFixture name="details-code" locked />
      <DetailsFixture name="details-dashboard" locked={false} />
    </main>
  );
}

function DetailsFixture({
  name,
  locked,
}: {
  name: string;
  locked: boolean;
}): React.JSX.Element {
  const [editName, setEditName] = useState(AGENT.name);
  const noop = async (): Promise<void> => {};
  const refuse = async (): Promise<void> => {
    throw new Error("Channel config refused.");
  };

  return (
    <section data-fixture={name} className="w-96 rounded-md border">
      <DetailsTab
        agentConfig={AGENT}
        locked={locked}
        projectId={undefined}
        stageId={undefined}
        activeDeployment={null}
        editName={editName}
        setEditName={setEditName}
        onSaveName={noop}
        selectedProvider="google"
        modelKeyMissing={null}
        onSaveModelSettings={noop}
        onUpdateToolConfig={noop}
        onUpdateChannelConfig={locked ? noop : refuse}
        onUpdateModelReasoning={noop}
        onUpdatePublicAccess={noop}
        onUpdateBrowser={noop}
      />
    </section>
  );
}
