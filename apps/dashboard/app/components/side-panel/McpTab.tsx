"use client";

import { CodeSetRow } from "@/app/components/side-panel/ConfigControls";
import { Button } from "@/app/components/ui/button";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { Input } from "@/app/components/ui/input";
import { Textarea } from "@/app/components/ui/textarea";
import { SectionHeader } from "@/app/components/side-panel/SectionHeader";
import { toErrorMessage } from "@/app/lib/errors";
import { formatSource } from "@/app/lib/formatSource";
import { api } from "@broods/convex/_generated/api";
import type { Doc, Id } from "@broods/convex/_generated/dataModel";
import { useAction } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Check } from "lucide-react";
import dynamic from "next/dynamic";
import { useRef, useState } from "react";

// CodeMirror measures the DOM as it mounts, so it cannot be prerendered.
const CodeEditor = dynamic(
  () =>
    import("@/app/components/side-panel/CodeEditor").then((m) => m.CodeEditor),
  {
    ssr: false,
    loading: () => (
      <div className="h-[360px] rounded-md border border-input bg-muted/50" />
    ),
  },
);

const DEFAULT_SOURCE = [
  'import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";',
  'import { z } from "zod";',
  "",
  "// The factory runs once per request (stateless hosting). Register as many",
  "// tools as you want; agents see each as <node-name>__<tool-name>. Broods",
  "// speaks MCP 2026-07-28 only, so the 2025-era handshake is refused.",
  "export default createMcpHandler(() => {",
  '  const server = new McpServer({ name: "my-server", version: "1.0.0" });',
  "",
  "  server.registerTool(",
  '    "hello",',
  "    {",
  '      description: "Say hello",',
  "      inputSchema: { name: z.string() },",
  "    },",
  "    async ({ name }) => ({",
  '      content: [{ type: "text", text: `Hello, ${name}!` }],',
  "    }),",
  "  );",
  "",
  "  return server;",
  '}, { legacy: "reject" });',
  "",
].join("\n");

type SaveState =
  | { kind: "idle" }
  | { kind: "formatting" }
  | { kind: "saving" }
  | { kind: "failed"; message: string }
  | { kind: "saved"; toolCount: number; verified: boolean };

/**
 * Keyed by node id, so the add picker's `mcpSource` in `nodeConfig` seeds a fresh form.
 * `locked`: a code-managed server, whose deploy rewrites its URL and headers.
 */
