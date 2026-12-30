"use client";

// Per stage: `keys:read` shows its rows, `keys:write` unlocks Rotate, Revoke and New key.

import { ConfirmDialog } from "@/app/components/ConfirmDialog";
import { CopyButton } from "@/app/components/CopyButton";
import {
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableCopyItem,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
} from "@/app/components/DataTable";
import { DeleteConfirmDialog } from "@/app/components/DeleteConfirmDialog";
import {
  EmptyState,
  LockedValue,
  NoPermission,
} from "@/app/components/EmptyState";
import { RevealSecretDialog } from "@/app/components/RevealSecretDialog";
import { SearchInput } from "@/app/components/SearchInput";
import { ListTitle } from "@/app/components/ListTitle";
import { Toolbar } from "@/app/components/Toolbar";
import { Button } from "@/app/components/ui/button";
import {
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/app/components/ui/context-menu";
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
import { PLATFORM, Who } from "@/app/components/Who";
import { useListState } from "@/app/hooks/useListState";
import { useNow } from "@/app/hooks/useNow";
import { useSubmit } from "@/app/hooks/useSubmit";
import { resolveCoreEndpoint } from "@/app/lib/coreEndpoint";
import { formatDate } from "@/app/lib/formatTime";
import type { SortKey } from "@/app/lib/tableState";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import type { FunctionReturnType } from "convex/server";
import { useMutation, useQuery } from "convex/react";
import { Plus, RotateCw, Trash2 } from "lucide-react";
import { analytics } from "@/app/lib/analytics";
import { useState } from "react";
import { relativeTime } from "../../sandbox/components/sandboxFormat";

type ProjectKeys = NonNullable<
  FunctionReturnType<typeof api.apiKeys.listForProject>
>;
type RuntimeKey = ProjectKeys["runtime"][number];
type ApiKey = ProjectKeys["api"][number];
type WritableStage = ProjectKeys["writable"][number];
type RuntimeColumn = "stage" | "lastUsed" | "rotatedAt" | "rotatedBy";
type ApiColumn =
  | "name"
  | "description"
  | "stage"
  | "lastUsed"
  | "createdAt"
  | "createdBy";
type ApiField = (typeof API_QUERY_FIELDS)[number];

const API_QUERY_FIELDS = ["stage"] as const;

const NO_FIELDS: readonly never[] = [];

const RUNTIME_SORT: Record<RuntimeColumn, (key: RuntimeKey) => SortKey> = {
  stage: (key) => key.stageName,
  lastUsed: (key) => key.lastUsedAt ?? null,
  rotatedAt: (key) => key.rotatedAt ?? null,
  rotatedBy: (key) => key.rotatedBy?.name ?? null,
};

const API_SORT: Record<ApiColumn, (key: ApiKey) => SortKey> = {
  name: (key) => key.name,
  description: (key) => key.description ?? null,
  stage: (key) => key.stageName,
  lastUsed: (key) => key.lastUsedAt ?? null,
  createdAt: (key) => key.createdAt,
  createdBy: (key) => key.createdBy?.name ?? null,
};

interface Props {
  projectId: Id<"projects">;
  stageId: Id<"stages"> | null;
}

export function KeysPanel({ projectId, stageId }: Props): React.JSX.Element {
  const keys = useQuery(api.apiKeys.listForProject, { projectId: projectId });

  if (keys === undefined) {
    return <p className="text-sm text-muted-foreground">Loading…</p>;
  }
  if (keys === null) {
    return <NoPermission permission="keys:read" scope="this project" />;
  }

  return (
    <div className="grid gap-6 *:min-w-0">
      <RuntimeKeysTable
        projectId={projectId}
        keys={keys.runtime}
        writable={keys.writable}
      />
      <ApiKeysTable
        projectId={projectId}
        keys={keys.api}
        writable={keys.writable}
        defaultStageId={stageId}
      />
    </div>
  );
}

function RuntimeKeysTable({
  projectId,
  keys,
  writable,
}: {
  projectId: Id<"projects">;
  keys: RuntimeKey[];
  writable: WritableStage[];
}): React.JSX.Element {
  const now = useNow();
  const rotate = useMutation(api.agent.deployments.rotate);
  const [rotating, setRotating] = useState<RuntimeKey | null>(null);
  const [rotated, setRotated] = useState<{
    stageName: string;
    secret: string;
  } | null>(null);
  const { pending, error, run } = useSubmit();
  const list = useListState({
    rows: keys,
    fields: NO_FIELDS,
    initialSort: { column: "stage", dir: "asc" },
    sortKey: RUNTIME_SORT,
    // The API keys list below owns the page's `q` and `sort`.
    url: false,
  });

  async function confirmRotate(): Promise<void> {
    if (!rotating) return;
    const done = await run(async () => {
      const result = await rotate({
        projectId: projectId,
        stageId: rotating.stageId,
      });
      setRotated({ stageName: rotating.stageName, secret: result.rawApiKey });
    });
    if (done) setRotating(null);
  }

  return (
    <section className="flex flex-col">
      <ListTitle
        title="Runtime keys"
        description="Default key per stage. Manage named keys on Dashboard → Runtime key."
      />
      <div className="overflow-x-auto">
        <DataTable>
          <DataTableHeader>
            <tr>
              <DataTableHead sort={list.sortFor("stage")}>Stage</DataTableHead>
              <DataTableHead>Policies</DataTableHead>
              <DataTableHead>Key</DataTableHead>
              <DataTableHead sort={list.sortFor("lastUsed")}>
                Last used
              </DataTableHead>
              <DataTableHead sort={list.sortFor("rotatedAt")}>
                Rotated
              </DataTableHead>
              <DataTableHead sort={list.sortFor("rotatedBy")}>
                Rotated by
              </DataTableHead>
              <DataTableHead align="right" />
            </tr>
          </DataTableHeader>
          <DataTableBody>
            {list.shown.map((key) => {
              const canRotate = writable.some(
                (stage) => stage._id === key.stageId,
              );

              return (
                <DataTableRow
                  key={key.stageId}
                  menu={
                    <ContextMenuGroup>
                      {canRotate && (
                        <ContextMenuItem
                          className="cursor-pointer"
                          onClick={() => setRotating(key)}
                        >
                          <RotateCw />
                          Rotate key
                        </ContextMenuItem>
                      )}
                      <DataTableCopyItem
                        value={key.stageName}
                        label="Copy stage"
                      />
                    </ContextMenuGroup>
                  }
                >
                  <DataTableCell className="font-medium">
                    {key.stageName}
                  </DataTableCell>
                  <DataTableCell>Stage runtime</DataTableCell>
                  <DataTableCell muted className="font-mono">
                    {key.keyHint}
                  </DataTableCell>
                  <DataTableCell>
                    {key.lastUsedAt ? (
                      relativeTime(key.lastUsedAt, now)
                    ) : (
                      <span className="text-muted-foreground">never</span>
                    )}
                  </DataTableCell>
                  <DataTableCell muted>
                    {key.rotatedAt ? formatDate(key.rotatedAt) : "—"}
                  </DataTableCell>
                  <DataTableCell>
                    <Who actor={key.rotatedBy ?? PLATFORM} />
                  </DataTableCell>
                  <DataTableCell align="right">
                    {canRotate ? (
                      <Button
                        variant="outline"
                        size="xs"
                        className="cursor-pointer"
                        onClick={() => setRotating(key)}
                      >
                        Rotate
                      </Button>
                    ) : (
                      <LockedValue reason="No permission to rotate this stage's key">
                        Rotate
                      </LockedValue>
                    )}
                  </DataTableCell>
                </DataTableRow>
              );
            })}
          </DataTableBody>
        </DataTable>
        {keys.length === 0 && (
          <EmptyState
            title="No runtime keys yet."
            detail="A stage mints its key on the first deploy, or from the Runtime key tab."
          />
        )}
      </div>

      {rotating && (
        <ConfirmDialog
          title={`Rotate the ${rotating.stageName} runtime key?`}
          description="The default key stops working at once. Named keys keep working."
          verb="Rotate"
          pending={pending}
          error={error}
          onConfirm={confirmRotate}
          onClose={() => setRotating(null)}
        />
      )}
      {rotated && (
        <RevealSecretDialog
          title={`Save the new ${rotated.stageName} runtime key`}
          label="runtime key"
          secret={rotated.secret}
          onClose={() => setRotated(null)}
        />
      )}
    </section>
  );
}

function ApiKeysTable({
  projectId,
  keys,
  writable,
  defaultStageId,
}: {
  projectId: Id<"projects">;
  keys: ApiKey[];
  writable: WritableStage[];
  defaultStageId: Id<"stages"> | null;
}): React.JSX.Element {
  const canWrite = writable.length > 0;
  const now = useNow();
  const remove = useMutation(api.deployKeys.remove);
  const [creating, setCreating] = useState(false);
  const [revealed, setRevealed] = useState<{
    token: string;
    stageName: string;
  } | null>(null);
  const [deleting, setDeleting] = useState<ApiKey | null>(null);
  const [removing, setRemoving] = useState(false);
  const list = useListState({
    rows: keys,
    fields: API_QUERY_FIELDS,
    initialSort: { column: "lastUsed", dir: "desc" },
    sortKey: API_SORT,
    matches: matchesStage,
    text: apiKeyText,
  });

  async function confirmDelete(): Promise<void> {
    if (!deleting) return;
    setRemoving(true);
    try {
      await remove({ deployKeyId: deleting._id });
      setDeleting(null);
    } finally {
      setRemoving(false);
    }
  }

  return (
    <section className="mt-6 flex flex-col border-t border-border">
      <ListTitle
        title="API keys"
        description="Made by people, for deploys and integrations. Each reaches one stage."
      />
      <Toolbar>
        <SearchInput
          value={list.query}
          onChange={list.setQuery}
          fields={API_QUERY_FIELDS}
          placeholder="Search API keys"
        />
        <Button
          size="sm"
          className="cursor-pointer"
          disabled={!canWrite}
          title={
            canWrite ? undefined : "No permission to make keys on any stage"
          }
          onClick={() => setCreating(true)}
        >
          <Plus className="size-4" />
          New key
        </Button>
      </Toolbar>
      <div className="overflow-x-auto">
        <DataTable>
          <DataTableHeader>
            <tr>
              <DataTableHead sort={list.sortFor("name")}>Name</DataTableHead>
              <DataTableHead sort={list.sortFor("description")}>
                Description
              </DataTableHead>
              <DataTableHead sort={list.sortFor("stage")}>Stage</DataTableHead>
              <DataTableHead>Policies</DataTableHead>
              <DataTableHead>Key</DataTableHead>
              <DataTableHead sort={list.sortFor("lastUsed")}>
                Last used
              </DataTableHead>
              <DataTableHead sort={list.sortFor("createdAt")}>
                Created
              </DataTableHead>
              <DataTableHead sort={list.sortFor("createdBy")}>
                Created by
              </DataTableHead>
              <DataTableHead align="right" />
            </tr>
          </DataTableHeader>
          <DataTableBody>
            {list.shown.map((key) => {
              const canRevoke = writable.some(
                (stage) => stage._id === key.stageId,
              );

              return (
                <DataTableRow
                  key={key._id}
                  menu={
                    <>
                      <ContextMenuGroup>
                        <DataTableCopyItem value={key.name} label="Copy name" />
                      </ContextMenuGroup>
                      {canRevoke && (
                        <>
                          <ContextMenuSeparator />
                          <ContextMenuGroup>
                            <ContextMenuItem
                              variant="destructive"
                              className="cursor-pointer"
                              onClick={() => setDeleting(key)}
                            >
                              <Trash2 />
                              Revoke
                            </ContextMenuItem>
                          </ContextMenuGroup>
                        </>
                      )}
                    </>
                  }
                >
                  <DataTableCell className="font-medium">
                    {key.name}
                  </DataTableCell>
                  <DataTableCell
                    muted
                    className="max-w-64 truncate"
                    title={key.description}
                  >
                    {key.description || "—"}
                  </DataTableCell>
                  <DataTableCell>{key.stageName}</DataTableCell>
                  <DataTableCell>Deploy to {key.stageName}</DataTableCell>
                  <DataTableCell muted className="font-mono">
                    {key.keyHint}
                  </DataTableCell>
                  <DataTableCell>
                    {key.lastUsedAt ? (
                      relativeTime(key.lastUsedAt, now)
                    ) : (
                      <span className="text-muted-foreground">never</span>
                    )}
                  </DataTableCell>
                  <DataTableCell muted>
                    {formatDate(key.createdAt)}
                  </DataTableCell>
                  <DataTableCell>
                    {key.createdBy ? (
                      <Who actor={key.createdBy} />
                    ) : (
                      <span className="text-muted-foreground">API</span>
                    )}
                  </DataTableCell>
                  <DataTableCell align="right">
                    {canRevoke && (
                      <Button
                        variant="ghost"
                        size="sm"
                        tone="muted-destructive"
                        className="cursor-pointer"
                        onClick={() => setDeleting(key)}
                      >
                        Revoke
                      </Button>
                    )}
                  </DataTableCell>
                </DataTableRow>
              );
            })}
          </DataTableBody>
        </DataTable>
        {list.shown.length === 0 && (
          <EmptyState
            title={
              keys.length === 0
                ? "No API keys yet."
                : "No keys match the current filters."
            }
          />
        )}
      </div>

      {creating && (
        <NewKeyDialog
          projectId={projectId}
          stages={writable}
          defaultStageId={defaultStageId}
          onClose={() => setCreating(false)}
          onCreated={(token, stageName) => {
            setCreating(false);
            setRevealed({ token: token, stageName: stageName });
          }}
        />
      )}
      {revealed && (
        <RevealedKeyDialog
          token={revealed.token}
          stageName={revealed.stageName}
          onClose={() => setRevealed(null)}
        />
      )}
      {deleting && (
        <DeleteConfirmDialog
          open
          onOpenChange={(open) => !open && setDeleting(null)}
          resourceName={deleting.name}
          resourceType="API key"
          critical={false}
          onConfirm={confirmDelete}
          isDeleting={removing}
        />
      )}
    </section>
  );
}

function NewKeyDialog({
  projectId,
  stages,
  defaultStageId,
  onClose,
  onCreated,
}: {
  projectId: Id<"projects">;
  stages: WritableStage[];
  defaultStageId: Id<"stages"> | null;
  onClose: () => void;
  onCreated: (token: string, stageName: string) => void;
}): React.JSX.Element {
  const create = useMutation(api.deployKeys.create);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [stage, setStage] = useState<WritableStage | null>(
    stages.find((entry) => entry._id === defaultStageId) ?? stages[0] ?? null,
  );
  const { pending, error, run } = useSubmit();
  const canSubmit = name.trim().length > 0 && stage !== null && !pending;

  async function submit(): Promise<void> {
    if (!stage || !canSubmit) return;
    await run(async () => {
      const result = await create({
        projectId: projectId,
        stageId: stage._id,
        name: name.trim(),
        description: description.trim() || undefined,
      });
      void analytics.then((posthog): void => {
        posthog.capture("api_key_created", {
          has_description: Boolean(description.trim()),
        });
      });
      onCreated(result.token, stage.name);
    });
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New API key</DialogTitle>
          <DialogDescription>
            Deploys and sets variables on one stage. Shown once.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className="grid gap-3 py-2">
            <div className="grid gap-1">
              <Label htmlFor="key-name" variant="muted">
                Name
              </Label>
              <Input
                id="key-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="CI staging"
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="key-description" variant="muted">
                Description
              </Label>
              <Input
                id="key-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="Deploys from GitHub Actions"
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="key-stage" variant="muted">
                Stage
              </Label>
              <Select
                items={stages.map((entry) => ({
                  label: entry.name,
                  value: entry._id,
                }))}
                value={stage?._id ?? ""}
                onValueChange={(value) =>
                  setStage(stages.find((entry) => entry._id === value) ?? null)
                }
              >
                <SelectTrigger id="key-stage" className="w-full cursor-pointer">
                  <SelectValue placeholder="Pick a stage" />
                </SelectTrigger>
                <SelectContent>
                  {stages.map((entry) => (
                    <SelectItem
                      key={entry._id}
                      value={entry._id}
                      className="cursor-pointer"
                    >
                      {entry.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {error && (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="cursor-pointer"
              onClick={onClose}
              disabled={pending}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              className="cursor-pointer"
              type="submit"
              disabled={!canSubmit}
            >
              {pending ? "Creating…" : "Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RevealedKeyDialog({
  token,
  stageName,
  onClose,
}: {
  token: string;
  stageName: string;
  onClose: () => void;
}): React.JSX.Element {
  const endpoint = resolveCoreEndpoint();
  const command = endpoint.ok
    ? `BROODS_TOKEN=${token} BROODS_BASE_URL=${endpoint.httpBaseUrl} broods deploy --stage ${stageName.toLowerCase()}`
    : null;

  return (
    <RevealSecretDialog
      title="Save your new API key"
      label="API key"
      secret={token}
      onClose={onClose}
    >
      {command && (
        <div className="grid gap-1">
          <span className="text-sm text-muted-foreground">
            Deploy from CI or a shell with it
          </span>
          <div className="flex items-start gap-1">
            <code className="min-w-0 flex-1 rounded-md bg-muted px-2 py-1 font-mono text-mono break-all">
              {command}
            </code>
            <CopyButton value={command} label="deploy command" />
          </div>
        </div>
      )}
    </RevealSecretDialog>
  );
}

function apiKeyText(key: ApiKey): string {
  return `${key.name} ${key.description ?? ""}`;
}

function matchesStage(key: ApiKey, _field: ApiField, value: string): boolean {
  return key.stageName.toLowerCase() === value;
}
