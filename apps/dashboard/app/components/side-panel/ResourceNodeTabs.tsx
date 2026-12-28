"use client";

import type { BaseNodeData } from "@/app/components/node/BaseNode";
import { BranchEditor } from "@/app/components/side-panel/BranchEditor";
import {
  SANDBOX_IMAGES,
  SANDBOX_PROVIDERS,
  SNAPSHOT_SANDBOX_PROVIDERS,
  type SandboxImage,
} from "@broods/convex/model/sandboxRules";
import { RETIRED_DISK_STORAGE } from "@broods/convex/model/sandboxProviders";
import { isWorkspaceIsolation } from "@broods/convex/model/workspaceIsolation";
import {
  CodeSetLock,
  CodeSetRow,
  ExpandBlock,
  ToggleRow,
} from "@/app/components/side-panel/ConfigControls";
import { SectionHeader } from "@/app/components/side-panel/SectionHeader";
import { StatusDot } from "@/app/components/StatusDot";
import { Input } from "@/app/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/app/components/ui/select";
import { Separator } from "@/app/components/ui/separator";
import { useMachineConnection } from "@/app/hooks/useMachineConnection";
import { useNow } from "@/app/hooks/useNow";
import { useStage } from "@/app/hooks/useStage";
import {
  isRegisteredMachine,
  MACHINE_STATE_LABEL,
  MACHINE_TONE,
  machineStartCommand,
  machineState,
} from "@/app/lib/machineConnection";
import { SANDBOX_PROVIDER_OPTIONS } from "@/app/lib/sandboxProviderOptions";
import { snapshotImage, snapshotOptions } from "@/app/lib/sandboxSnapshots";
import { configObject, parseOr } from "@broods/convex/model/storedJson";
import { api } from "@broods/convex/_generated/api";
import type { StorageTrust } from "@broods/convex/model/storageTrust";
import { DetailRows } from "@/app/components/DetailSections";
import { CopyTextarea } from "@/app/components/CopyTextarea";
import { Button } from "@/app/components/ui/button";
import { useMutation, useQuery } from "convex/react";
import { useEffect, useState } from "react";

type UpdateNodeData = (patch: Partial<BaseNodeData>) => void;

const SANDBOX_IMAGE_LABEL: Record<SandboxImage, string> = {
  browser: "Chromium browser",
  obscura: "Obscura browser",
};

const WORKSPACE_DEFAULT_CONFIG = {
  storage: { provider: "s3" },
};

const SANDBOX_DEFAULT_CONFIG = {
  provider: "lambda",
  permissionMode: "ask",
};

// The switch derives from all of these, so a prefix-only workspace still shows it on.
const OWN_BUCKET_FIELDS = [
  "bucket",
  "account",
  "region",
  "endpoint",
  "prefix",
] as const;
const STORAGE_PROVIDERS = {
  s3: "S3-compatible",
  gcs: "Google Cloud Storage",
  azure: "Azure Blob",
};
// The env refs an auth's keys name, as ` with ${A}, ${B}`; ids are shown as they are.
const STORAGE_KEY_FIELDS = [
  "accessKeyId",
  "secretAccessKey",
  "serviceAccountKey",
  "accountKey",
  "tenantId",
  "clientId",
  "clientSecret",
] as const;

// Always on: switching one off is code-only, so the panel reports it and never edits it.
const HARNESS_FEATURES = [
  { key: "workspace", label: "Guidance" },
  { key: "memory", label: "Memory" },
] as const;

export function ResourceConfigTab({
  nodeType,
  data,
  managedByCode,
  onUpdateNodeData,
}: {
  nodeType: "workspace" | "sandbox";
  data: BaseNodeData;
  managedByCode: boolean;
  onUpdateNodeData: UpdateNodeData;
}): React.JSX.Element {
  const fallback =
    nodeType === "workspace"
      ? WORKSPACE_DEFAULT_CONFIG
      : SANDBOX_DEFAULT_CONFIG;

  return (
    <div className="flex flex-1 flex-col gap-5 fade-block overflow-y-auto p-4">
      <BranchEditor
        title={nodeType === "workspace" ? "Workspace config" : "Sandbox config"}
        value={data.config ?? fallback}
        locked={managedByCode}
        onSave={(config): void => {
          const parsed =
            config === undefined ? fallback : parseOr(configObject, config);
          if (!parsed) throw new Error("Write the config as a JSON object.");
          onUpdateNodeData({ config: parsed });
        }}
      />
    </div>
  );
}

