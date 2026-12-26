"use client";

import { ConfirmDialog } from "@/app/components/ConfirmDialog";
import { RevealValue } from "@/app/components/RevealValue";
import { usePermissions } from "@/app/hooks/usePermissions";
import { CopyButton, CopyTextButton } from "@/app/components/CopyButton";
import {
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
  DataTableSub,
} from "@/app/components/DataTable";
import { ExternalLink } from "@/app/components/ExternalLink";
import { RevealSecretDialog } from "@/app/components/RevealSecretDialog";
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
import { useNow } from "@/app/hooks/useNow";
import { useSubmit } from "@/app/hooks/useSubmit";
import { formatDate } from "@/app/lib/formatTime";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Plus } from "lucide-react";
import { useState } from "react";
import { relativeTime } from "../../sandbox/components/sandboxFormat";

const DESCRIPTION = "Runs and observes this stage. Rotate it when it leaks.";

const DOCS_URL = "https://docs.broods.app/reference/sdk";

const CARD_CLASS = "overflow-x-auto rounded-lg border border-border bg-card";

type RevealedKey = NonNullable<
  FunctionReturnType<typeof api.agent.deployments.revealKeyForStage>
>;

type NamedKey = FunctionReturnType<
  typeof api.agent.deployments.listNamedKeys
>[number];

interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  apiKey: string;
  justCreated?: boolean;
}

interface ViewProps {
  apiKey?: string;
  hint?: string;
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
        <ConnectionHelp />
      </DialogContent>
    </Dialog>
  );
}

export function RuntimeKeyView(props: ViewProps): React.JSX.Element {
  const { projectId, stageId } = props;
  if (!projectId || !stageId) return <KeyTable {...props} />;

  return (
    <StageKeys
      key={stageId}
      {...props}
      projectId={projectId}
      stageId={stageId}
    />
  );
}

function StageKeys(
  props: ViewProps & { projectId: Id<"projects">; stageId: Id<"stages"> },
): React.JSX.Element {
  const { projectId, stageId } = props;
  const { can } = usePermissions(projectId, stageId);
  const scope = { projectId: projectId, stageId: stageId };
  const keys = useQuery(api.agent.deployments.listNamedKeys, scope);
  const create = useMutation(api.agent.deployments.createNamedKey);
  const revoke = useMutation(api.agent.deployments.revokeNamedKey);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [created, setCreated] = useState<string | null>(null);
  const [selected, setSelected] = useState<NamedKey | null>(null);
  const { run, pending, error, reset } = useSubmit();
  const writable = can("keys:write");

  async function submit(): Promise<void> {
    if (!name.trim() || pending) return;
    const ok = await run(async (): Promise<void> => {
      const result = await create({ ...scope, name: name.trim() });
      setCreated(result.rawApiKey);
    });
    if (ok) setAdding(false);
  }

  return (
    <>
      <KeyTable
        {...props}
        writable={writable}
        onRotate={writable ? props.onRotate : undefined}
        keys={keys}
        add={
          writable
            ? (): void => {
                reset();
                setName("");
                setAdding(true);
              }
            : undefined
        }
        onRevoke={
          writable
            ? (key): void => {
                reset();
                setSelected(key);
              }
            : undefined
        }
      />
      {adding && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !pending) setAdding(false);
          }}
        >
          <DialogContent className="sm:max-w-md">
            <form
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <DialogHeader>
                <DialogTitle>New runtime key</DialogTitle>
                <DialogDescription>
                  Runs and observes agents in this stage. You’ll see the key
                  once.
                </DialogDescription>
              </DialogHeader>
              <Input
                aria-label="Key name"
                placeholder="Key name"
                maxLength={64}
                required
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
              <DialogFooter>
                <Button
                  type="submit"
                  className="cursor-pointer disabled:cursor-not-allowed"
                  disabled={pending || !name.trim()}
                >
                  Create key
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
      {created && (
        <RevealSecretDialog
          title="Runtime key created"
          label="runtime key"
          secret={created}
          onClose={() => setCreated(null)}
        />
      )}
      {selected && (
        <ConfirmDialog
          title={`Revoke ${selected.name}?`}
          description="Applications using this key will lose access. Other keys will keep working."
          verb="Revoke"
          pending={pending}
          error={error}
          onClose={() => setSelected(null)}
          onConfirm={async (): Promise<void> => {
            if (await run(() => revoke({ ...scope, id: selected.id })))
              setSelected(null);
          }}
        />
      )}
    </>
  );
}

