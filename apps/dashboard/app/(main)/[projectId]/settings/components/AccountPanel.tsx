"use client";

import { Private } from "@/app/components/Private";
import { Section } from "@/app/components/Section";
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@/app/components/ui/avatar";
import { Badge } from "@/app/components/ui/badge";
import { Button } from "@/app/components/ui/button";
import { Input } from "@/app/components/ui/input";
import { Label } from "@/app/components/ui/label";
import { Separator } from "@/app/components/ui/separator";
import { useOpenBilling } from "@/app/hooks/useOrgSeats";
import { useStreamerMode } from "@/app/hooks/useStreamerMode";
import { toErrorMessage } from "@/app/lib/errors";
import { PLAN_CONFIGS, PRO_OFFER } from "@/app/lib/pricing";
import { cn } from "@/app/lib/utils";
import { api } from "@broods/convex/_generated/api";
import { useSession } from "@/app/lib/session";
import { useMutation, useQuery } from "convex/react";
import { ArrowRight, Monitor, Moon, Sun } from "lucide-react";
import { useTheme } from "next-themes";
import { useId, useRef, useState } from "react";

const HANDLE_REGEX = /^[a-z0-9_-]{3,32}$/;

const THEMES = [
  { value: "light", label: "Light", Icon: Sun },
  { value: "dark", label: "Dark", Icon: Moon },
  { value: "system", label: "System", Icon: Monitor },
];