/** The sandbox settings form: the canvas side panel and the Add sandbox dialog both render it. */
export function SandboxConfigFields({
  data,
  onUpdateNodeData,
  managedByCode = false,
}: {
  data: BaseNodeData;
  onUpdateNodeData: UpdateNodeData;
  managedByCode?: boolean;
}): React.JSX.Element {
  const config = parseOr(configObject, data.config, SANDBOX_DEFAULT_CONFIG);
  // Core's egress is `network.mode` (allow-all, deny-all, restricted), not an `internet` flag.
  const network = parseOr(configObject, config.network, {});
  // Convex rejects sizing, persistence and egress rules on a machine record.
  const machine = config.provider === "machine";
  const provider =
    typeof config.provider === "string" ? config.provider : "lambda";
  const snapshot =
    typeof config.snapshot === "string" ? config.snapshot : undefined;
  const sandboxProvider = SANDBOX_PROVIDERS.find(
    (candidate) => candidate === provider,
  );
  const hasSnapshots =
    sandboxProvider !== undefined &&
    SNAPSHOT_SANDBOX_PROVIDERS.has(sandboxProvider);
  const snapshots = useQuery(
    api.sandbox.snapshots.listForActiveOrg,
    hasSnapshots ? {} : "skip",
  );
  const { stageId } = useStage();
  const snapshotChoices = snapshotOptions(
    snapshots ?? [],
    provider,
    snapshot,
    stageId,
  );

  function setConfig(patch: Record<string, unknown>): void {
    onUpdateNodeData({ config: { ...config, ...patch } });
  }

  function setProvider(provider: string): void {
    setConfig(
      provider === "machine"
        ? {
            provider: provider,
            network: { mode: "allow-all" },
            persistent: undefined,
            size: undefined,
            image: undefined,
            snapshot: undefined,
          }
        : { provider: provider, image: undefined, snapshot: undefined },
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <SectionHeader>Sandbox config</SectionHeader>
      <SelectField
        label="Provider"
        locked={managedByCode}
        value={provider}
        onValueChange={setProvider}
        options={SANDBOX_PROVIDER_OPTIONS}
      />
      {provider === "lambda" && (
        <SelectField
          label="Image"
          locked={managedByCode}
          value={typeof config.image === "string" ? config.image : "default"}
          onValueChange={(image) =>
            setConfig({
              image: image === "default" ? undefined : image,
              // Exclusive with an image: an ARN pin, or a fallback that could not boot it.
              snapshot: undefined,
              fallbackProvider: undefined,
            })
          }
          options={[
            { value: "default", label: "Default" },
            ...SANDBOX_IMAGES.map((image) => ({
              value: image,
              label: SANDBOX_IMAGE_LABEL[image],
            })),
          ]}
        />
      )}
      {hasSnapshots && (
        <SelectField
          label="Snapshot"
          locked={managedByCode}
          value={snapshot ?? "none"}
          onValueChange={(next) =>
            setConfig({
              snapshot: next === "none" ? undefined : next,
              // A lambda snapshot boots its own image variant, so Image follows it.
              ...(provider === "lambda" && next !== "none"
                ? { image: snapshotImage(snapshots ?? [], next) }
                : {}),
            })
          }
          options={snapshotChoices}
        />
      )}
      <SelectField
        label="Permission mode"
        locked={managedByCode}
        value={
          typeof config.permissionMode === "string"
            ? config.permissionMode
            : "ask"
        }
        onValueChange={(permissionMode) =>
          setConfig({ permissionMode: permissionMode })
        }
        options={[
          { value: "edit", label: "Edit" },
          { value: "ask", label: "Ask" },
          { value: "bypass", label: "Bypass" },
        ]}
      />
      {machine ? (
        <MachineConnectionStatus name={data.label} />
      ) : (
        <>
          <ToggleRow
            label="Internet"
            description="Allow public network access from the sandbox."
            locked={managedByCode}
            checked={
              network.mode === "allow-all" || network.mode === "restricted"
            }
            onCheckedChange={(internet) =>
              setConfig({
                network: {
                  ...network,
                  mode: internet
                    ? network.mode === "restricted"
                      ? "restricted"
                      : "allow-all"
                    : "deny-all",
                },
              })
            }
          />
          <ToggleRow
            label="Persistent"
            description="Reserve a long-lived sandbox per workspace namespace."
            locked={managedByCode}
            checked={config.persistent === true}
            onCheckedChange={(persistent) =>
              setConfig({ persistent: persistent ? true : undefined })
            }
          />
        </>
      )}
    </div>
  );
}

export function SandboxResourceDetailsTab({
  data,
  editName,
  setEditName,
  onSaveName,
  onUpdateNodeData,
  managedByCode = false,
}: {
  data: BaseNodeData;
  editName: string;
  setEditName: (name: string) => void;
  onSaveName: () => void;
  onUpdateNodeData: UpdateNodeData;
  /** Code owns this row, so the canvas save discards config edits: show them read-only. */
  managedByCode?: boolean;
}): React.JSX.Element {
  return (
    <div className="flex flex-1 flex-col gap-5 fade-block overflow-y-auto p-4">
      <ResourceNameFields
        editName={editName}
        setEditName={setEditName}
        locked={managedByCode}
        onSaveName={onSaveName}
        resourceId={data.resourceId ?? ""}
        resourceIdLabel="Sandbox ID"
        resourceIdPlaceholder="sb_default"
        onResourceIdChange={(resourceId) =>
          onUpdateNodeData({ resourceId: resourceId })
        }
      />

      <Separator />

      <SandboxConfigFields
        data={data}
        onUpdateNodeData={onUpdateNodeData}
        managedByCode={managedByCode}
      />
    </div>
  );
}

export function WorkspaceResourceDetailsTab({
  data,
  editName,
  setEditName,
  onSaveName,
  managedByCode = false,
  onUpdateNodeData,
}: {
  data: BaseNodeData;
  editName: string;
  setEditName: (name: string) => void;
  onSaveName: () => void;
  managedByCode?: boolean;
  onUpdateNodeData: UpdateNodeData;
}): React.JSX.Element {
  const config = parseOr(configObject, data.config, WORKSPACE_DEFAULT_CONFIG);
  const harness = parseOr(configObject, config.harness, {});
  const isolation = isWorkspaceIsolation(config.isolation)
    ? config.isolation
    : undefined;
  const storage = parseOr(configObject, config.storage, { provider: "s3" });
  const auth = parseOr(configObject, storage.auth, {});
  // Local: switching on saves nothing until a bucket is typed, so a derived switch would snap
  // back off. It re-adopts the saved value when that changes elsewhere.
  const savedOwnBucket =
    (typeof auth.type === "string" && auth.type !== "managed") ||
    OWN_BUCKET_FIELDS.some((field) => typeof storage[field] === "string");
  const provider =
    typeof storage.provider === "string" ? storage.provider : "s3";
  // Only an assume-role bucket is edited here; other keys are env refs set in code or the API.
  const keysElsewhere =
    typeof auth.type === "string" &&
    auth.type !== "managed" &&
    auth.type !== "assumeRole";
  const [ownBucket, setOwnBucket] = useState(savedOwnBucket);
  const [lastSavedOwnBucket, setLastSavedOwnBucket] = useState(savedOwnBucket);
  if (savedOwnBucket !== lastSavedOwnBucket) {
    setLastSavedOwnBucket(savedOwnBucket);
    setOwnBucket(savedOwnBucket);
  }
  const disabledFeatures = HARNESS_FEATURES.filter((feature) => {
    const value = parseOr(configObject, harness[feature.key], {});

    return value.enabled === false;
  });

  function setConfig(patch: Record<string, unknown>): void {
    onUpdateNodeData({ config: mergeDropping(config, patch) });
  }

  // Merges, not replaces: a bring-your-own bucket lives in `storage`.
  function setStorage(patch: Record<string, unknown>): void {
    setConfig({
      storage: mergeDropping({ ...storage, provider: provider }, patch),
    });
  }

  return (
    <div className="flex flex-1 flex-col gap-5 fade-block overflow-y-auto p-4">
      <ResourceNameFields
        editName={editName}
        setEditName={setEditName}
        locked={managedByCode}
        onSaveName={onSaveName}
        resourceId={data.resourceId ?? ""}
        resourceIdLabel="Workspace ID"
        resourceIdPlaceholder="ws_default"
        onResourceIdChange={(resourceId) =>
          onUpdateNodeData({ resourceId: resourceId })
        }
      />

      <Separator />

      <div className="flex flex-col gap-3">
        <SectionHeader>Agent reference</SectionHeader>
        <TextField
          label="Mount name"
          value={data.mountName ?? ""}
          placeholder="default"
          onCommit={(mountName) =>
            onUpdateNodeData({ mountName: mountName || undefined })
          }
        />
        <p className="text-sm text-muted-foreground">
          The graph writes this node into `config.workspaces[]` for each
          connected agent.
        </p>
      </div>

      <Separator />

      <div className="flex flex-col gap-3">
        <SectionHeader>Workspace config</SectionHeader>
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm font-medium text-foreground">Storage</span>
          <Select items={STORAGE_PROVIDERS} value={provider} disabled>
            <SelectTrigger size="sm" className="w-52 cursor-not-allowed">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(STORAGE_PROVIDERS).map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {provider === "disk" && (
          <p className="text-sm text-warning">
            Storage provider {RETIRED_DISK_STORAGE}. Removing this card keeps
            the workspace and that sandbox: only a delete with purge ends them.
          </p>
        )}
        <ToggleRow
          label="Bring your own bucket"
          description="Mount your S3 bucket instead of the managed one."
          disabled={provider === "disk"}
          locked={managedByCode}
          checked={ownBucket}
          onCheckedChange={(own) => {
            setOwnBucket(own);
            if (!own) {
              setConfig({ storage: { provider: "s3" } });
            }
          }}
        />
        {ownBucket && (
          <ExpandBlock>
            <TextField
              label="Bucket"
              locked={managedByCode}
              value={typeof storage.bucket === "string" ? storage.bucket : ""}
              placeholder="my-workspace-bucket"
              onCommit={(bucket) => setStorage({ bucket: bucket || undefined })}
            />
            <TextField
              label="Region"
              locked={managedByCode}
              value={typeof storage.region === "string" ? storage.region : ""}
              placeholder="eu-west-1"
              onCommit={(region) => setStorage({ region: region || undefined })}
            />
            <TextField
              label="Endpoint"
              locked={managedByCode}
              value={
                typeof storage.endpoint === "string" ? storage.endpoint : ""
              }
              placeholder="https://…  (R2, MinIO; omit for AWS)"
              onCommit={(endpoint) =>
                setStorage({ endpoint: endpoint || undefined })
              }
            />
            <TextField
              label="Prefix"
              locked={managedByCode}
              value={typeof storage.prefix === "string" ? storage.prefix : ""}
              placeholder="teams/support"
              onCommit={(prefix) => setStorage({ prefix: prefix || undefined })}
            />
            {keysElsewhere ? (
              // No editor for keys: show them, and never let the select rewrite them.
              <p className="text-sm text-muted-foreground">
                Auth: {String(auth.type)}
                {storageKeyRefs(auth)}. Edit it in code or the API.
              </p>
            ) : (
              <SelectField
                label="Auth"
                locked={managedByCode}
                value={auth.type === "assumeRole" ? "assumeRole" : "managed"}
                onValueChange={(type) =>
                  setStorage({
                    auth:
                      type === "assumeRole"
                        ? {
                            type: "assumeRole",
                            roleArn:
                              typeof auth.roleArn === "string"
                                ? auth.roleArn
                                : "",
                          }
                        : { type: "managed" },
                  })
                }
                options={[
                  { value: "managed", label: "Managed" },
                  { value: "assumeRole", label: "Assume role" },
                ]}
              />
            )}
            {auth.type === "assumeRole" && (
              <ExpandBlock>
                <TextField
                  label="Role ARN"
                  locked={managedByCode}
                  value={typeof auth.roleArn === "string" ? auth.roleArn : ""}
                  placeholder="arn:aws:iam::123456789012:role/BroodsWorkspace"
                  // Rebuilt, not spread: a stored customer externalId is refused now.
                  onCommit={(roleArn) =>
                    setStorage({
                      auth: { type: "assumeRole", roleArn: roleArn },
                    })
                  }
                />
                <StorageTrustFields
                  staleExternalId={auth.externalId !== undefined}
                  disabled={managedByCode}
                  onDropExternalId={() =>
                    setStorage({
                      auth: {
                        type: "assumeRole",
                        roleArn:
                          typeof auth.roleArn === "string" ? auth.roleArn : "",
                      },
                    })
                  }
                />
              </ExpandBlock>
            )}
          </ExpandBlock>
        )}
        {!ownBucket && (
          <ToggleRow
            label="Fast saves"
            description="Answer a save before it is in the bucket: quicker, but losing the file server's disk loses the last ones."
            disabled={provider === "disk"}
            locked={managedByCode}
            checked={storage.saves === "fast"}
            onCheckedChange={(fast) =>
              setStorage({ saves: fast ? "fast" : undefined })
            }
          />
        )}
        <ToggleRow
          label="Isolation"
          description="Split the filesystem per conversation instead of sharing one root."
          disabled={provider === "disk"}
          locked={managedByCode}
          checked={isolation !== undefined}
          onCheckedChange={(checked) =>
            setConfig({ isolation: checked ? "conversation" : undefined })
          }
        />
        {isolation === "conversation" && (
          <ExpandBlock>
            <p className="text-sm text-muted-foreground">
              Every channel attached to this workspace must set `partition`. A
              `conversation` scope mounts a private child folder per thread,
              issue, or PR; a `shared` scope mounts the workspace root.
            </p>
          </ExpandBlock>
        )}
        {disabledFeatures.length > 0 && (
          <p className="text-sm text-muted-foreground">
            {disabledFeatures.map((feature) => feature.label).join(" and ")}{" "}
            {disabledFeatures.length > 1 ? "are" : "is"} switched off in code
            for this workspace. {disabledFeatures.length > 1 ? "Both" : "It"}{" "}
            {disabledFeatures.length > 1 ? "are" : "is"} on by default and can
            only be changed through the CLI or SDK.
          </p>
        )}
      </div>
    </div>
  );
}

function StorageTrustFields({
  staleExternalId,
  disabled = false,
  onDropExternalId,
}: {
  staleExternalId: boolean;
  disabled?: boolean;
  onDropExternalId: () => void;
}): React.JSX.Element {
  const loadTrust = useMutation(api.account.storageTrust.getForActiveOrg);
  const [trust, setTrust] = useState<StorageTrust | null | undefined>();
  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- Convex mutation mints the id
  useEffect(() => {
    let live = true;
    loadTrust({}).then(
      (value) => {
        if (live) setTrust(value);
      },
      () => {
        if (live) setTrust(null);
      },
    );

    return () => {
      live = false;
    };
  }, [loadTrust]);

  return (
    <div className="flex flex-col gap-2">
      {staleExternalId && (
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm text-warning">
            This workspace sets its own external id, which is no longer
            accepted.{" "}
            {disabled
              ? "Remove it in code and trust the id below instead."
              : "Remove it and trust the id below instead."}
          </p>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className={disabled ? "cursor-not-allowed" : "cursor-pointer"}
            disabled={disabled}
            onClick={onDropExternalId}
          >
            Remove
          </Button>
        </div>
      )}
      {trust === undefined && (
        <p className="text-sm text-muted-foreground">Loading external id…</p>
      )}
      {trust === null && (
        <p className="text-sm text-muted-foreground">
          The external id could not be loaded.
        </p>
      )}
      {trust && (
        <>
          <DetailRows
            rows={[
              {
                key: "external",
                label: "External ID",
                value: trust.externalId,
              },
              ...(trust.principalArn
                ? [
                    {
                      key: "principal",
                      label: "Broods principal",
                      value: trust.principalArn,
                    },
                  ]
                : []),
            ]}
          />
          {trust.trustPolicy && (
            <div className="flex flex-col gap-1">
              <span className="text-sm font-medium text-muted-foreground">
                Role trust policy
              </span>
              <CopyTextarea
                value={trust.trustPolicy}
                label="trust policy"
                code
              />
            </div>
          )}
          <p className="text-sm text-muted-foreground">
            Broods sends this id every time it assumes your role and assigns it
            per account, so no other Broods account can use the role.
          </p>
        </>
      )}
    </div>
  );
}

function MachineConnectionStatus({
  name,
}: {
  name: string;
}): React.JSX.Element {
  const connection = useMachineConnection(name);
  const now = useNow();
  const state =
    connection === undefined ? undefined : machineState(connection, now);

  return (
    <div className="flex flex-col gap-2">
      {state && (
        <div className="flex items-center gap-2 text-sm">
          <StatusDot tone={MACHINE_TONE[state]} />
          <span className="text-foreground">{MACHINE_STATE_LABEL[state]}</span>
          {connection?.hostname && (
            <span className="text-muted-foreground">{connection.hostname}</span>
          )}
        </div>
      )}
      <code className="rounded-md border border-border bg-muted/40 px-2 py-1.5 font-mono text-mono text-foreground">
        {machineStartCommand(name, connection)}
      </code>
      <p className="text-sm text-muted-foreground">
        {isRegisteredMachine(connection)
          ? "Run it on that computer if its service stopped; broods machine status there shows more."
          : "Run it on that computer."}{" "}
        Internet and persistence don&apos;t apply.
      </p>
    </div>
  );
}

function storageKeyRefs(auth: Record<string, unknown>): string {
  const refs = STORAGE_KEY_FIELDS.map((field) => auth[field]).filter(
    (value): value is string => typeof value === "string",
  );

  return refs.length > 0 ? ` with ${refs.join(", ")}` : "";
}

// `undefined` removes the key: these objects are persisted, where it would stay as a real key.
function mergeDropping(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }

  return next;
}

