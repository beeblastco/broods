"use client";

import { CopyButton } from "@/app/components/CopyButton";
import { Button } from "@/app/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/app/components/ui/dialog";
import { Input } from "@/app/components/ui/input";
import { useNow } from "@/app/hooks/useNow";
import { resolveCoreEndpoint } from "@/app/lib/coreEndpoint";
import { toErrorMessage } from "@/app/lib/errors";
import { formatDate } from "@/app/lib/formatTime";
import { navHref } from "@/app/lib/navigation";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Eye, EyeOff } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { type ReactNode, useState } from "react";
import { relativeTime } from "../../sandbox/components/sandboxFormat";

const DESCRIPTION = "Runs and observes this stage. Rotate it when it leaks.";

const DOCS_URL = "https://docs.broods.app/reference/sdk";

// VSCode Dark+ colors for a tiny tokenizer, not a whole highlighter dependency.
const COLOR = {
  comment: "text-code-comment",
  string: "text-code-string",
  keyword: "text-code-keyword",
  func: "text-code-function",
  number: "text-code-number",
  variable: "text-code-variable",
};

const TS_RE =
  /(\/\/[^\n]*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|\b(import|from|const|let|var|new|for|await|of|if|else|return|async|function|true|false|null)\b|([A-Za-z_$][\w$]*)(?=\s*\()|(\b\d+(?:\.\d+)?\b)/g;
const BASH_RE =
  /(#[^\n]*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|\b([A-Z_][A-Z0-9_]*)(?==)/g;

type RevealedKey = NonNullable<
  FunctionReturnType<typeof api.agent.deployments.revealKeyForStage>
>;

type RuntimeKeyMeta = Omit<RevealedKey, "apiKey">;

interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  apiKey: string;
  justCreated?: boolean;
}

interface ViewProps {
  apiKey: string;
  revealed?: RevealedKey | null;
  onRotate?: () => Promise<void>;
  projectId?: Id<"projects">;
  stageId?: Id<"stages">;
  projectSlug?: string;
  stageSlug?: string;
}

export function RuntimeKeyDialog({
  open,
  onOpenChange,
  apiKey,
  justCreated = false,
}: DialogProps): React.JSX.Element {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {justCreated ? "Your runtime key is ready" : "Runtime key"}
          </DialogTitle>
          <DialogDescription>{DESCRIPTION}</DialogDescription>
        </DialogHeader>
        <KeyRow key={apiKey} apiKey={apiKey} />
        <ConnectSnippet key={apiKey} apiKey={apiKey} />
      </DialogContent>
    </Dialog>
  );
}

export function RuntimeKeyView({
  apiKey,
  revealed,
  onRotate,
  projectId,
  stageId,
  projectSlug,
  stageSlug,
}: ViewProps): React.JSX.Element {
  // A just-rotated key shows no metadata until the reveal query catches up.
  const meta = revealed?.apiKey === apiKey ? revealed : undefined;
  const endpoint = resolveCoreEndpoint();
  const gatewayUrl = endpoint.ok ? endpoint.httpBaseUrl : null;
  const searchParams = useSearchParams();

  return (
    <div className="divide-y divide-border">
      <SettingsRow title="Deployment" description="Where this stage answers.">
        <ValueRow label="Gateway URL">
          {gatewayUrl ? (
            <>
              <Input
                readOnly
                value={gatewayUrl}
                className="font-mono text-xs"
              />
              <CopyButton value={gatewayUrl} label="gateway URL" />
            </>
          ) : (
            <p className="text-xs text-muted-foreground">
              {endpoint.ok ? null : endpoint.message}
            </p>
          )}
        </ValueRow>
        {projectSlug && stageSlug && (
          <ValueRow label="Stage">
            <Input
              readOnly
              value={`${projectSlug} / ${stageSlug}`}
              className="font-mono text-xs"
            />
          </ValueRow>
        )}
      </SettingsRow>

      <SettingsRow title="Runtime key" description={DESCRIPTION}>
        <KeyRow key={apiKey} apiKey={apiKey} onRotate={onRotate} />
        <p className="text-xs text-muted-foreground">
          <KeyMetaLine meta={meta} />
          {projectId && (
            <>
              {" · "}
              <Link
                href={`${navHref(projectId, "/settings", searchParams.get("stage"))}${searchParams.get("stage") ? "&" : "?"}tab=keys`}
                className="cursor-pointer text-foreground underline-offset-3 hover:underline"
              >
                all keys for this project
              </Link>
            </>
          )}
        </p>
      </SettingsRow>

      {projectId && stageId && (
        <SettingsRow
          title="User token signing secret"
          description="Your server signs each user's token with it. Shown once."
        >
          <SigningSecretRow projectId={projectId} stageId={stageId} />
        </SettingsRow>
      )}

      <SettingsRow title="Connect" description="Three lines to a first run.">
        <ConnectSnippet key={apiKey} apiKey={apiKey} gatewayUrl={gatewayUrl} />
      </SettingsRow>
    </div>
  );
}

function SettingsRow({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <section className="grid gap-3 py-5 md:grid-cols-[14rem_minmax(0,1fr)] md:gap-8">
      <div>
        <h3 className="text-sm font-semibold">{title}</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
      </div>
      <div className="grid min-w-0 gap-3">{children}</div>
    </section>
  );
}

function ValueRow({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <div className="grid gap-1">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <div className="flex min-w-0 items-center gap-1">{children}</div>
    </div>
  );
}

function KeyRow({
  apiKey,
  onRotate,
}: {
  apiKey: string;
  onRotate?: () => Promise<void>;
}): React.JSX.Element {
  const [showKey, setShowKey] = useState(false);
  const maskedKey = "•".repeat(Math.min(apiKey.length, 44));

  return (
    <div className="flex min-w-0 items-center gap-1">
      <Input
        readOnly
        value={showKey ? apiKey : maskedKey}
        className="font-mono text-xs"
      />
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        tone="muted"
        className="cursor-pointer"
        aria-label={showKey ? "Hide key" : "Reveal key"}
        onClick={() => setShowKey((v) => !v)}
      >
        {showKey ? <EyeOff /> : <Eye />}
      </Button>
      <CopyButton value={apiKey} label="runtime key" />
      {onRotate && <RotateButton onRotate={onRotate} />}
    </div>
  );
}

function ConnectSnippet({
  apiKey,
  gatewayUrl,
}: {
  apiKey: string;
  gatewayUrl?: string | null;
}): React.JSX.Element {
  const [showKey, setShowKey] = useState(false);
  const maskedKey = "•".repeat(Math.min(apiKey.length, 44));
  const baseUrl = gatewayUrl ? `  BROODS_BASE_URL="${gatewayUrl}"` : "";
  const lines = (key: string): string =>
    [
      `npm install broods`,
      `BROODS_API_KEY="${key}"${baseUrl}`,
      `await new BroodsClient().run(api.agents.myAgent, { input: "Hello" })`,
    ].join("\n");

  return (
    <div className="grid min-w-0 grid-cols-1 gap-2">
      <div className="relative">
        <pre className="scheme-dark overflow-x-auto rounded-md border border-border bg-code-background px-4 py-3 font-mono text-xs leading-relaxed text-code-foreground">
          <code>{highlight(lines(showKey ? apiKey : maskedKey))}</code>
        </pre>
        <div className="absolute top-2 right-2 flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            tone="muted"
            className="cursor-pointer"
            aria-label={
              showKey ? "Hide key in snippet" : "Reveal key in snippet"
            }
            onClick={() => setShowKey((v) => !v)}
          >
            {showKey ? <EyeOff /> : <Eye />}
          </Button>
          <CopyButton value={lines(apiKey)} label="snippet" />
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        <a
          href={DOCS_URL}
          target="_blank"
          rel="noreferrer"
          className="cursor-pointer text-foreground underline-offset-3 hover:underline"
        >
          Docs
        </a>
        {" · "}
        <a
          href={`${DOCS_URL}#websocket`}
          target="_blank"
          rel="noreferrer"
          className="cursor-pointer text-foreground underline-offset-3 hover:underline"
        >
          WebSocket
        </a>
        {gatewayUrl && (
          <>
            {" · "}
            <CurlLink gatewayUrl={gatewayUrl} />
          </>
        )}
      </p>
    </div>
  );
}

function CurlLink({ gatewayUrl }: { gatewayUrl: string }): React.JSX.Element {
  const snippet = [
    `curl -N ${gatewayUrl}/v1/runs \\`,
    `  -H "Authorization: Bearer $BROODS_API_KEY" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '{ "agentId": "your-agent-id", "eventId": "unique-id", "conversationKey": "conversation-identifier", "events": [{ "role": "user", "content": [{ "type": "text", "text": "Hello" }] }] }'`,
  ].join("\n");

  return (
    <span className="inline-flex items-center gap-0.5">
      cURL
      <CopyButton value={snippet} label="cURL request" />
    </span>
  );
}

function highlight(code: string): ReactNode[] {
  const out: ReactNode[] = [];
  let key = 0;
  code.split("\n").forEach((line, index) => {
    if (index > 0) out.push("\n");
    const re =
      line.startsWith("npm") || line.startsWith("BROODS") ? BASH_RE : TS_RE;
    re.lastIndex = 0;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      if (m.index > last) out.push(line.slice(last, m.index));
      const cls =
        re === BASH_RE
          ? m[1]
            ? COLOR.comment
            : m[2]
              ? COLOR.string
              : COLOR.variable
          : m[1]
            ? COLOR.comment
            : m[2]
              ? COLOR.string
              : m[3]
                ? COLOR.keyword
                : m[4]
                  ? COLOR.func
                  : COLOR.number;
      out.push(
        <span key={key++} className={cls}>
          {m[0]}
        </span>,
      );
      last = m.index + m[0].length;
    }
    if (last < line.length) out.push(line.slice(last));
  });

  return out;
}