export function McpTab({
  locked,
  projectId,
  stageId,
  nodeId,
  nodeLabel,
  nodeConfig,
  server,
}: {
  locked: boolean;
  projectId: Id<"projects"> | undefined;
  stageId: Id<"stages"> | null;
  nodeId: string;
  nodeLabel: string;
  nodeConfig: Record<string, unknown> | undefined;
  server: Doc<"mcp"> | null | undefined;
}): React.JSX.Element {
  const { canWrite } = useOrgRole();
  const canQuery = !!projectId && !!stageId;
  const saveForNode = useAction(api.mcp.saveForNode);

  const form = useServerForm(server, nodeConfig);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const {
    activeTransport,
    awaitingFile,
    headersJson,
    loadFile,
    setHeadersJson,
    setSourceCode,
    setTransport,
    setUrl,
    sourceCode,
    url,
  } = form;
  const [saveState, setSaveState] = useState<SaveState>({ kind: "idle" });
  const isFormatting = saveState.kind === "formatting";
  const isSaving = saveState.kind === "saving";

  async function handleFormat(): Promise<void> {
    setSaveState({ kind: "formatting" });
    try {
      const formatted = await formatSource(sourceCode);
      // The first press lazy-loads prettier: typing during it wins.
      setSourceCode((current) =>
        current === sourceCode ? formatted : current,
      );
      setSaveState({ kind: "idle" });
    } catch (error) {
      setSaveState({ kind: "failed", message: toErrorMessage(error) });
    }
  }

  async function handleFile(file: File | undefined): Promise<void> {
    if (!file) return;
    try {
      loadFile(await file.text());
      setSaveState({ kind: "idle" });
    } catch (error) {
      setSaveState({ kind: "failed", message: toErrorMessage(error) });
    }
  }

  async function handleSave(): Promise<void> {
    if (!projectId || !stageId) {
      setSaveState({
        kind: "failed",
        message: "Select a stage before saving this server.",
      });

      return;
    }

    setSaveState({ kind: "saving" });
    try {
      const headers = parseHeaders(headersJson);
      const shared = {
        projectId: projectId,
        stageId: stageId,
        nodeId: nodeId,
        nodeLabel: nodeLabel,
        ...(headers !== undefined ? { headers: headers } : {}),
      };
      let result: FunctionReturnType<typeof api.mcp.saveForNode>;
      if (activeTransport === "hosted") {
        result = await saveForNode({
          ...shared,
          bundle: await bundleSource(sourceCode),
          sourceCode: sourceCode,
        });
      } else {
        result = await saveForNode({ ...shared, url: url.trim() });
      }
      setSaveState({
        kind: "saved",
        toolCount: result.tools.length,
        verified: result.verified,
      });
    } catch (error) {
      setSaveState({ kind: "failed", message: toErrorMessage(error) });
    }
  }

  if (!canQuery) {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <p className="text-center text-xs text-muted-foreground">
          Select a stage before editing this server.
        </p>
      </div>
    );
  }
  if (server === undefined) {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <p className="text-center text-xs text-muted-foreground">
          Loading server configuration…
        </p>
      </div>
    );
  }
  if (server && server.transport === "machine") {
    return <MachineManagedNotice server={server} />;
  }
  if (
    server &&
    server.transport === "hosted" &&
    server.sourceCode === undefined
  ) {
    // A CLI-uploaded row carries no source; saving this template would overwrite its bundle.
    return <BundleManagedNotice server={server} />;
  }
  if (locked) {
    return <CodeSetServer url={url} headersJson={headersJson} />;
  }

  const fileInput = (
    <input
      ref={fileInputRef}
      type="file"
      accept=".ts,.js"
      className="hidden"
      onChange={(e): void => {
        void handleFile(e.target.files?.[0]);
        e.currentTarget.value = "";
      }}
    />
  );
  const transportField = (
    <div className="flex flex-col gap-1.5">
      <SectionHeader>Transport</SectionHeader>
      <TransportToggle active={activeTransport} onChange={setTransport} />
    </div>
  );

  if (awaitingFile) {
    return (
      <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-4">
        {fileInput}
        {transportField}
        <div className="flex flex-col items-start gap-2">
          <p className="text-xs text-muted-foreground">
            One .ts or .js file whose default export is a createMcpHandler
            server. It may import @modelcontextprotocol/server, zod and Node
            built-ins.
          </p>
          <Button
            size="sm"
            variant="outline"
            className="h-8 text-xs"
            onClick={() => fileInputRef.current?.click()}
          >
            Choose file
          </Button>
        </div>
        <SaveError state={saveState} />
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-4">
      {fileInput}
      {transportField}

      {activeTransport === "hosted" ? (
        <>
          <SectionHeader>
            Server code (Node · @modelcontextprotocol/server + zod)
          </SectionHeader>
          <p className="text-xs text-muted-foreground">
            Save bundles the code, runs it in the sandbox, and lists its tools;
            a server that fails to build or answer never uploads.
          </p>
          <CodeEditor
            value={sourceCode}
            onChange={setSourceCode}
            readOnly={isSaving}
          />
        </>
      ) : (
        <>
          <div className="flex flex-col gap-1.5">
            <SectionHeader>Server URL</SectionHeader>
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://mcp.example.com/mcp"
              aria-label="Server URL"
              disabled={isSaving}
              className="h-8 font-mono text-xs"
            />
          </div>
          <p className="text-xs text-muted-foreground">
            The server must speak MCP spec 2026-07-28; older protocol revisions
            are refused at save with a negotiation error.
          </p>
        </>
      )}

      <div className="flex flex-col gap-1.5">
        <SectionHeader>Headers (JSON, optional)</SectionHeader>
        <Textarea
          value={headersJson}
          onChange={(e) => setHeadersJson(e.target.value)}
          aria-label="Headers"
          disabled={isSaving}
          spellCheck={false}
          placeholder={'{\n  "Authorization": "Bearer ${MY_TOKEN}"\n}'}
          variant="code"
          className="resize-y"
        />
        <p className="text-2xs text-muted-foreground">
          Credential headers must reference an account env var like{" "}
          <code>{"${NAME}"}</code>; it resolves at agent sync, never stored
          here.
        </p>
      </div>

      <SaveError state={saveState} />

      <div className="flex items-center gap-2" data-save-state={saveState.kind}>
        {activeTransport === "hosted" && (
          <>
            <Button
              size="sm"
              variant="outline"
              className="h-8 text-xs"
              disabled={isFormatting || isSaving}
              onClick={handleFormat}
            >
              {isFormatting ? "Formatting…" : "Format"}
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-8 text-xs"
              disabled={isFormatting || isSaving}
              onClick={() => fileInputRef.current?.click()}
            >
              Upload file
            </Button>
          </>
        )}
        {canWrite && (
          <Button
            size="sm"
            className="h-8 cursor-pointer text-xs"
            disabled={isSaving || isFormatting}
            onClick={handleSave}
          >
            {isSaving ? "Verifying…" : "Save Server"}
          </Button>
        )}
        <SavedBadge state={saveState} />
      </div>
    </div>
  );
}

