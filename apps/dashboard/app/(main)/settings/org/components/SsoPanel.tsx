"use client";

// Needs `members:write`: self-hosted adds its own connections, managed opens the WorkOS portal.

import { CopyButton } from "@/app/components/CopyButton";
import { DeleteConfirmDialog } from "@/app/components/DeleteConfirmDialog";
import { NoPermission } from "@/app/components/EmptyState";
import { IconTooltip } from "@/app/components/IconTooltip";
import { SecretInput } from "@/app/components/SecretInput";
import { Section } from "@/app/components/Section";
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
import { Separator } from "@/app/components/ui/separator";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/app/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/app/components/ui/tabs";
import { Textarea } from "@/app/components/ui/textarea";
import { useSubmit } from "@/app/hooks/useSubmit";
import { api } from "@broods/convex/_generated/api";
import type { Doc, Id } from "@broods/convex/_generated/dataModel";
import { useAction, useMutation, useQuery } from "convex/react";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { ArrowUpRight, Plus, Trash2 } from "lucide-react";
import { useState } from "react";

const ROLE_ITEMS = [
  { value: "member", label: "Member" },
  { value: "admin", label: "Admin" },
] as const;

const PORTALS = [
  { intent: "sso", label: "Single sign-on" },
  { intent: "dsync", label: "Directory sync" },
  { intent: "domain_verification", label: "Domain verification" },
] as const;

const FIELDS = {
  oidc: [
    { name: "issuer", label: "Issuer", placeholder: "https://idp.example.com" },
    { name: "clientId", label: "Client ID" },
    { name: "clientSecret", label: "Client secret", kind: "secret" },
    {
      name: "discoveryUrl",
      label: "Discovery URL",
      placeholder: "issuer/.well-known/openid-configuration",
      optional: true,
    },
    {
      name: "groupsClaim",
      label: "Groups claim",
      placeholder: "groups",
      optional: true,
    },
  ],
  saml: [
    { name: "entityId", label: "IdP entity ID" },
    {
      name: "ssoUrl",
      label: "SSO URL",
      placeholder: "https://idp.example.com/sso/saml",
    },
    {
      name: "certificate",
      label: "Certificate",
      placeholder: "-----BEGIN CERTIFICATE-----",
      kind: "code",
    },
    {
      name: "groupsAttribute",
      label: "Groups attribute",
      placeholder: "groups",
      optional: true,
    },
  ],
} as const;

type Settings = FunctionReturnType<typeof api.sso.settings.get>;
type Connection = Settings["connections"][number];
type GroupRule = Settings["groupRules"][number];
type Role = Settings["defaultRole"];
type ConnectionType = Connection["type"];
type ConnectionInput = FunctionArgs<
  typeof api.sso.settings.addConnection
>["connection"];
type FieldName = (typeof FIELDS)[ConnectionType][number]["name"];
type SettingsPatch = Omit<
  FunctionArgs<typeof api.sso.settings.update>,
  "orgId"
>;

interface Props {
  org: Doc<"orgs">;
}