function ResourceNameFields({
  editName,
  setEditName,
  locked,
  onSaveName,
  resourceId,
  resourceIdLabel,
  resourceIdPlaceholder,
  onResourceIdChange,
}: {
  editName: string;
  setEditName: (name: string) => void;
  locked: boolean;
  onSaveName: () => void;
  resourceId: string;
  resourceIdLabel: string;
  resourceIdPlaceholder: string;
  onResourceIdChange: (resourceId: string | undefined) => void;
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-3">
      <CodeSetRow locked={locked} className="flex flex-col gap-1.5">
        <SectionHeader locked={locked}>Name</SectionHeader>
        <Input
          value={editName}
          onChange={(event) => setEditName(event.target.value)}
          disabled={locked}
          className="h-8"
          onBlur={onSaveName}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing)
              onSaveName();
          }}
        />
      </CodeSetRow>
      <TextField
        label={resourceIdLabel}
        value={resourceId}
        placeholder={resourceIdPlaceholder}
        onCommit={(value) => onResourceIdChange(value || undefined)}
      />
    </div>
  );
}

function SelectField({
  label,
  value,
  onValueChange,
  options,
  locked = false,
}: {
  label: string;
  value: string;
  onValueChange: (value: string) => void;
  options: Array<{ value: string; label: string }>;
  locked?: boolean;
}): React.JSX.Element {
  return (
    <CodeSetRow
      locked={locked}
      className="flex items-center justify-between gap-3"
    >
      <span className="flex items-center gap-1 text-sm font-medium text-foreground">
        {label}
        {locked && <CodeSetLock />}
      </span>
      <Select
        items={options}
        value={value}
        disabled={locked}
        onValueChange={(next) => {
          if (next !== null) {
            onValueChange(next);
          }
        }}
      >
        <SelectTrigger
          size="sm"
          className={`w-52 ${locked ? "cursor-not-allowed" : "cursor-pointer"}`}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </CodeSetRow>
  );
}

function TextField({
  label,
  value,
  placeholder,
  locked = false,
  onCommit,
}: {
  label: string;
  value: string;
  placeholder?: string;
  locked?: boolean;
  onCommit: (value: string) => void;
}): React.JSX.Element {
  return (
    <CodeSetRow locked={locked} className="flex flex-col gap-1">
      <label className="flex items-center gap-1 text-sm font-medium text-muted-foreground">
        {label}
        {locked && <CodeSetLock />}
      </label>
      <Input
        defaultValue={value}
        placeholder={placeholder}
        disabled={locked}
        className="h-8 font-mono"
        onBlur={(event) => {
          const next = event.currentTarget.value.trim();
          if (next !== value) onCommit(next);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing)
            event.currentTarget.blur();
        }}
      />
    </CodeSetRow>
  );
}