function KeyTable({
  apiKey,
  hint,
  revealed,
  onRotate,
  projectId,
  stageId,
  writable = false,
  keys,
  add,
  onRevoke,
}: ViewProps & {
  writable?: boolean;
  keys?: NamedKey[];
  add?: () => void;
  onRevoke?: (key: NamedKey) => void;
}): React.JSX.Element {
  const now = useNow();
  return (
    <div className="grid gap-4">
      <div className="flex items-center justify-between">
        <h2 className="text-base font-semibold">Runtime keys</h2>
        {add && (
          <Button size="sm" className="cursor-pointer" onClick={add}>
            <Plus />
            New key
          </Button>
        )}
      </div>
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
              hint={hint}
              meta={
                revealed?.apiKey === apiKey
                  ? (revealed ?? undefined)
                  : undefined
              }
              onRotate={onRotate}
            />
            {keys?.map((item) => (
              <DataTableRow key={item.id}>
                <DataTableCell className="font-medium">
                  {item.name}
                </DataTableCell>
                <DataTableCell muted className="font-mono">
                  {item.keyHint}
                </DataTableCell>
                <DataTableCell>
                  {item.lastUsedAt
                    ? relativeTime(item.lastUsedAt, now)
                    : "never"}
                </DataTableCell>
                <DataTableCell muted>
                  {formatDate(item.createdAt)}
                </DataTableCell>
                <DataTableCell muted>{item.createdBy}</DataTableCell>
                <DataTableCell align="right">
                  {onRevoke && (
                    <Button
                      size="sm"
                      variant="ghost"
                      tone="muted-destructive"
                      className="cursor-pointer"
                      onClick={() => onRevoke(item)}
                    >
                      Revoke
                    </Button>
                  )}
                </DataTableCell>
              </DataTableRow>
            ))}
            {projectId && stageId && (apiKey || writable) && (
              <SigningSecretRow
                projectId={projectId}
                stageId={stageId}
                writable={writable}
              />
            )}
          </DataTableBody>
        </DataTable>
      </div>
      <ConnectionHelp />
    </div>
  );
}

function ConnectionHelp(): React.JSX.Element {
  const prompt = `Connect this app to Broods using the installed package manager and the SDK guide at ${DOCS_URL}. Read BROODS_API_KEY from the server environment. If missing, ask me to set it locally. Never print it, commit it or send it to the browser. Confirm the target agent and stage before making a test call.`;

  return (
    <div className="flex items-center gap-3">
      <ExternalLink href={DOCS_URL}>SDK</ExternalLink>
      <ExternalLink href={`${DOCS_URL}#websocket`}>WebSocket</ExternalLink>
      <CopyTextButton
        label="Copy setup prompt"
        title="Copy setup prompt"
        value={prompt}
        className="ml-auto"
      >
        Copy setup prompt
      </CopyTextButton>
    </div>
  );
}

function KeyRow({ apiKey }: { apiKey: string }): React.JSX.Element {
  return (
    <div className="flex min-w-0 items-center gap-1">
      <div className="min-w-0 max-w-64 flex-1 font-mono">
        <RevealValue
          label="runtime key"
          load={async (): Promise<string> => apiKey}
        />
      </div>
      <CopyButton value={apiKey} label="runtime key" />
    </div>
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
  hint,
  meta,
  onRotate,
}: {
  apiKey?: string;
  hint?: string;
  meta?: RevealedKey;
  onRotate?: () => Promise<void>;
}): React.JSX.Element {
  const now = useNow();

  const [confirming, setConfirming] = useState(false);
  const { pending, error, run } = useSubmit();

  async function confirmRotate(): Promise<void> {
    if (!onRotate) return;
    if (await run(onRotate)) setConfirming(false);
  }

  return (
    <DataTableRow>
      <DataTableCell className="font-medium">Default</DataTableCell>
      <DataTableCell muted>
        {apiKey ? <KeyRow apiKey={apiKey} /> : hint}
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
            description="The default key stops working at once. Named keys keep working."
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
  writable,
}: {
  projectId: Id<"projects">;
  stageId: Id<"stages">;
  writable: boolean;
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
        {current === undefined ? "—" : (current?.hint ?? "Not generated")}
      </DataTableCell>
      <DataTableCell muted>—</DataTableCell>
      <DataTableCell muted className="tabular-nums">
        {current?.createdAt ? formatDate(current.createdAt) : "—"}
      </DataTableCell>
      <DataTableCell muted>—</DataTableCell>
      <DataTableCell align="right">
        {writable &&
          current !== undefined &&
          (current ? (
            <RotateAction onClick={() => setConfirming(true)} />
          ) : (
            <RotateAction verb="Generate" onClick={() => void mint()} />
          ))}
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
