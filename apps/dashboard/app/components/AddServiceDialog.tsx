"use client";

import { CopyTextButton } from "@/app/components/CopyButton";
import { SecretInput } from "@/app/components/SecretInput";
import { StatusWord } from "@/app/components/StatusDot";
import { Button } from "@/app/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/app/components/ui/dialog";
import { Input } from "@/app/components/ui/input";
import { Label } from "@/app/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/app/components/ui/select";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/app/components/ui/tabs";
import { toErrorMessage } from "@/app/lib/errors";
import { NOT_BLANK } from "@/app/lib/notBlank";
import { SANDBOX_PROVIDER_OPTIONS } from "@/app/lib/sandboxProviderOptions";
import {
  serviceCode,
  servicePrompt,
  type CodeService,
  type McpSource,
  type ServiceKind,
  type SkillSource,
} from "@/app/lib/serviceCode";
import { useRef, useState, type RefObject } from "react";

const NO_AGENT = "none";

// The form a deploy matches on, so the code and the dashboard name the same service.
const CODE_NAME = "[a-z]([a-z0-9\\-]{0,30}[a-z0-9])?";

const COPY: Record<
  ServiceKind,
  { title: string; submit: string; placeholder: string }
> = {
  mcp: { title: "Add MCP server", submit: "Add server", placeholder: "search" },
  sandbox: {
    title: "Add sandbox",
    submit: "Add sandbox",
    placeholder: "sandbox",
  },
  skill: { title: "Add skill", submit: "Add skill", placeholder: "My skill" },
  workspace: {
    title: "Add workspace",
    submit: "Add workspace",
    placeholder: "workspace",
  },
};

const MCP_SOURCES: readonly SourceOption<McpSource>[] = [
  { key: "http", label: "External URL" },
  { key: "hosted", label: "Write code" },
  { key: "upload", label: "Upload a file" },
];

const SKILL_SOURCES: readonly SourceOption<SkillSource>[] = [
  { key: "files", label: "Upload files" },
  { key: "github", label: "GitHub repo" },
  { key: "json", label: "Quick create" },
];

export interface AgentOption {
  id: string;
  label: string;
}

/** What the form collected; the canvas turns it into a node and, for a URL server, a saved row. */
export interface ServiceDraft {
  kind: ServiceKind;
  name: string;
  agentId: string | null;
  mcpSource: McpSource;
  skillSource: SkillSource;
  provider: string;
  url: string;
  token: string;
}

/** `tools` is the count the server answered with, or null when nothing was probed. */
export interface AddedService {
  nodeId: string;
  tools: number | null;
}

interface BodyProps {
  kind: ServiceKind;
  agents: readonly AgentOption[];
  defaultAgentId: string | null;
  isNameTaken: (kind: ServiceKind, name: string) => boolean;
  onAdd: (draft: ServiceDraft) => Promise<AddedService>;
  onClose: () => void;
  onOpenNode: (nodeId: string) => void;
  nameInput: RefObject<HTMLInputElement | null>;
}

interface Quickstart {
  nodeId: string;
  service: CodeService;
  status: string;
  tools: number | null;
  agentName: string | null;
}

type SourceOption<K extends string> = { key: K; label: string };

