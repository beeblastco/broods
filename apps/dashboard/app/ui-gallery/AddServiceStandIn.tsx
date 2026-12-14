"use client";

import {
  AddServiceDialog,
  type AddedService,
  type ServiceDraft,
} from "@/app/components/AddServiceDialog";
import { Button } from "@/app/components/ui/button";
import { useHydrated } from "@/app/hooks/useHydrated";
import type { ServiceKind } from "@/app/lib/serviceCode";
import { useState } from "react";

const KINDS: readonly ServiceKind[] = ["mcp", "sandbox", "workspace", "skill"];

const AGENTS = [
  { id: "1", label: "support" },
  { id: "2", label: "research" },
];

/** The add dialog with a fake save: a URL on `down.example.com` refuses, like a dead server. */
export function AddServiceStandIn(): React.JSX.Element {
  const hydrated = useHydrated();
  const [kind, setKind] = useState<ServiceKind>("mcp");
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState<string | null>(null);

  async function add(draft: ServiceDraft): Promise<AddedService> {
    await Promise.resolve();
    if (URL.parse(draft.url)?.hostname === "down.example.com") {
      throw new Error("The server did not answer at that URL.");
    }

    return { nodeId: "7", tools: draft.kind === "mcp" ? 12 : null };
  }

  return (
    <main data-hydrated={hydrated} className="flex items-center gap-2 p-6">
      {KINDS.map((item) => (
        <Button
          key={item}
          size="sm"
          variant="outline"
          className="cursor-pointer"
          onClick={() => {
            setKind(item);
            setOpen(true);
          }}
        >
          Add {item}
        </Button>
      ))}
      <output data-opened-node>{opened}</output>
      <AddServiceDialog
        key={kind}
        kind={kind}
        open={open}
        onOpenChange={setOpen}
        agents={AGENTS}
        defaultAgentId="1"
        isNameTaken={(_kind, name) => name === "taken"}
        onAdd={add}
        onOpenNode={setOpened}
      />
    </main>
  );
}
