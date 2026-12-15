"use client";

import { AutoSaveField } from "@/app/components/AutoSaveField";
import { Private } from "@/app/components/Private";
import { Section } from "@/app/components/Section";
import {
  CopyValue,
  SettingRow,
  SettingRows,
} from "@/app/components/SettingRow";
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@/app/components/ui/avatar";
import { Badge } from "@/app/components/ui/badge";
import { Button } from "@/app/components/ui/button";
import { Separator } from "@/app/components/ui/separator";
import { useOpenBilling } from "@/app/hooks/useOrgSeats";
import { useStreamerMode } from "@/app/hooks/useStreamerMode";
import { PLAN_CONFIGS, PRO_OFFER } from "@/app/lib/pricing";
import { api } from "@broods/convex/_generated/api";
import { useSession } from "@/app/lib/session";
import { useMutation, useQuery } from "convex/react";
import { ArrowRight, Monitor, Moon, Sun } from "lucide-react";
import { useTheme } from "next-themes";

const HANDLE_REGEX = /^[a-z0-9_-]{3,32}$/;

const THEMES = [
  { value: "light", label: "Light", Icon: Sun },
  { value: "dark", label: "Dark", Icon: Moon },
  { value: "system", label: "System", Icon: Monitor },
];

export function AccountPanel(): React.JSX.Element {
  const { theme, setTheme } = useTheme();
  const [streamer, setStreamer] = useStreamerMode();
  const { user: authUser } = useSession();

  const currentUser = useQuery(api.user.getCurrent);
  const updateProfile = useMutation(
    api.user.updateProfile,
  ).withOptimisticUpdate((localStore, args) => {
    const existing = localStore.getQuery(api.user.getCurrent, {});
    if (!existing) {
      return;
    }

    localStore.setQuery(
      api.user.getCurrent,
      {},
      {
        ...existing,
        name: args.name,
        accountHandle: args.accountHandle,
      },
    );
  });

  const authFirstName = authUser?.firstName ?? "";
  const authLastName = authUser?.lastName ?? "";
  const claimName =
    (`${authFirstName} ${authLastName}`.trim() || authUser?.email) ?? "User";
  const claimEmail = authUser?.email ?? "Not available";
  const claimAvatar = authUser?.profilePictureUrl ?? null;

  const savedName = currentUser?.name ?? claimName;
  const savedHandle = currentUser?.accountHandle ?? "";
  const name = savedName;
  const avatarUrl = currentUser?.avatarUrl ?? claimAvatar;
  const accountId = currentUser?._id ?? authUser?.id ?? "";
  const email = currentUser?.email ?? claimEmail;

  if (currentUser === undefined) {
    return (
      <div className="flex h-40 items-center justify-center">
        <p className="text-sm text-muted-foreground">Loading…</p>
      </div>
    );
  }

  return (
    <div className="grid gap-8">
      <Section title="Profile">
        <SettingRows>
          <AutoSaveField
            id="account-display-name"
            label="Display name"
            value={savedName}
            isPrivate={true}
            placeholder="Your display name"
            validate={(next) => (next ? null : "Display name is required.")}
            onSave={(next) =>
              updateProfile({
                name: next,
                accountHandle: savedHandle || undefined,
              })
            }
          />
          <AutoSaveField
            id="account-handle"
            label="Account handle"
            value={savedHandle}
            isPrivate={true}
            placeholder="your_handle"
            normalize={(next) => next.trim().toLowerCase()}
            validate={(next) =>
              next && !HANDLE_REGEX.test(next)
                ? "Use 3-32 chars: lowercase letters, numbers, '_' or '-'."
                : null
            }
            onSave={(next) =>
              updateProfile({
                name: savedName,
                accountHandle: next || undefined,
              })
            }
          />
          <SettingRow label="Photo">
            <Avatar className="size-10" data-private="">
              {avatarUrl && (
                <AvatarImage src={avatarUrl} alt={name || "User"} />
              )}
              <AvatarFallback className="text-sm font-semibold">
                {(name || "U")
                  .split(" ")
                  .map((part) => part[0])
                  .slice(0, 2)
                  .join("")
                  .toUpperCase()}
              </AvatarFallback>
            </Avatar>
          </SettingRow>
          <SettingRow label="Email">
            <span className="pl-3">
              <Private>{email}</Private>
            </span>
          </SettingRow>
          <SettingRow label="Account ID">
            <CopyValue value={accountId} label="account ID" />
          </SettingRow>
        </SettingRows>
      </Section>

      <OwnedOrgsBilling />

      <Separator />

      <Section title="Preferences">
        <SettingRows>
          <SettingRow label="Theme">
            <div className="flex items-center gap-2">
              {THEMES.map(({ value, label, Icon }) => (
                <Button
                  key={value}
                  size="sm"
                  className="cursor-pointer"
                  variant={theme === value ? "default" : "outline"}
                  aria-pressed={theme === value}
                  onClick={() => setTheme(value)}
                >
                  <Icon className="size-4 mr-1" />
                  {label}
                </Button>
              ))}
            </div>
          </SettingRow>
          <SettingRow
            label="Streamer mode"
            note={
              <span className="text-sm text-muted-foreground">
                Blurs names, emails and revealed content in this browser.
              </span>
            }
          >
            <div className="flex items-center gap-2">
              {[false, true].map((on) => (
                <Button
                  key={String(on)}
                  size="sm"
                  className="cursor-pointer"
                  variant={streamer === on ? "default" : "outline"}
                  aria-pressed={streamer === on}
                  onClick={() => setStreamer(on)}
                >
                  {on ? "On" : "Off"}
                </Button>
              ))}
            </div>
          </SettingRow>
        </SettingRows>
      </Section>
    </div>
  );
}

// A self-hosted install has no plans, so no enforced budget.
function OwnedOrgsBilling(): React.JSX.Element | null {
  const owned = useQuery(api.stripe.listOwnedOrgs, {});
  const budget = useQuery(api.account.budget.getForActiveOrg, {});
  const openBilling = useOpenBilling();
  if (!owned || budget?.enforced !== true) return null;

  return (
    <>
      <Separator />
      <Section
        title="Billing"
        description={`Your plan covers every organization you own. ${PRO_OFFER} You own:`}
      >
        <div className="divide-y divide-border">
          {owned.length === 0 && (
            <p className="py-3 text-sm text-muted-foreground">
              No organization yet.
            </p>
          )}
          {owned.map((org) => (
            <div
              key={org.orgId}
              className="grid grid-cols-3 items-center gap-4 py-3"
            >
              <span className="truncate text-sm text-foreground">
                {org.name}
              </span>
              <Badge
                variant={org.plan === "pro" ? "success" : "secondary"}
                className="justify-self-start"
              >
                {PLAN_CONFIGS[org.plan].label}
              </Badge>
              <Button
                size="xs"
                variant="ghost"
                className="cursor-pointer justify-self-end"
                onClick={() => void openBilling(org.orgId)}
              >
                Billing
                <ArrowRight data-icon="inline-end" />
              </Button>
            </div>
          ))}
        </div>
      </Section>
    </>
  );
}