function KeyMetaLine({ meta }: { meta?: RuntimeKeyMeta }): React.JSX.Element {
  const now = useNow();
  const created = meta?.createdAt
    ? `Created ${formatDate(meta.createdAt)}${meta.createdBy ? ` by ${meta.createdBy}` : ""}`
    : meta?.createdBy
      ? `Created by ${meta.createdBy}`
      : null;
  const lastUsed = meta?.lastUsedAt
    ? `last used ${relativeTime(meta.lastUsedAt, now)}`
    : null;

  return (
    <>
      {[created, lastUsed]
        .filter((part): part is string => part !== null)
        .join(", ")}
    </>
  );
}

function RotateButton({
  onRotate,
}: {
  onRotate: () => Promise<void>;
}): React.JSX.Element {
  const [confirming, setConfirming] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(): Promise<void> {
    setRotating(true);
    setError(null);
    try {
      await onRotate();
    } catch (e) {
      setError(toErrorMessage(e));
    } finally {
      setConfirming(false);
      setRotating(false);
    }
  }

  if (confirming) {
    return (
      <span className="flex shrink-0 items-center gap-1">
        <Button
          variant="destructive"
          size="sm"
          className="cursor-pointer"
          disabled={rotating}
          onClick={run}
        >
          {rotating ? "Rotating" : "Rotate now"}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="cursor-pointer"
          disabled={rotating}
          onClick={() => setConfirming(false)}
        >
          Cancel
        </Button>
      </span>
    );
  }

  return (
    <span className="flex shrink-0 items-center gap-1">
      <Button
        variant="outline"
        size="sm"
        tone="muted"
        className="cursor-pointer"
        onClick={() => setConfirming(true)}
      >
        Rotate
      </Button>
      {error ? (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      ) : null}
    </span>
  );
}