/** Opened by the canvas for every service but an agent: one form, then how to put it in code. */
export function AddServiceDialog({
  open,
  onOpenChange,
  ...body
}: Omit<BodyProps, "onClose" | "nameInput"> & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): React.JSX.Element {
  const nameInput = useRef<HTMLInputElement>(null);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" initialFocus={nameInput}>
        <AddServiceBody
          {...body}
          nameInput={nameInput}
          onClose={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

function AddServiceBody({
  kind,
  agents,
  defaultAgentId,
  isNameTaken,
  onAdd,
  onClose,
  onOpenNode,
  nameInput,
}: BodyProps): React.JSX.Element {
  const [name, setName] = useState("");
  const [mcpSource, setMcpSource] = useState<McpSource>("http");
  const [skillSource, setSkillSource] = useState<SkillSource>("files");
  const [provider, setProvider] = useState("lambda");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [agentId, setAgentId] = useState(defaultAgentId ?? NO_AGENT);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nameTaken, setNameTaken] = useState(false);
  const [quickstart, setQuickstart] = useState<Quickstart | null>(null);
  const copy = COPY[kind];
  const isUrlServer = kind === "mcp" && mcpSource === "http";
  const agentItems = [
    ...agents.map((agent) => ({ value: agent.id, label: agent.label })),
    { value: NO_AGENT, label: "No agent" },
  ];

  async function handleAdd(): Promise<void> {
    const trimmed = name.trim();
    const agent = agents.find((item) => item.id === agentId);
    if (agentId !== NO_AGENT && !agent) {
      setError("Select an agent that is still on the canvas.");

      return;
    }
    if (isNameTaken(kind, trimmed)) {
      setNameTaken(true);

      return;
    }
    setPending(true);
    setError(null);
    try {
      const added = await onAdd({
        kind: kind,
        name: trimmed,
        agentId: agent?.id ?? null,
        mcpSource: mcpSource,
        skillSource: skillSource,
        provider: provider,
        url: url.trim(),
        token: token.trim(),
      });
      const service = codeService(kind, {
        name: trimmed,
        provider: provider,
        url: isUrlServer ? url.trim() : null,
        hasToken: token.trim() !== "",
      });
      if (!service) {
        onClose();
        onOpenNode(added.nodeId);

        return;
      }
      setQuickstart({
        nodeId: added.nodeId,
        service: service,
        status: addedStatus(added.tools, agent?.label ?? null),
        tools: added.tools,
        agentName: agent?.label ?? null,
      });
    } catch (caught) {
      setError(toErrorMessage(caught));
    } finally {
      setPending(false);
    }
  }

  if (quickstart) {
    return (
      <QuickstartView
        quickstart={quickstart}
        onClose={onClose}
        onOpenNode={onOpenNode}
      />
    );
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{copy.title}</DialogTitle>
        <DialogDescription>
          {isUrlServer
            ? "Broods connects to the server and enables its tools on the selected agent."
            : "It lands on the canvas, linked to the agent you pick."}
        </DialogDescription>
      </DialogHeader>
      <form
        className="grid gap-4"
        onChange={() => setError(null)}
        onSubmit={(event) => {
          event.preventDefault();
          void handleAdd();
        }}
      >
        <div className="grid gap-3 py-2">
          {kind === "mcp" && (
            <SourceTabs
              options={MCP_SOURCES}
              value={mcpSource}
              onChange={(value) => {
                setError(null);
                setMcpSource(value);
              }}
            />
          )}
          {kind === "skill" && (
            <SourceTabs
              options={SKILL_SOURCES}
              value={skillSource}
              onChange={(value) => {
                setError(null);
                setSkillSource(value);
              }}
            />
          )}
          <div className="grid gap-1">
            <Label htmlFor="service-name" variant="muted">
              Name
            </Label>
            <Input
              id="service-name"
              ref={nameInput}
              required={true}
              pattern={kind === "skill" ? NOT_BLANK : CODE_NAME}
              title={
                kind === "skill"
                  ? undefined
                  : "Lowercase letters, digits and hyphens, starting with a letter"
              }
              aria-invalid={nameTaken ? true : undefined}
              aria-describedby={nameTaken ? "service-name-error" : undefined}
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setNameTaken(false);
              }}
              placeholder={copy.placeholder}
            />
            {nameTaken ? (
              <p
                id="service-name-error"
                role="alert"
                className="text-xs text-destructive"
              >
                That name is already on the canvas.
              </p>
            ) : null}
          </div>
          {isUrlServer && (
            <>
              <div className="grid gap-1">
                <Label htmlFor="service-url" variant="muted">
                  URL
                </Label>
                <Input
                  id="service-url"
                  type="url"
                  required={true}
                  spellCheck={false}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? "service-error" : undefined}
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                  placeholder="https://mcp.example.com/mcp"
                />
                {error ? <ErrorLine message={error} /> : null}
              </div>
              <div className="grid gap-1">
                <Label htmlFor="service-token" variant="muted">
                  Token (optional)
                </Label>
                <SecretInput
                  id="service-token"
                  noun="token"
                  value={token}
                  onChange={(event) => setToken(event.target.value)}
                  placeholder="Sent as Authorization: Bearer"
                />
              </div>
            </>
          )}
          {kind === "sandbox" && (
            <div className="grid gap-1">
              <Label htmlFor="service-provider" variant="muted">
                Provider
              </Label>
              <Select
                items={SANDBOX_PROVIDER_OPTIONS}
                value={provider}
                onValueChange={(value) => {
                  if (value !== null) {
                    setError(null);
                    setProvider(value);
                  }
                }}
              >
                <SelectTrigger
                  id="service-provider"
                  className="w-full cursor-pointer"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SANDBOX_PROVIDER_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="grid gap-1">
            <Label htmlFor="service-agent" variant="muted">
              Agent
            </Label>
            <Select
              items={agentItems}
              value={agentId}
              onValueChange={(value) => {
                if (value !== null) {
                  setError(null);
                  setAgentId(value);
                }
              }}
            >
              <SelectTrigger
                id="service-agent"
                className="w-full cursor-pointer"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {agentItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {error && !isUrlServer ? <ErrorLine message={error} /> : null}
        </div>
        <DialogFooter>
          <Button
            size="sm"
            type="button"
            variant="ghost"
            className="cursor-pointer"
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            size="sm"
            type="submit"
            disabled={pending}
            className={pending ? "cursor-not-allowed" : "cursor-pointer"}
          >
            {pending && isUrlServer ? "Connecting…" : copy.submit}
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}

function ErrorLine({ message }: { message: string }): React.JSX.Element {
  return (
    <p id="service-error" role="alert" className="text-xs text-destructive">
      {message}
    </p>
  );
}

function QuickstartView({
  quickstart,
  onClose,
  onOpenNode,
}: {
  quickstart: Quickstart;
  onClose: () => void;
  onOpenNode: (nodeId: string) => void;
}): React.JSX.Element {
  const [tab, setTab] = useState<"code" | "prompt">("code");
  const code = serviceCode(quickstart.service);
  const prompt = servicePrompt(quickstart.service, quickstart.agentName);

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {quickstart.service.name}{" "}
          {quickstart.tools === null ? "added" : "is connected"}
        </DialogTitle>
        <DialogDescription>
          <StatusWord tone={quickstart.agentName ? "ok" : "ended"}>
            {quickstart.status}
          </StatusWord>
        </DialogDescription>
      </DialogHeader>
      <Tabs
        value={tab}
        onValueChange={(next) => setTab(next === "prompt" ? "prompt" : "code")}
      >
        <div className="flex items-center justify-between border-b border-border">
          <TabsList variant="line">
            <TabsTrigger value="code">Code</TabsTrigger>
            <TabsTrigger value="prompt">Prompt for agent</TabsTrigger>
          </TabsList>
          <CopyTextButton
            value={tab === "code" ? code : prompt}
            label={tab === "code" ? "Copy code" : "Copy prompt for agent"}
            title="Copy"
          >
            Copy
          </CopyTextButton>
        </div>
        <TabsContent value="code">
          <pre className="scheme-dark overflow-x-auto rounded-md border border-border bg-code-background p-3 font-mono text-xs leading-relaxed text-code-foreground">
            <code>{code}</code>
          </pre>
        </TabsContent>
        <TabsContent value="prompt">
          <p className="max-h-60 overflow-y-auto rounded-md border border-border p-3 text-xs leading-relaxed whitespace-pre-wrap">
            {prompt}
          </p>
        </TabsContent>
      </Tabs>
      <p className="text-xs text-muted-foreground">
        Not in your code yet. Deploys keep it.
      </p>
      <DialogFooter className="sm:justify-between">
        <Button
          size="sm"
          type="button"
          variant="ghost"
          className="cursor-pointer"
          onClick={() => {
            onClose();
            onOpenNode(quickstart.nodeId);
          }}
        >
          Open settings
        </Button>
        <Button
          size="sm"
          type="button"
          className="cursor-pointer"
          onClick={onClose}
        >
          Done
        </Button>
      </DialogFooter>
    </>
  );
}

function SourceTabs<K extends string>({
  options,
  value,
  onChange,
}: {
  options: readonly SourceOption<K>[];
  value: K;
  onChange: (source: K) => void;
}): React.JSX.Element {
  return (
    <Tabs
      value={value}
      onValueChange={(next) => {
        const picked = options.find((option) => option.key === next);
        if (picked) onChange(picked.key);
      }}
    >
      <TabsList className="w-full">
        {options.map((option) => (
          <TabsTrigger
            key={option.key}
            value={option.key}
            className="cursor-pointer"
          >
            {option.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

function addedStatus(tools: number | null, agentName: string | null): string {
  const link = agentName ? `used by ${agentName}` : "not linked to an agent";
  if (tools === null) return link.charAt(0).toUpperCase() + link.slice(1);

  return `${tools} ${tools === 1 ? "tool" : "tools"} · ${link}`;
}

function codeService(
  kind: ServiceKind,
  draft: {
    name: string;
    provider: string;
    url: string | null;
    hasToken: boolean;
  },
): CodeService | null {
  if (kind === "mcp") {
    return draft.url === null
      ? null
      : {
          kind: kind,
          name: draft.name,
          url: draft.url,
          hasToken: draft.hasToken,
        };
  }
  if (kind === "skill") return null;

  return kind === "sandbox"
    ? { kind: kind, name: draft.name, provider: draft.provider }
    : { kind: kind, name: draft.name };
}
