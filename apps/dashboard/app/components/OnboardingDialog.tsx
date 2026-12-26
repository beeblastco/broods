"use client";

import { CopyButton } from "@/app/components/CopyButton";
import { ExternalLink } from "@/app/components/ExternalLink";
import { Button } from "@/app/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/app/components/ui/dialog";
import { Input } from "@/app/components/ui/input";
import { cn } from "@/app/lib/utils";
import { Eye, EyeOff } from "lucide-react";
import { type ReactNode, useState } from "react";

// The starter agent reads env("OPENAI_API_KEY"); `broods dev` pushes it from .env.local.
const SETUP_COMMANDS = [
  "npm install -g broods && mkdir broods-demo && cd broods-demo",
  `echo 'OPENAI_API_KEY="sk-..."' >> .env.local`,
];

interface Props {
  secret: string;
  // The CLI signs in to the managed service unless it is told where this dashboard is.
  selfHosted: boolean;
  onDone: () => void;
}

/** Not dismissable: step two holds the one-time secret, so the only way out is forward. */
export function OnboardingDialog({
  secret,
  selfHosted,
  onDone,
}: Props): React.JSX.Element {
  const [step, setStep] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const masked = "•".repeat(Math.min(secret.length, 44));

  const titles = [
    "Welcome to Broods",
    "Save your account key",
    "Start your first project",
  ];
  const descriptions = [
    "Your account is ready.",
    "It's shown only once and can't be recovered. Store it somewhere safe now.",
    "One command scaffolds a project and syncs it to your account.",
  ];

  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={(_open, eventDetails) => eventDetails.cancel()}
    >
      <DialogContent showCloseButton={false} className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{titles[step]}</DialogTitle>
          <DialogDescription>{descriptions[step]}</DialogDescription>
        </DialogHeader>

        <div key={step} className="min-h-36 min-w-0 motion-panel">
          {step === 0 && (
            <div className="grid gap-3 text-sm leading-relaxed text-muted-foreground">
              <p>
                Broods runs agents as configuration: declare agents, workspaces,
                and crons in a <Mono>broods/</Mono> folder, and the platform
                deploys and operates them for you.
              </p>
              <p>
                This dashboard is where you watch and steer everything:
                architecture, runs, sandboxes, and schedules. Two quick things
                first.
              </p>
            </div>
          )}

          {step === 1 && (
            <div className="grid gap-3">
              <div className="flex items-center gap-2">
                <Input
                  readOnly
                  value={revealed ? secret : masked}
                  className="h-9 font-mono"
                />
                <Button
                  variant="outline"
                  size="sm"
                  className="h-9 shrink-0 cursor-pointer"
                  onClick={() => setRevealed((value) => !value)}
                  title={revealed ? "Hide key" : "Reveal key"}
                >
                  {revealed ? (
                    <EyeOff className="size-3.5" />
                  ) : (
                    <Eye className="size-3.5" />
                  )}
                </Button>
                <CopyButton value={secret} label="key" />
              </div>
              <p className="text-sm leading-relaxed text-muted-foreground">
                This key authenticates the API, so you can create agents, crons,
                and workspaces from your own code.
              </p>
              <div className="flex items-center gap-4">
                <ExternalLink href="https://docs.broods.app/reference/sdk">
                  Use it from the SDK
                </ExternalLink>
                <ExternalLink href="https://docs.broods.app/api-reference">
                  API reference
                </ExternalLink>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="grid gap-3">
              <CommandBlock
                commands={[
                  ...SETUP_COMMANDS,
                  ...(selfHosted
                    ? [`broods login --dashboard-url ${window.location.origin}`]
                    : []),
                  "broods dev",
                ]}
              />
              <p className="text-sm leading-relaxed text-muted-foreground">
                Put your OpenAI key in place of <Mono>sk-...</Mono>. On Bun,
                swap the first step for <Mono>bun add -g broods</Mono>. The CLI
                walks you through login and scaffolding, then keeps your config
                in sync while it runs. Once it&apos;s up,{" "}
                <Mono>broods-demo</Mono> appears on your projects page.
              </p>
              <ExternalLink href="https://docs.broods.app/quickstart">
                Full quickstart
              </ExternalLink>
            </div>
          )}
        </div>

        <div className="flex items-center justify-between pt-1">
          <HexSteps step={step} count={3} />
          <div className="flex items-center gap-2">
            {step > 0 && (
              <Button
                variant="ghost"
                size="sm"
                className="cursor-pointer"
                onClick={() => setStep(step - 1)}
              >
                Back
              </Button>
            )}
            {step < 2 ? (
              <Button
                size="sm"
                className="cursor-pointer"
                onClick={() => setStep(step + 1)}
              >
                Continue
              </Button>
            ) : (
              <Button size="sm" className="cursor-pointer" onClick={onDone}>
                Done
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function CommandBlock({ commands }: { commands: string[] }): React.JSX.Element {
  return (
    // min-w-0: a grid item otherwise grows to the command's width and overflows the card.
    <div className="flex min-w-0 items-start gap-1">
      <pre className="min-w-0 flex-1 overflow-x-auto rounded-md border bg-muted/50 px-3 py-2.5 font-mono text-mono leading-relaxed text-foreground">
        {commands.map((command) => (
          <div key={command}>
            <span className="select-none text-muted-foreground">$ </span>
            {command}
          </div>
        ))}
      </pre>
      <CopyButton value={commands.join("\n")} label="commands" />
    </div>
  );
}

function HexSteps({
  step,
  count,
}: {
  step: number;
  count: number;
}): React.JSX.Element {
  return (
    <div
      className="flex items-center gap-1"
      aria-label={`Step ${step + 1} of ${count}`}
    >
      {Array.from({ length: count }, (_, index) => (
        <span
          key={index}
          className={cn(
            "clip-hex size-2.5 transition-colors duration-300",
            index === step
              ? "bg-foreground"
              : index < step
                ? "bg-foreground/35"
                : "bg-muted",
          )}
        />
      ))}
    </div>
  );
}

function Mono({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">
      {children}
    </code>
  );
}
