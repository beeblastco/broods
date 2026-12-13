"use client";

import { ConfirmDialog } from "@/app/components/ConfirmDialog";
import { CopyButton } from "@/app/components/CopyButton";
import {
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
  DataTableSub,
} from "@/app/components/DataTable";
import { RevealSecretDialog } from "@/app/components/RevealSecretDialog";
import { Section } from "@/app/components/Section";
import { Button } from "@/app/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/app/components/ui/dialog";
import { Input } from "@/app/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/app/components/ui/tabs";
import { useNow } from "@/app/hooks/useNow";
import { useSubmit } from "@/app/hooks/useSubmit";
import { resolveCoreEndpoint } from "@/app/lib/coreEndpoint";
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

const CARD_CLASS = "overflow-x-auto rounded-lg border border-border bg-card";

const LINK_CLASS =
  "cursor-pointer text-foreground underline-offset-3 hover:underline";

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
const BASH_LINE_RE = /^(npm|BROODS|curl|\s+-)/;

type RevealedKey = NonNullable<
  FunctionReturnType<typeof api.agent.deployments.revealKeyForStage>
>;

type SnippetLang = "typescript" | "curl";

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
  const stage = useSearchParams().get("stage");

  return (
    <div className="grid gap-8">
      <Section title="Deployment" description="Where this stage answers.">
        <div className={CARD_CLASS}>
          <DataTable>
            <DataTableBody>
              <DataTableRow>
                <DataTableCell muted className="w-48">
                  Gateway URL
                </DataTableCell>
                <DataTableCell className={gatewayUrl ? "font-mono" : undefined}>
                  {endpoint.ok ? endpoint.httpBaseUrl : endpoint.message}
                </DataTableCell>
                <DataTableCell align="right">
                  {gatewayUrl && (
                    <CopyButton value={gatewayUrl} label="gateway URL" />
                  )}
                </DataTableCell>
              </DataTableRow>
              {projectSlug && stageSlug && (
                <DataTableRow>
                  <DataTableCell muted>Stage</DataTableCell>
                  <DataTableCell className="font-mono">
                    {projectSlug} / {stageSlug}
                  </DataTableCell>
                  <DataTableCell />
                </DataTableRow>
              )}
            </DataTableBody>
          </DataTable>
        </div>
      </Section>

      <Section
        title="Keys"
        description="This stage's secrets. Rotate one when it leaks."
      >
        <div className={CARD_CLASS}>
          <DataTable>
            <DataTableHeader>
              <tr>
                <DataTableHead>Name</DataTableHead>
                <DataTableHead>Value</DataTableHead>
                <DataTableHead>Last used</DataTableHead>
                <DataTableHead>Created</DataTableHead>
                <DataTableHead>Created by</DataTableHead>
                <DataTableHead align="right" />
              </tr>
            </DataTableHeader>
            <DataTableBody>
              <RuntimeKeyRow
                key={apiKey}
                apiKey={apiKey}
                meta={meta}
                onRotate={onRotate}
              />
              {projectId && stageId && (
                <SigningSecretRow projectId={projectId} stageId={stageId} />
              )}
            </DataTableBody>
          </DataTable>
        </div>
        <p className="text-sm text-muted-foreground">
          Keep the signing secret on your server: it signs each user&apos;s
          token.{" "}
          <a
            href={`${DOCS_URL}#user-tokens`}
            target="_blank"
            rel="noreferrer"
            className={LINK_CLASS}
          >
            User tokens
          </a>
          {projectId && (
            <>
              {" · "}
              <Link
                href={`${navHref(projectId, "/settings", stage)}${stage ? "&" : "?"}tab=keys`}
                className={LINK_CLASS}
              >
                All keys for this project
              </Link>
            </>
          )}
        </p>
      </Section>

      <Section title="Connect" description="Three lines to a first run.">
        <ConnectSnippet key={apiKey} apiKey={apiKey} gatewayUrl={gatewayUrl} />
      </Section>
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
  const [lang, setLang] = useState<SnippetLang>("typescript");
  const maskedKey = "•".repeat(Math.min(apiKey.length, 44));
  const baseUrl = gatewayUrl ? `  BROODS_BASE_URL="${gatewayUrl}"` : "";
  const curl = gatewayUrl && lang === "curl" ? curlSnippet(gatewayUrl) : null;
  const lines = (key: string): string =>
    [
      `npm install broods`,
      `BROODS_API_KEY="${key}"${baseUrl}`,
      `await new BroodsClient().run(api.agents.myAgent, { input: "Hello" })`,
    ].join("\n");

  return (
    <div className="grid min-w-0 grid-cols-1 gap-2">
      {gatewayUrl && (
        <Tabs
          value={lang}
          onValueChange={(value: SnippetLang) => setLang(value)}
        >
          <TabsList variant="line">
            <TabsTrigger value="typescript">TypeScript</TabsTrigger>
            <TabsTrigger value="curl">cURL</TabsTrigger>
          </TabsList>
        </Tabs>
      )}
      <div className="relative">
        <pre className="scheme-dark overflow-x-auto rounded-md border border-border bg-code-background px-4 py-3 font-mono text-mono leading-relaxed text-code-foreground">
          <code>{highlight(curl ?? lines(showKey ? apiKey : maskedKey))}</code>
        </pre>
        <div className="absolute top-2 right-2 flex items-center gap-1">
          {!curl && (
            <RevealButton
              shown={showKey}
              subject="key in snippet"
              onToggle={() => setShowKey(!showKey)}
            />
          )}
          <CopyButton value={curl ?? lines(apiKey)} label="snippet" />
        </div>
      </div>
      <p className="text-sm text-muted-foreground">
        <a
          href={DOCS_URL}
          target="_blank"
          rel="noreferrer"
          className={LINK_CLASS}
        >
          Docs
        </a>
        {" · "}
        <a
          href={`${DOCS_URL}#websocket`}
          target="_blank"
          rel="noreferrer"
          className={LINK_CLASS}
        >
          WebSocket
        </a>
      </p>
    </div>
  );
}

