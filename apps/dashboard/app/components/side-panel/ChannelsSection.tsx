"use client";

import { DeleteConfirmDialog } from "@/app/components/DeleteConfirmDialog";
import { SecretInput } from "@/app/components/SecretInput";
import {
  CodeSetLock,
  CodeSetRow,
} from "@/app/components/side-panel/ConfigControls";
import { SectionHeader } from "@/app/components/side-panel/SectionHeader";
import { Button } from "@/app/components/ui/button";
import { Input } from "@/app/components/ui/input";
import {
  readAgentBranch,
  type FlatAgentConfig,
} from "@/app/lib/agentConfigCodec";
import { toErrorMessage } from "@/app/lib/errors";
import type { Doc } from "@broods/convex/_generated/dataModel";
import { Plus, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";

type FieldType = "text" | "secret" | "stringList";

type ChannelField = {
  key: string;
  label: string;
  type: FieldType;
  required?: boolean;
  placeholder?: string;
  /** Nested location in the channel config; defaults to `[key]`. */
  path?: string[];
};

type ChannelKind = { kind: string; label: string; fields: ChannelField[] };

type ChannelConfig = Record<string, unknown>;

// Mirrors the channel schemas in agent-config.ts, which are the source of truth.
const CHANNELS: ChannelKind[] = [
  {
    kind: "telegram",
    label: "Telegram",
    fields: [
      { key: "botToken", label: "Bot token", type: "secret", required: true },
      {
        key: "webhookSecret",
        label: "Webhook secret",
        type: "secret",
        required: true,
      },
      {
        key: "allowedChannelIds",
        label: "Allowed chat IDs",
        type: "stringList",
        placeholder: "123456789, *",
      },
      {
        key: "reactionEmoji",
        label: "Reaction emoji",
        type: "text",
        placeholder: "👀",
      },
      {
        key: "apiUrl",
        label: "API URL",
        type: "text",
        placeholder: "https://api.telegram.org",
      },
    ],
  },
  {
    kind: "gchat",
    label: "Google Chat",
    fields: [
      {
        key: "credentials",
        label: "Service account key (JSON)",
        type: "secret",
        required: true,
      },
      {
        key: "endpointUrl",
        label: "Endpoint URL audience",
        type: "text",
        placeholder: "The webhook URL, when the audience is the endpoint URL",
      },
      {
        key: "googleChatProjectNumber",
        label: "Project number audience",
        type: "text",
        placeholder: "123456789012",
      },
      {
        key: "workspaceAddOnServiceAccountEmail",
        label: "Add-on service account",
        type: "text",
        placeholder: "service-123@gcp-sa-gsuiteaddons.iam.gserviceaccount.com",
      },
      {
        key: "allowedChannelIds",
        label: "Allowed spaces",
        type: "stringList",
        placeholder: "spaces/AAAA, *",
      },
    ],
  },
  {
    kind: "gmail",
    label: "Gmail",
    fields: [
      { key: "mailbox", label: "Mailbox", type: "text", required: true },
      {
        key: "clientId",
        label: "OAuth client ID",
        type: "text",
        required: true,
      },
      {
        key: "clientSecret",
        label: "OAuth client secret",
        type: "secret",
        required: true,
      },
      {
        key: "refreshToken",
        label: "Refresh token",
        type: "secret",
        required: true,
      },
      {
        key: "topicName",
        label: "Watch topic",
        type: "text",
        required: true,
        placeholder: "projects/my-project/topics/gmail",
      },
      {
        key: "subscription",
        label: "Push subscription",
        type: "text",
        required: true,
        placeholder: "projects/my-project/subscriptions/gmail-push",
      },
      {
        key: "serviceAccountEmail",
        label: "Push service account",
        type: "text",
        required: true,
        placeholder: "gmail-push@my-project.iam.gserviceaccount.com",
      },
      {
        key: "audience",
        label: "Push audience",
        type: "text",
        placeholder: "Defaults to the webhook URL",
      },
      {
        key: "allowedChannelIds",
        label: "Allowed mailboxes",
        type: "stringList",
        placeholder: "agent@example.com, *",
      },
      {
        key: "allowedUserIds",
        label: "Allowed senders",
        type: "stringList",
        required: true,
        placeholder: "boss@example.com, *",
      },
    ],
  },
  {
    kind: "github",
    label: "GitHub",
    fields: [
      {
        key: "webhookSecret",
        label: "Webhook secret",
        type: "secret",
        required: true,
      },
      { key: "appId", label: "App ID", type: "text", required: true },
      {
        key: "privateKey",
        label: "Private key",
        type: "secret",
        required: true,
      },
      {
        key: "allowedChannelIds",
        label: "Allowed repos",
        type: "stringList",
        placeholder: "owner/repo, *",
      },
      {
        key: "apiUrl",
        label: "API URL",
        type: "text",
        placeholder: "https://api.github.com",
      },
      {
        key: "botUserName",
        label: "Bot username (for @-mention gating)",
        type: "text",
        placeholder: "my-bot",
      },
      {
        key: "botUserId",
        label: "Bot user ID",
        type: "text",
        placeholder: "Auto-detected if omitted",
      },
    ],
  },
  {
    kind: "linear",
    label: "Linear",
    fields: [
      { key: "apiKey", label: "API key", type: "secret", required: true },
      {
        key: "webhookSecret",
        label: "Webhook signing secret",
        type: "secret",
        required: true,
      },
      {
        key: "userName",
        label: "Display name (for @-mention gating)",
        type: "text",
        required: true,
        placeholder: "acme-agent",
      },
      {
        key: "allowedChannelIds",
        label: "Allowed team keys",
        type: "stringList",
        placeholder: "ENG, *",
      },
    ],
  },
  {
    kind: "notion",
    label: "Notion",
    fields: [
      {
        key: "token",
        label: "Integration token",
        type: "secret",
        required: true,
      },
      {
        key: "verificationToken",
        label: "Webhook verification token",
        type: "secret",
        placeholder: "Logged by the first handshake",
      },
      {
        key: "userName",
        label: "Name (for @-mention gating)",
        type: "text",
        placeholder: "notion-bot",
      },
      {
        key: "mentionMode",
        label: "Answer to",
        type: "text",
        placeholder: "mention, all-comments or keyword",
      },
      {
        key: "keywords",
        label: "Keywords (keyword mode)",
        type: "stringList",
        placeholder: "help, support",
      },
      {
        key: "allowedChannelIds",
        label: "Allowed page IDs",
        type: "stringList",
        placeholder: "Page ID, *",
      },
    ],
  },
  {
    kind: "slack",
    label: "Slack",
    fields: [
      { key: "botToken", label: "Bot token", type: "secret", required: true },
      {
        key: "signingSecret",
        label: "Signing secret",
        type: "secret",
        required: true,
      },
      {
        key: "allowedChannelIds",
        label: "Allowed channel IDs",
        type: "stringList",
        placeholder: "C123, …",
      },
      {
        key: "reactionEmoji",
        label: "Reaction emoji",
        type: "text",
        placeholder: "eyes",
      },
      {
        key: "apiUrl",
        label: "API URL",
        type: "text",
        placeholder: "https://slack.com/api/",
      },
    ],
  },
  {
    kind: "discord",
    label: "Discord",
    fields: [
      { key: "botToken", label: "Bot token", type: "secret", required: true },
      { key: "publicKey", label: "Public key", type: "text", required: true },
      {
        key: "botUserId",
        label: "Bot user ID (answer only when mentioned)",
        type: "text",
        placeholder: "Answers every message if left empty",
      },
      {
        key: "mentionRoleIds",
        label: "Roles that count as a mention",
        type: "stringList",
        placeholder: "123, …",
      },
      {
        key: "allowedChannelIds",
        label: "Allowed channel IDs",
        type: "stringList",
        placeholder: "123, *",
      },
      {
        key: "apiUrl",
        label: "API URL",
        type: "text",
        placeholder: "https://discord.com/api/v10",
      },
    ],
  },
  {
    kind: "pancake",
    label: "Pancake",
    fields: [
      { key: "pageId", label: "Page ID", type: "text", required: true },
      {
        key: "pageAccessToken",
        label: "Page access token",
        type: "secret",
        required: true,
      },
      { key: "senderId", label: "Sender ID", type: "text" },
    ],
  },
  {
    kind: "teams",
    label: "Microsoft Teams",
    fields: [
      { key: "appId", label: "App ID", type: "text", required: true },
      {
        key: "appPassword",
        label: "Client secret",
        type: "secret",
        required: true,
      },
      {
        key: "appTenantId",
        label: "Tenant ID",
        type: "text",
        placeholder: "Required unless the app type is MultiTenant",
      },
      {
        key: "appType",
        label: "App type",
        type: "text",
        placeholder: "SingleTenant or MultiTenant",
      },
      {
        key: "allowedChannelIds",
        label: "Allowed channel IDs",
        type: "stringList",
        placeholder: "19:abc@thread.tacv2, *",
      },
      {
        key: "apiUrl",
        label: "Service URL",
        type: "text",
        placeholder: "https://smba.trafficmanager.net/teams",
      },
    ],
  },
  {
    kind: "twilio",
    label: "Twilio SMS",
    fields: [
      {
        key: "accountSid",
        label: "Account SID",
        type: "text",
        required: true,
      },
      {
        key: "authToken",
        label: "Auth token",
        type: "secret",
        required: true,
      },
      {
        key: "phoneNumber",
        label: "Phone number",
        type: "text",
        placeholder: "+15551234567",
      },
      {
        key: "messagingServiceSid",
        label: "Messaging Service SID",
        type: "text",
        placeholder: "MG…",
      },
      {
        key: "allowedUserIds",
        label: "Allowed phone numbers",
        type: "stringList",
        placeholder: "+15551234567, *",
      },
      {
        key: "webhookUrl",
        label: "Signed webhook URL",
        type: "text",
        placeholder: "Only when Twilio calls a URL other than the broods one",
      },
    ],
  },
  {
    kind: "zalo",
    label: "Zalo",
    fields: [
      { key: "botToken", label: "Bot token", type: "secret", required: true },
      {
        key: "webhookSecret",
        label: "Webhook secret (8-256 chars)",
        type: "secret",
        required: true,
      },
      {
        key: "allowedUserIds",
        label: "Allowed user IDs",
        type: "stringList",
        placeholder: "123456789, …",
      },
    ],
  },
  {
    kind: "instagram",
    label: "Instagram",
    fields: [
      {
        key: "accessToken",
        label: "Access token",
        type: "secret",
        required: true,
      },
      {
        key: "accountId",
        label: "Instagram account ID",
        type: "text",
        required: true,
      },
      { key: "appSecret", label: "App secret", type: "secret", required: true },
      {
        key: "verifyToken",
        label: "Verify token",
        type: "secret",
        required: true,
      },
      {
        key: "allowedChannelIds",
        label: "Allowed chat IDs (IGSID)",
        type: "stringList",
        placeholder: "123456789, *",
      },
      {
        key: "allowedUserIds",
        label: "Allowed user IDs (IGSID)",
        type: "stringList",
        placeholder: "123456789, …",
      },
      {
        key: "apiVersion",
        label: "API version",
        type: "text",
        placeholder: "v26.0",
      },
    ],
  },
  {
    kind: "messenger",
    label: "Messenger",
    fields: [
      {
        key: "pageAccessToken",
        label: "Page access token",
        type: "secret",
        required: true,
      },
      { key: "appSecret", label: "App secret", type: "secret", required: true },
      {
        key: "verifyToken",
        label: "Verify token",
        type: "secret",
        required: true,
      },
      {
        key: "allowedChannelIds",
        label: "Allowed chat IDs (PSID)",
        type: "stringList",
        placeholder: "123456789, *",
      },
      {
        key: "allowedUserIds",
        label: "Allowed user IDs (PSID)",
        type: "stringList",
        placeholder: "123456789, …",
      },
      {
        key: "apiVersion",
        label: "API version",
        type: "text",
        placeholder: "v21.0",
      },
    ],
  },
  {
    kind: "whatsapp",
    label: "WhatsApp",
    fields: [
      {
        key: "phoneNumberId",
        label: "Phone number ID",
        type: "text",
        required: true,
      },
      {
        key: "accessToken",
        label: "Access token",
        type: "secret",
        required: true,
      },
      {
        key: "appSecret",
        label: "App secret",
        type: "secret",
        required: true,
      },
      {
        key: "verifyToken",
        label: "Verify token",
        type: "secret",
        required: true,
      },
      {
        key: "allowedUserIds",
        label: "Allowed WhatsApp IDs",
        type: "stringList",
        placeholder: "15551234567, …",
      },
      {
        key: "apiUrl",
        label: "API URL",
        type: "text",
        placeholder: "https://graph.facebook.com",
      },
    ],
  },
];

/** `locked`: a code-managed agent, whose deploy writes its channels. */
export function ChannelsSection({
  agentConfig,
  locked,
  onUpdateChannel,
}: {
  agentConfig: Doc<"agentConfigs"> | null | undefined;
  locked: boolean;
  onUpdateChannel: (
    kind: string,
    config: ChannelConfig | null,
  ) => Promise<void>;
}): React.JSX.Element {
  const channels = useMemo(
    () =>
      readAgentBranch<Record<string, ChannelConfig>>(
        agentConfig as FlatAgentConfig | undefined,
        "channels",
      ),
    [agentConfig],
  );

  const configured = CHANNELS.filter((c) => channels[c.kind] !== undefined);
  const available = CHANNELS.filter((c) => channels[c.kind] === undefined);

  const [deletingChannel, setDeletingChannel] = useState<ChannelKind | null>(
    null,
  );
  const [isDeletingChannel, setIsDeletingChannel] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  function save(kind: string, config: ChannelConfig): void {
    setSaveError(null);
    onUpdateChannel(kind, config).catch((err: unknown): void => {
      setSaveError(toErrorMessage(err));
    });
  }

  function commitField(kind: string, field: ChannelField, raw: string): void {
    const current = (channels[kind] as ChannelConfig | undefined) ?? {};
    const next = writeAt(
      current,
      field.path ?? [field.key],
      parseFieldValue(field.type, raw),
    );
    save(kind, next);
  }

  async function handleDeleteChannel(): Promise<void> {
    if (!deletingChannel) return;
    setIsDeletingChannel(true);
    try {
      await onUpdateChannel(deletingChannel.kind, null);
      setDeletingChannel(null);
    } finally {
      setIsDeletingChannel(false);
    }
  }

  return (
    <>
      <div className="flex flex-col gap-3">
        <SectionHeader>Channels</SectionHeader>
        <p className="text-sm text-muted-foreground">
          Inbound triggers the agent replies on. Secrets accept{" "}
          <code className="rounded bg-muted px-1">${"{ENV}"}</code>{" "}
          placeholders.
        </p>

        {configured.map((channel) => (
          <div
            key={channel.kind}
            className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3"
          >
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium text-foreground">
                {channel.label}
              </span>
              {!locked && (
                <button
                  className="flex cursor-pointer items-center gap-1 text-sm text-muted-foreground hover:text-destructive"
                  onClick={() => setDeletingChannel(channel)}
                  title={`Remove ${channel.label}`}
                >
                  <Trash2 className="size-3.5" />
                  Remove
                </button>
              )}
            </div>
            {channel.fields.map((field) => {
              const stored = formatFieldValue(
                field.type,
                readAt(
                  (channels[channel.kind] as ChannelConfig) ?? {},
                  field.path ?? [field.key],
                ),
              );

              return (
                <CodeSetRow
                  key={field.key}
                  locked={locked}
                  className="flex flex-col gap-1"
                >
                  <span className="flex items-center gap-1 text-sm font-medium text-muted-foreground">
                    <span>
                      {field.label}
                      {field.required && (
                        <span className="text-destructive"> *</span>
                      )}
                    </span>
                    {locked && <CodeSetLock />}
                  </span>
                  {field.type === "secret" ? (
                    <SecretInput
                      noun={field.label.toLowerCase()}
                      aria-label={field.label}
                      defaultValue={stored}
                      key={stored}
                      disabled={locked}
                      placeholder={
                        field.placeholder ?? "${ENV_NAME} or literal"
                      }
                      className="h-8 flex-1 font-mono"
                      onBlur={(e) =>
                        commitField(channel.kind, field, e.target.value)
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing)
                          commitField(
                            channel.kind,
                            field,
                            e.currentTarget.value,
                          );
                      }}
                    />
                  ) : (
                    <Input
                      aria-label={field.label}
                      defaultValue={stored}
                      key={stored}
                      disabled={locked}
                      placeholder={field.placeholder}
                      className="h-8"
                      onBlur={(e) =>
                        commitField(channel.kind, field, e.target.value)
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing)
                          commitField(
                            channel.kind,
                            field,
                            (e.target as HTMLInputElement).value,
                          );
                      }}
                    />
                  )}
                </CodeSetRow>
              );
            })}
          </div>
        ))}

        {available.length > 0 && !locked && (
          <div className="flex flex-wrap gap-1.5">
            {available.map((channel) => (
              <Button
                key={channel.kind}
                size="sm"
                variant="outline"
                className="h-8 cursor-pointer"
                onClick={() => save(channel.kind, {})}
              >
                <Plus className="size-3" />
                {channel.label}
              </Button>
            ))}
          </div>
        )}
        {saveError && (
          <p role="alert" className="text-sm text-destructive">
            {saveError}
          </p>
        )}
      </div>

      {deletingChannel && (
        <DeleteConfirmDialog
          open={deletingChannel !== null}
          onOpenChange={(open) => {
            if (!open) setDeletingChannel(null);
          }}
          resourceName={deletingChannel.kind}
          resourceType="channel"
          critical={false}
          onConfirm={handleDeleteChannel}
          isDeleting={isDeletingChannel}
        />
      )}
    </>
  );
}

function formatFieldValue(type: FieldType, value: unknown): string {
  if (type === "stringList" && Array.isArray(value)) {
    return value
      .filter((entry): entry is string => typeof entry === "string")
      .join(", ");
  }

  if (typeof value === "number") return String(value);

  return typeof value === "string" ? value : "";
}

function parseFieldValue(type: FieldType, raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (type === "stringList") {
    return trimmed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  return trimmed;
}

function readAt(config: ChannelConfig, path: string[]): unknown {
  return path.reduce<unknown>(
    (cursor, key) => (cursor as ChannelConfig | undefined)?.[key],
    config,
  );
}

/** `undefined` deletes the value and prunes the branches it leaves empty. */
function writeAt(
  config: ChannelConfig,
  path: string[],
  value: unknown,
): ChannelConfig {
  const [head, ...rest] = path;
  const next = { ...config };
  if (rest.length === 0) {
    if (value === undefined) delete next[head];
    else next[head] = value;

    return next;
  }
  const child = writeAt((next[head] as ChannelConfig) ?? {}, rest, value);
  if (Object.keys(child).length === 0) delete next[head];
  else next[head] = child;

  return next;
}