interface Profile {
  name: string;
  accountHandle: string;
}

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

  const [draft, setDraft] = useState<Profile | null>(null);
  const [isSavingProfile, setIsSavingProfile] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [handleTouched, setHandleTouched] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const handleInput = useRef<HTMLInputElement>(null);
  const handleHintId = useId();

  const savedName = currentUser?.name ?? claimName;
  const savedHandle = currentUser?.accountHandle ?? "";
  const name = draft?.name ?? savedName;
  const accountHandle = draft?.accountHandle ?? savedHandle;
  const normalizedHandle = accountHandle.trim().toLowerCase();
  const hasHandleError =
    normalizedHandle.length > 0 && !HANDLE_REGEX.test(normalizedHandle);
  const showHandleError = handleTouched && hasHandleError;
  const hasProfileChanges =
    name.trim() !== savedName.trim() ||
    normalizedHandle !== savedHandle.trim().toLowerCase();
  const avatarUrl = currentUser?.avatarUrl ?? claimAvatar;
  const accountId = currentUser?._id ?? authUser?.id ?? "";
  const email = currentUser?.email ?? claimEmail;

  async function handleSaveProfile(): Promise<void> {
    if (isSavingProfile || !hasProfileChanges) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setSaveError("Display name is required.");
      nameInput.current?.focus();

      return;
    }
    if (hasHandleError) {
      setHandleTouched(true);
      handleInput.current?.focus();

      return;
    }
    const submitted = draft;
    setIsSavingProfile(true);
    setSaveError(null);
    setSaveNotice(null);
    try {
      await updateProfile({
        name: trimmedName,
        accountHandle: normalizedHandle || undefined,
      });
      setDraft((current) => (current === submitted ? null : current));
      setSaveNotice("Changes saved.");
    } catch (error) {
      setSaveError(toErrorMessage(error));
    } finally {
      setIsSavingProfile(false);
    }
  }

  if (currentUser === undefined) {
    return (
      <div className="flex h-40 items-center justify-center">
        <p className="text-sm text-muted-foreground">Loading…</p>
      </div>
    );
  }

  return (
    <div className="grid gap-8">
      <Section
        title="Profile"
        description="Editable attributes for your account."
      >
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSaveProfile();
          }}
        >
          <div className="grid gap-2">
            <Label htmlFor="account-display-name">
              Display name{" "}
              <span aria-hidden="true" className="text-destructive">
                *
              </span>
            </Label>
            <Input
              ref={nameInput}
              id="account-display-name"
              data-private=""
              required={true}
              value={name}
              onChange={(event) => {
                setDraft({
                  name: event.target.value,
                  accountHandle: accountHandle,
                });
                setSaveError(null);
                setSaveNotice(null);
              }}
              placeholder="Your display name"
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="account-handle">Account handle</Label>
            <Input
              ref={handleInput}
              id="account-handle"
              data-private=""
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              aria-invalid={showHandleError}
              aria-describedby={handleHintId}
              onBlur={() => setHandleTouched(true)}
              value={accountHandle}
              onChange={(event) => {
                setDraft({ name: name, accountHandle: event.target.value });
                setSaveError(null);
                setSaveNotice(null);
              }}
              placeholder="your_handle"
            />
            <p
              id={handleHintId}
              className={cn(
                "text-sm",
                showHandleError ? "text-destructive" : "text-muted-foreground",
              )}
            >
              {showHandleError
                ? "Use 3-32 chars: lowercase letters, numbers, '_' or '-'."
                : "Public identifier shown as @handle."}
            </p>
          </div>
          <div className="flex items-center justify-between gap-4 rounded-lg border border-border bg-card px-4 py-3">
            <p className="text-sm text-muted-foreground">
              {hasProfileChanges
                ? "You have unsaved changes."
                : (saveNotice ?? "All changes saved.")}
            </p>
            <Button
              type="submit"
              size="sm"
              className={
                isSavingProfile || !hasProfileChanges
                  ? "cursor-not-allowed"
                  : "cursor-pointer"
              }
              disabled={isSavingProfile || !hasProfileChanges}
            >
              {isSavingProfile ? "Saving..." : "Save changes"}
            </Button>
          </div>
          {saveError && (
            <p role="alert" className="text-sm text-destructive">
              {saveError}
            </p>
          )}
        </form>
      </Section>

      <Separator />

      <Section
        title="Avatar"
        description="Preview from your identity provider."
      >
        <div className="flex items-center gap-5 rounded-lg border border-border bg-card px-5 py-4">
          <Avatar className="size-24" data-private="">
            {avatarUrl && <AvatarImage src={avatarUrl} alt={name || "User"} />}
            <AvatarFallback className="text-xl font-semibold">
              {(name || "U")
                .split(" ")
                .map((part) => part[0])
                .slice(0, 2)
                .join("")
                .toUpperCase()}
            </AvatarFallback>
          </Avatar>
          <div className="grid gap-1">
            <p className="text-sm font-medium text-foreground">Profile photo</p>
            <p className="text-sm text-muted-foreground">
              Avatar URL is hidden here. This is a larger preview only.
            </p>
          </div>
        </div>
      </Section>

      <Separator />

      <Section
        title="Account overview"
        description="Read-only account details."
      >
        <div className="rounded-lg border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <span className="text-sm text-muted-foreground">Email</span>
            <span className="text-sm text-foreground">
              <Private>{email}</Private>
            </span>
          </div>
          <div className="flex items-center justify-between px-4 py-3">
            <span className="text-sm text-muted-foreground">Account ID</span>
            <span className="font-mono text-mono text-muted-foreground">
              {accountId}
            </span>
          </div>
        </div>
      </Section>

      <OwnedOrgsBilling />

      <Separator />

      <Section
        title="Preferences"
        description="Local preferences for your workspace."
      >
        <div className="rounded-lg border border-border bg-card p-4">
          <p className="mb-3 text-sm font-medium text-foreground">Theme</p>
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
          <p className="mt-4 mb-1 text-sm font-medium text-foreground">
            Streamer mode
          </p>
          <p className="mb-3 text-sm text-muted-foreground">
            Blur names, emails and revealed content in this browser. Click one
            to see it.
          </p>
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
        </div>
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
        <div className="rounded-lg border border-border bg-card">
          {owned.length === 0 && (
            <p className="px-4 py-3 text-sm text-muted-foreground">
              No organization yet.
            </p>
          )}
          {owned.map((org) => (
            <div
              key={org.orgId}
              className="grid grid-cols-3 items-center gap-4 border-b border-border px-4 py-3 last:border-b-0"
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