function KeyRow({ apiKey }: { apiKey: string }): React.JSX.Element {
  const [showKey, setShowKey] = useState(false);
  const maskedKey = "•".repeat(Math.min(apiKey.length, 44));

  return (
    <div className="flex min-w-0 items-center gap-1">
      <Input
        readOnly
        value={showKey ? apiKey : maskedKey}
        className="font-mono"
      />
      <RevealButton
        shown={showKey}
        subject="key"
        onToggle={() => setShowKey(!showKey)}
      />
      <CopyButton value={apiKey} label="runtime key" />
    </div>
  );
}

function RevealButton({
  shown,
  subject,
  onToggle,
}: {
  shown: boolean;
  subject: string;
  onToggle: () => void;
}): React.JSX.Element {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      tone="muted"
      className="cursor-pointer"
      aria-label={`${shown ? "Hide" : "Reveal"} ${subject}`}
      onClick={onToggle}
    >
      {shown ? <EyeOff /> : <Eye />}
    </Button>
  );
}

function RotateAction({
  verb = "Rotate",
  onClick,
}: {
  verb?: string;
  onClick: () => void;
}): React.JSX.Element {
  return (
    <Button
      variant="ghost"
      size="sm"
      tone="muted"
      className="cursor-pointer"
      onClick={onClick}
    >
      {verb}
    </Button>
  );
}