function CodeSetServer({
  url,
  headersJson,
}: {
  url: string;
  headersJson: string;
}): React.JSX.Element {
  return (
    <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-4">
      <CodeSetRow locked className="flex flex-col gap-1.5">
        <SectionHeader locked>Server URL</SectionHeader>
        <Input
          value={url}
          readOnly
          disabled
          aria-label="Server URL"
          className="h-8 font-mono text-xs"
        />
      </CodeSetRow>
      <CodeSetRow locked className="flex flex-col gap-1.5">
        <SectionHeader locked>Headers (JSON, optional)</SectionHeader>
        <Textarea
          value={headersJson}
          readOnly
          aria-label="Headers"
          placeholder="None"
          variant="code"
          className="resize-y"
        />
      </CodeSetRow>
    </div>
  );
}

function BundleManagedNotice({
  server,
}: {
  server: Doc<"mcp">;
}): React.JSX.Element {
  return (
    <div className="flex flex-1 flex-col gap-3 p-4">
      <SectionHeader>Bundle</SectionHeader>
      <p className="text-xs text-muted-foreground">
        This server was uploaded by the CLI or SDK, which bundles it from your
        project. The source stays with your code. Run <code>broods dev</code> or{" "}
        <code>broods deploy</code> to change it.
      </p>
      <div className="flex flex-col gap-1.5">
        <SectionHeader>Checksum</SectionHeader>
        <code className="break-all text-xs text-foreground">
          {server.sha256}
        </code>
      </div>
    </div>
  );
}

function MachineManagedNotice({
  server,
}: {
  server: Doc<"mcp">;
}): React.JSX.Element {
  return (
    <div className="flex flex-1 flex-col gap-3 p-4">
      <SectionHeader>On your computer</SectionHeader>
      <p className="text-xs text-muted-foreground">
        This server runs where{" "}
        <code>
          broods machine {server.sandbox} --mcp {"<file>"}
        </code>{" "}
        is running, from that computer&apos;s <code>.mcp.json</code>. It is
        defined in code with <code>defineMcp(&#123; sandbox &#125;)</code>; run{" "}
        <code>broods dev</code> or <code>broods deploy</code> to change it.
      </p>
    </div>
  );
}

async function bundleSource(sourceCode: string): Promise<string> {
  const response = await fetch("/api/mcp/bundle", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sourceCode: sourceCode }),
  });
  const body = (await response.json()) as { bundle?: string; error?: string };
  if (!response.ok || typeof body.bundle !== "string") {
    throw new Error(body.error ?? "MCP server failed to build");
  }

  return body.bundle;
}