export function SsoPanel({ org }: Props): React.JSX.Element {
  const held = useQuery(api.access.viewerPermissions, {});
  const allowed = held?.includes("members:write") ?? false;
  const settings = useQuery(
    api.sso.settings.get,
    allowed ? { orgId: org._id } : "skip",
  );
  const orgs = useQuery(api.dashboardReads.orgs, {});
  const update = useMutation(api.sso.settings.update).withOptimisticUpdate(
    (localStore, args) => {
      const current = localStore.getQuery(api.sso.settings.get, {
        orgId: args.orgId,
      });
      if (!current) return;
      localStore.setQuery(
        api.sso.settings.get,
        { orgId: args.orgId },
        {
          ...current,
          defaultRole: args.defaultRole ?? current.defaultRole,
          groupRules:
            args.groupRules?.map((rule) => ({
              ...rule,
              orgName:
                orgs?.find((entry) => entry._id === rule.orgId)?.name ?? "",
            })) ?? current.groupRules,
        },
      );
    },
  );
  const save = (patch: SettingsPatch): Promise<Settings> =>
    update({ orgId: org._id, ...patch });

  if (held === undefined || (allowed && settings === undefined)) {
    return <p className="text-xs text-muted-foreground">Loading…</p>;
  }
  if (!allowed || !settings) {
    return (
      <NoPermission permission="members.write" scope="this organization" />
    );
  }

  return (
    <div className="grid gap-8">
      {settings.provider === "self-host" ? (
        <Connections orgId={org._id} connections={settings.connections} />
      ) : (
        <Portal orgId={org._id} settings={settings} />
      )}
      <Separator />
      <Section
        title="Roles on first sign-in"
        description={
          settings.provider === "self-host"
            ? "Everyone joins this organization with the default role, plus every organization a rule names for their groups."
            : "Everyone who signs in through SSO joins this organization with the default role."
        }
      >
        <DefaultRole value={settings.defaultRole} onSave={save} />
        {settings.provider === "self-host" && (
          <GroupRules
            org={org}
            rules={settings.groupRules}
            orgs={orgs ?? []}
            onSave={save}
          />
        )}
      </Section>
    </div>
  );
}