function RuntimeKeyRow({
  apiKey,
  meta,
  onRotate,
}: {
  apiKey: string;
  meta?: RevealedKey;
  onRotate?: () => Promise<void>;
}): React.JSX.Element {
  const now = useNow();
  const [showKey, setShowKey] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const { pending, error, run } = useSubmit();

  async function confirmRotate(): Promise<void> {
    if (!onRotate) return;
    if (await run(onRotate)) setConfirming(false);
  }

  return (
    <DataTableRow>
      <DataTableCell className="font-medium">Runtime key</DataTableCell>
      <DataTableCell muted>
        <span className="flex items-center gap-1">
          <span className="font-mono">
            {showKey ? apiKey : "•".repeat(Math.min(apiKey.length, 24))}
          </span>
          <RevealButton
            shown={showKey}
            subject="key"
            onToggle={() => setShowKey(!showKey)}
          />
          <CopyButton value={apiKey} label="runtime key" />
        </span>
      </DataTableCell>
      <DataTableCell className="tabular-nums">
        {meta?.lastUsedAt ? (
          relativeTime(meta.lastUsedAt, now)
        ) : (
          <span className="text-muted-foreground">never</span>
        )}
      </DataTableCell>
      <DataTableCell muted className="tabular-nums">
        {meta?.createdAt ? formatDate(meta.createdAt) : "—"}
      </DataTableCell>
      <DataTableCell muted>{meta?.createdBy ?? "—"}</DataTableCell>
      <DataTableCell align="right">
        {onRotate && <RotateAction onClick={() => setConfirming(true)} />}
        {confirming && (
          <ConfirmDialog
            title="Rotate the runtime key?"
            description="The current key stops working at once. Anything running with it needs the new one."
            verb="Rotate"
            pending={pending}
            error={error}
            onConfirm={confirmRotate}
            onClose={() => setConfirming(false)}
          />
        )}
      </DataTableCell>
    </DataTableRow>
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
  const [confirming, setConfirming] = useState(false);
  const [minted, setMinted] = useState<string | null>(null);
  const { pending, error, run } = useSubmit();

  async function mint(): Promise<void> {
    const done = await run(async () => {
      const result = await rotate({ projectId: projectId, stageId: stageId });
      setMinted(result.secret);
    });
    if (done) setConfirming(false);
  }

  return (
    <DataTableRow>
      <DataTableCell className="font-medium">
        User token signing secret
        <DataTableSub className="font-mono font-normal">
          BROODS_USER_TOKEN_SECRET
        </DataTableSub>
      </DataTableCell>
      <DataTableCell muted className={current ? "font-mono" : undefined}>
        {current ? current.hint : "Not generated"}
      </DataTableCell>
      <DataTableCell muted>—</DataTableCell>
      <DataTableCell muted className="tabular-nums">
        {current?.createdAt ? formatDate(current.createdAt) : "—"}
      </DataTableCell>
      <DataTableCell muted>—</DataTableCell>
      <DataTableCell align="right">
        {current ? (
          <RotateAction onClick={() => setConfirming(true)} />
        ) : (
          <RotateAction verb="Generate" onClick={() => void mint()} />
        )}
        {!current && error && (
          <DataTableSub role="alert" className="text-destructive">
            {error}
          </DataTableSub>
        )}
        {confirming && (
          <ConfirmDialog
            title="Rotate the signing secret?"
            description="Every user token it signed stops working at once."
            verb="Rotate"
            pending={pending}
            error={error}
            onConfirm={() => void mint()}
            onClose={() => setConfirming(false)}
          />
        )}
        {minted && (
          <RevealSecretDialog
            title="Save the new signing secret"
            label="signing secret"
            secret={minted}
            onClose={() => setMinted(null)}
          />
        )}
      </DataTableCell>
    </DataTableRow>
  );
}

function curlSnippet(gatewayUrl: string): string {
  return [
    `curl -N ${gatewayUrl}/v1/runs \\`,
    `  -H "Authorization: Bearer $BROODS_API_KEY" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '{ "agentId": "your-agent-id", "eventId": "unique-id", "conversationKey": "conversation-identifier", "events": [{ "role": "user", "content": [{ "type": "text", "text": "Hello" }] }] }'`,
  ].join("\n");
}

function highlight(code: string): ReactNode[] {
  const out: ReactNode[] = [];
  let key = 0;
  code.split("\n").forEach((line, index) => {
    if (index > 0) out.push("\n");
    const re = BASH_LINE_RE.test(line) ? BASH_RE : TS_RE;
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