function parseHeaders(headersJson: string): Record<string, string> | undefined {
  if (!headersJson.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(headersJson);
  } catch {
    throw new Error("Headers must be valid JSON.");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    Object.values(parsed).some((value) => typeof value !== "string")
  ) {
    throw new Error("Headers must be an object of string values.");
  }

  return parsed as Record<string, string>;
}

function SaveError({ state }: { state: SaveState }): React.JSX.Element | null {
  if (state.kind !== "failed") return null;

  return (
    <p role="alert" className="text-xs text-destructive">
      {state.message}
    </p>
  );
}

function SavedBadge({ state }: { state: SaveState }): React.JSX.Element | null {
  if (state.kind !== "saved") return null;

  return (
    <span className="flex items-center gap-1 text-xs text-success">
      <Check className="size-3" />
      {state.verified
        ? `Verified · ${state.toolCount} tool${state.toolCount === 1 ? "" : "s"}`
        : "Saved (probe skipped: env-ref headers)"}
    </span>
  );
}

function TransportToggle({
  active,
  onChange,
}: {
  active: "hosted" | "http";
  onChange: (transport: "hosted" | "http") => void;
}): React.JSX.Element {
  return (
    <div className="flex gap-2">
      <Button
        size="sm"
        variant={active === "hosted" ? "default" : "outline"}
        className="h-8 text-xs"
        onClick={() => onChange("hosted")}
      >
        Hosted
      </Button>
      <Button
        size="sm"
        variant={active === "http" ? "default" : "outline"}
        className="h-8 text-xs"
        onClick={() => onChange("http")}
      >
        External URL
      </Button>
    </div>
  );
}

function useServerForm(
  server: Doc<"mcp"> | null | undefined,
  nodeConfig: Record<string, unknown> | undefined,
): {
  activeTransport: "hosted" | "http";
  awaitingFile: boolean;
  headersJson: string;
  loadFile: (sourceCode: string) => void;
  setHeadersJson: (value: string) => void;
  setSourceCode: React.Dispatch<React.SetStateAction<string>>;
  setTransport: (value: "hosted" | "http") => void;
  setUrl: (value: string) => void;
  sourceCode: string;
  url: string;
} {
  const [transport, setTransport] = useState<"hosted" | "http" | null>(null);
  const [sourceCode, setSourceCode] = useState(DEFAULT_SOURCE);
  const [url, setUrl] = useState("");
  const [headersJson, setHeadersJson] = useState("");
  const [fileLoaded, setFileLoaded] = useState(false);
  const source = nodeConfig?.mcpSource;
  const [syncedServer, setSyncedServer] = useState<unknown>(undefined);
  if (server !== undefined && server !== syncedServer) {
    setSyncedServer(server);
    if (server) {
      setTransport(server.transport === "machine" ? null : server.transport);
      setSourceCode(server.sourceCode ?? DEFAULT_SOURCE);
      setUrl(server.url ?? "");
      setHeadersJson(
        server.headers ? JSON.stringify(server.headers, null, 2) : "",
      );
    }
  }

  const activeTransport =
    transport ??
    (server?.transport === "machine" ? null : server?.transport) ??
    (source === "http" ? "http" : "hosted");

  return {
    activeTransport: activeTransport,
    awaitingFile:
      activeTransport === "hosted" &&
      source === "upload" &&
      !server &&
      !fileLoaded,
    headersJson: headersJson,
    loadFile: (code: string): void => {
      setSourceCode(code);
      setFileLoaded(true);
    },
    setHeadersJson: setHeadersJson,
    setSourceCode: setSourceCode,
    setTransport: setTransport,
    setUrl: setUrl,
    sourceCode: sourceCode,
    url: url,
  };
}