function SigningSecretRow({
  projectId,
  stageId,
}: {
  projectId: Id<"projects">;
  stageId: Id<"stages">;
}): React.JSX.Element {
  const current = useQuery(api.agent.deployments.userTokenSecretForStage, {
    projectId: projectId,
    stageId: stageId,
  });
  const rotate = useMutation(api.agent.deployments.rotateUserTokenSecret);
  const [minted, setMinted] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function mint(): Promise<void> {
    const result = await rotate({ projectId: projectId, stageId: stageId });
    setMinted(result.secret);
  }

  return (
    <>
      {minted ? (
        <ValueRow label="Copy it now. It is not shown again.">
          <Input readOnly value={minted} className="font-mono text-xs" />
          <CopyButton value={minted} label="signing secret" />
        </ValueRow>
      ) : (
        <ValueRow label="BROODS_USER_TOKEN_SECRET">
          <Input
            readOnly
            value={current ? current.hint : "Not generated"}
            className="font-mono text-xs"
          />
          {current ? (
            <RotateButton onRotate={mint} />
          ) : (
            <Button
              variant="outline"
              size="sm"
              tone="muted"
              className="cursor-pointer"
              onClick={() => {
                setError(null);
                mint().catch((e: unknown) => setError(toErrorMessage(e)));
              }}
            >
              Generate
            </Button>
          )}
        </ValueRow>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        Keep it on your server. Rotating it voids every token it signed.{" "}
        <a
          href={`${DOCS_URL}#user-tokens`}
          target="_blank"
          rel="noreferrer"
          className="cursor-pointer text-foreground underline-offset-3 hover:underline"
        >
          User tokens
        </a>
      </p>
    </>
  );
}