function Connections({
  orgId,
  connections,
}: {
  orgId: Id<"orgs">;
  connections: Connection[];
}): React.JSX.Element {
  const remove = useMutation(
    api.sso.settings.removeConnection,
  ).withOptimisticUpdate((localStore, args) => {
    const current = localStore.getQuery(api.sso.settings.get, {
      orgId: args.orgId,
    });
    if (!current) return;
    localStore.setQuery(
      api.sso.settings.get,
      { orgId: args.orgId },
      {
        ...current,
        connections: current.connections.filter(
          (connection) => connection.id !== args.connectionId,
        ),
      },
    );
  });
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Connection | null>(null);
  const [isRemoving, setIsRemoving] = useState(false);

  async function handleRemove(): Promise<void> {
    if (!removing) return;
    setIsRemoving(true);
    try {
      await remove({ orgId: orgId, connectionId: removing.id });
      setRemoving(null);
    } finally {
      setIsRemoving(false);
    }
  }

  return (
    <Section
      title="Connections"
      description="One per email domain. The admin key still signs in if SSO breaks."
    >
      {connections.length === 0 ? (
        <p className="text-xs text-muted-foreground">No connections yet.</p>
      ) : (
        <Table regionLabel="SSO connections">
          <TableHeader>
            <TableRow>
              <TableHead>Domain</TableHead>
              <TableHead>Type</TableHead>
              <TableHead>Issuer</TableHead>
              <TableHead>Callback URL</TableHead>
              <TableHead>SP metadata</TableHead>
              <TableHead>
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {connections.map((connection) => (
              <TableRow key={connection.id}>
                <TableCell>
                  <span className="font-medium">{connection.domain}</span>
                </TableCell>
                <TableCell>{connection.type.toUpperCase()}</TableCell>
                <TableCell>
                  <span
                    title={connection.issuer}
                    className="block max-w-36 truncate font-mono text-muted-foreground"
                  >
                    {connection.issuer}
                  </span>
                </TableCell>
                <TableCell>
                  <CopyUrl
                    value={connection.callbackUrl}
                    label="callback URL"
                  />
                </TableCell>
                <TableCell>
                  {connection.metadataUrl ? (
                    <CopyUrl
                      value={connection.metadataUrl}
                      label="SP metadata URL"
                    />
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell className="text-right">
                  <IconTooltip label={`Remove ${connection.domain}`}>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      tone="muted-destructive"
                      className="cursor-pointer"
                      onClick={() => setRemoving(connection)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </IconTooltip>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <div>
        <Button
          size="sm"
          className="cursor-pointer"
          onClick={() => setAdding(true)}
        >
          <Plus className="size-4" />
          Add connection
        </Button>
      </div>
      {adding && (
        <AddConnectionDialog orgId={orgId} onClose={() => setAdding(false)} />
      )}
      {removing && (
        <DeleteConfirmDialog
          open={true}
          onOpenChange={(open) => !open && setRemoving(null)}
          resourceName={removing.domain}
          resourceType="SSO connection"
          verb="Remove"
          onConfirm={handleRemove}
          isDeleting={isRemoving}
        />
      )}
    </Section>
  );
}

function AddConnectionDialog({
  orgId,
  onClose,
}: {
  orgId: Id<"orgs">;
  onClose: () => void;
}): React.JSX.Element {
  const add = useMutation(api.sso.settings.addConnection);
  const [type, setType] = useState<ConnectionType>("oidc");
  const [domain, setDomain] = useState("");
  const [values, setValues] = useState<Partial<Record<FieldName, string>>>({});
  const { pending, error, run } = useSubmit();
  const ready =
    domain.trim() !== "" &&
    FIELDS[type].every(
      (field) =>
        "optional" in field || (values[field.name] ?? "").trim() !== "",
    );

  async function submit(): Promise<void> {
    if (!ready) return;
    const done = await run(() =>
      add({
        orgId: orgId,
        connection: connectionInput(type, domain.trim(), values),
      }),
    );
    if (done) onClose();
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Add connection</DialogTitle>
            <DialogDescription>
              People with an email on this domain sign in through your identity
              provider.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            <Tabs
              value={type}
              onValueChange={(next) =>
                setType(next === "saml" ? "saml" : "oidc")
              }
            >
              <TabsList className="w-full">
                <TabsTrigger value="oidc" className="cursor-pointer">
                  OIDC
                </TabsTrigger>
                <TabsTrigger value="saml" className="cursor-pointer">
                  SAML
                </TabsTrigger>
              </TabsList>
            </Tabs>
            <div className="grid gap-1">
              <Label htmlFor="sso-domain" variant="muted">
                Domain
              </Label>
              <Input
                id="sso-domain"
                value={domain}
                onChange={(event) => setDomain(event.target.value)}
                placeholder="example.com"
                autoComplete="off"
                spellCheck={false}
              />
            </div>
            {FIELDS[type].map((field) => {
              const id = `sso-${field.name}`;
              const value = values[field.name] ?? "";
              const placeholder =
                "placeholder" in field ? field.placeholder : undefined;
              const onChange = (next: string): void =>
                setValues({ ...values, [field.name]: next });

              return (
                <div key={field.name} className="grid gap-1">
                  <Label htmlFor={id} variant="muted">
                    {field.label}
                    {"optional" in field && " (optional)"}
                  </Label>
                  {"kind" in field && field.kind === "secret" ? (
                    <SecretInput
                      id={id}
                      noun={field.label.toLowerCase()}
                      value={value}
                      onChange={(event) => onChange(event.target.value)}
                    />
                  ) : "kind" in field && field.kind === "code" ? (
                    <Textarea
                      id={id}
                      variant="code"
                      rows={4}
                      value={value}
                      onChange={(event) => onChange(event.target.value)}
                      placeholder={placeholder}
                      spellCheck={false}
                    />
                  ) : (
                    <Input
                      id={id}
                      value={value}
                      onChange={(event) => onChange(event.target.value)}
                      placeholder={placeholder}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  )}
                </div>
              );
            })}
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
              type="submit"
              size="sm"
              className={
                pending || !ready ? "cursor-not-allowed" : "cursor-pointer"
              }
              disabled={pending || !ready}
            >
              {pending ? "Adding…" : "Add"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CopyUrl({
  value,
  label,
}: {
  value: string;
  label: string;
}): React.JSX.Element {
  return (
    <span className="flex items-center gap-1">
      <span title={value} className="max-w-40 truncate font-mono">
        {value}
      </span>
      <CopyButton value={value} label={label} />
    </span>
  );
}

function DefaultRole({
  value,
  onSave,
}: {
  value: Role;
  onSave: (patch: SettingsPatch) => Promise<Settings>;
}): React.JSX.Element {
  const { pending, error, run } = useSubmit();

  return (
    <div className="grid gap-1">
      <Label htmlFor="sso-default-role" variant="muted">
        Default role
      </Label>
      <Select
        items={ROLE_ITEMS}
        value={value}
        onValueChange={(next) =>
          next !== null && void run(() => onSave({ defaultRole: next }))
        }
      >
        <SelectTrigger
          id="sso-default-role"
          className={`w-44 ${pending ? "cursor-not-allowed" : "cursor-pointer"}`}
          disabled={pending}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {ROLE_ITEMS.map((item) => (
            <SelectItem
              key={item.value}
              value={item.value}
              className="cursor-pointer"
            >
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

function GroupRules({
  org,
  rules,
  orgs,
  onSave,
}: {
  org: Doc<"orgs">;
  rules: GroupRule[];
  orgs: Doc<"orgs">[];
  onSave: (patch: SettingsPatch) => Promise<Settings>;
}): React.JSX.Element {
  const [group, setGroup] = useState("");
  const [target, setTarget] = useState<string>(org._id);
  const [role, setRole] = useState<Role>("member");
  const { pending, error, run } = useSubmit();
  const orgItems = orgs.map((entry) => ({
    value: entry._id,
    label: entry.name,
  }));

  function saveRules(next: GroupRule[]): Promise<boolean> {
    return run(() =>
      onSave({
        groupRules: next.map((rule) => ({
          group: rule.group,
          orgId: rule.orgId,
          role: rule.role,
        })),
      }),
    );
  }

  function change(index: number, patch: Partial<GroupRule>): void {
    void saveRules(
      rules.map((rule, at) => (at === index ? { ...rule, ...patch } : rule)),
    );
  }

  async function addRule(): Promise<void> {
    const name = group.trim();
    if (!name) return;
    const orgName = orgs.find((entry) => entry._id === target)?.name ?? "";
    const saved = await saveRules([
      ...rules,
      { group: name, orgId: target, orgName: orgName, role: role },
    ]);
    if (saved) setGroup("");
  }

  return (
    <div className="grid gap-1">
      <Label variant="muted">Group rules</Label>
      <Table regionLabel="Group rules">
        <TableHeader>
          <TableRow>
            <TableHead>Group</TableHead>
            <TableHead>Organization</TableHead>
            <TableHead>Role</TableHead>
            <TableHead>
              <span className="sr-only">Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rules.map((rule, index) => (
            <TableRow key={`${rule.group}:${rule.orgId}`}>
              <TableCell>
                <span className="font-mono">{rule.group}</span>
              </TableCell>
              <TableCell>
                <OrgSelect
                  items={orgItems}
                  value={rule.orgId}
                  label={`Organization for ${rule.group}`}
                  disabled={pending}
                  onChange={(orgId) => change(index, { orgId: orgId })}
                />
              </TableCell>
              <TableCell>
                <RoleSelect
                  value={rule.role}
                  label={`Role for ${rule.group}`}
                  disabled={pending}
                  onChange={(next) => change(index, { role: next })}
                />
              </TableCell>
              <TableCell className="text-right">
                <IconTooltip label={`Remove rule ${rule.group}`}>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    tone="muted-destructive"
                    className={
                      pending ? "cursor-not-allowed" : "cursor-pointer"
                    }
                    disabled={pending}
                    onClick={() =>
                      void saveRules(rules.filter((_, at) => at !== index))
                    }
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </IconTooltip>
              </TableCell>
            </TableRow>
          ))}
          <TableRow>
            <TableCell>
              <Input
                aria-label="New rule group"
                value={group}
                onChange={(event) => setGroup(event.target.value)}
                onKeyDown={(event) => event.key === "Enter" && void addRule()}
                placeholder="engineering"
                autoComplete="off"
                spellCheck={false}
                className="w-36"
              />
            </TableCell>
            <TableCell>
              <OrgSelect
                items={orgItems}
                value={target}
                label="New rule organization"
                disabled={pending}
                onChange={setTarget}
              />
            </TableCell>
            <TableCell>
              <RoleSelect
                value={role}
                label="New rule role"
                disabled={pending}
                onChange={setRole}
              />
            </TableCell>
            <TableCell className="text-right">
              <Button
                variant="outline"
                size="xs"
                tone="muted"
                className={
                  pending || !group.trim()
                    ? "cursor-not-allowed"
                    : "cursor-pointer"
                }
                disabled={pending || !group.trim()}
                onClick={() => void addRule()}
              >
                Add rule
              </Button>
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

function OrgSelect({
  items,
  value,
  label,
  disabled,
  onChange,
}: {
  items: { value: string; label: string }[];
  value: string;
  label: string;
  disabled: boolean;
  onChange: (orgId: string) => void;
}): React.JSX.Element {
  return (
    <Select
      items={items}
      value={value}
      onValueChange={(next) => next !== null && onChange(next)}
    >
      <SelectTrigger
        aria-label={label}
        className={`w-40 ${disabled ? "cursor-not-allowed" : "cursor-pointer"}`}
        disabled={disabled}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {items.map((item) => (
          <SelectItem
            key={item.value}
            value={item.value}
            className="cursor-pointer"
          >
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Portal({
  orgId,
  settings,
}: {
  orgId: Id<"orgs">;
  settings: Settings;
}): React.JSX.Element {
  const portalLink = useAction(api.sso.workos.portalLink);
  const { pending, error, run } = useSubmit();

  function open(intent: (typeof PORTALS)[number]["intent"]): void {
    void run(async () => {
      const { url } = await portalLink({ orgId: orgId, intent: intent });
      window.open(url, "_blank", "noopener");
    });
  }

  return (
    <Section
      title="Single sign-on"
      description="Set up your identity provider, directory and domains in the WorkOS portal."
    >
      <div className="flex flex-wrap gap-2">
        {PORTALS.map((portal) => (
          <Button
            key={portal.intent}
            variant="outline"
            size="sm"
            className={pending ? "cursor-not-allowed" : "cursor-pointer"}
            disabled={pending}
            onClick={() => open(portal.intent)}
          >
            {portal.label}
            <ArrowUpRight data-icon="inline-end" />
          </Button>
        ))}
      </div>
      {settings.workosOrganizationId && (
        <p className="text-xs text-muted-foreground">
          WorkOS organization{" "}
          <code className="font-mono">{settings.workosOrganizationId}</code>
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </Section>
  );
}

function RoleSelect({
  value,
  label,
  disabled,
  onChange,
}: {
  value: Role;
  label: string;
  disabled: boolean;
  onChange: (role: Role) => void;
}): React.JSX.Element {
  return (
    <Select
      items={ROLE_ITEMS}
      value={value}
      onValueChange={(next) => next !== null && onChange(next)}
    >
      <SelectTrigger
        aria-label={label}
        className={`w-28 ${disabled ? "cursor-not-allowed" : "cursor-pointer"}`}
        disabled={disabled}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {ROLE_ITEMS.map((item) => (
          <SelectItem
            key={item.value}
            value={item.value}
            className="cursor-pointer"
          >
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function connectionInput(
  type: ConnectionType,
  domain: string,
  values: Partial<Record<FieldName, string>>,
): ConnectionInput {
  const read = (name: FieldName): string => values[name]?.trim() ?? "";
  const optional = (name: FieldName): string | undefined =>
    read(name) || undefined;
  if (type === "oidc") {
    return {
      type: "oidc",
      domain: domain,
      issuer: read("issuer"),
      clientId: read("clientId"),
      clientSecret: values.clientSecret ?? "",
      discoveryUrl: optional("discoveryUrl"),
      groupsClaim: optional("groupsClaim"),
    };
  }

  return {
    type: "saml",
    domain: domain,
    entityId: read("entityId"),
    ssoUrl: read("ssoUrl"),
    certificate: read("certificate"),
    groupsAttribute: optional("groupsAttribute"),
  };
}
