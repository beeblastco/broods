"use client";

import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { BroodsMark } from "@/app/components/BroodsMark";
import { SecretInput } from "@/app/components/SecretInput";
import { Button } from "@/app/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/app/components/ui/collapsible";
import { Field, FieldError, FieldLabel } from "@/app/components/ui/field";
import { Input } from "@/app/components/ui/input";

const WRONG_KEY = "That key does not match this stack.";
const SSO_FAILED = "SSO sign-in did not finish. Try again or ask your admin.";
const NO_CONNECTION = "No SSO connection serves that email.";

// The self-hosted sign-in: SSO by work email when the stack has it, the admin key always.
export function KeyForm({
  error: rejected,
  returnTo,
  sso,
}: {
  error: "key" | "sso" | null;
  returnTo: string;
  sso: boolean;
}): React.JSX.Element {
  const [pending, setPending] = useState(false);
  const [ssoError, setSsoError] = useState<string | null>(
    rejected === "sso" ? SSO_FAILED : null,
  );
  const error = rejected === "key" && !pending ? WRONG_KEY : null;

  // A fetch, not a form post: the dashboard's form-action policy stops a form redirecting
  // to the identity provider.
  const startSso = async (
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    const email = new FormData(event.currentTarget).get("email");
    setPending(true);
    setSsoError(null);
    const response = await fetch("/api/auth/sign-in/sso", {
      body: JSON.stringify({
        callbackURL: `/auth/sso/done?${new URLSearchParams({ returnTo: returnTo })}`,
        email: email,
        errorCallbackURL: `/auth/key?${new URLSearchParams({ returnTo: returnTo, sso: "failed" })}`,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }).catch((): null => null);
    const body: { url?: string } | null = response?.ok
      ? await response.json()
      : null;
    if (body?.url) {
      window.location.assign(body.url);

      return;
    }
    setPending(false);
    setSsoError(NO_CONNECTION);
  };

  return (
    <div className="flex w-full max-w-80 flex-col gap-4">
      <BroodsMark className="size-6 self-start" />
      <h1 className="text-base font-semibold text-foreground">Sign in</h1>
      {sso && (
        <form
          onSubmit={(event) => void startSso(event)}
          className="flex flex-col gap-4"
        >
          <Field data-invalid={ssoError !== null}>
            <FieldLabel htmlFor="sso-email">Work email</FieldLabel>
            <Input
              id="sso-email"
              name="email"
              type="email"
              autoComplete="email"
              required={true}
              aria-invalid={ssoError !== null}
              aria-describedby={
                ssoError !== null ? "sso-email-error" : undefined
              }
            />
            <FieldError id="sso-email-error">{ssoError}</FieldError>
          </Field>
          <Button
            type="submit"
            disabled={pending}
            className={pending ? "cursor-not-allowed" : "cursor-pointer"}
          >
            Continue with SSO
          </Button>
        </form>
      )}
      <AdminKeyForm
        error={error}
        pending={pending}
        returnTo={returnTo}
        setPending={setPending}
        variant={sso ? "outline" : "default"}
      />
    </div>
  );
}

function AdminKeyForm({
  error,
  pending,
  returnTo,
  setPending,
  variant,
}: {
  error: string | null;
  pending: boolean;
  returnTo: string;
  setPending: (pending: boolean) => void;
  variant: "default" | "outline";
}): React.JSX.Element {
  return (
    <form
      method="post"
      action="/auth/session"
      onSubmit={() => setPending(true)}
      className="flex flex-col gap-4"
    >
      <input type="hidden" name="returnTo" value={returnTo} />
      <Field data-invalid={error !== null}>
        <FieldLabel htmlFor="admin-key">Admin key</FieldLabel>
        <SecretInput
          id="admin-key"
          name="key"
          noun="key"
          autoComplete="current-password"
          required={true}
          aria-invalid={error !== null}
          aria-describedby={error !== null ? "admin-key-error" : undefined}
        />
        <FieldError id="admin-key-error">{error}</FieldError>
      </Field>
      <Button
        type="submit"
        variant={variant}
        disabled={pending}
        className={pending ? "cursor-not-allowed" : "cursor-pointer"}
      >
        Sign in with the admin key
      </Button>
      <Collapsible>
        <CollapsibleTrigger className="group flex cursor-pointer items-center gap-1 text-sm text-muted-foreground">
          <ChevronRight className="size-3 transition-transform group-data-panel-open:rotate-90" />
          Where is my key?
        </CollapsibleTrigger>
        <CollapsibleContent className="flex flex-col gap-1 pt-2 text-sm text-muted-foreground">
          <p>
            It is the stack&apos;s ADMIN_ACCOUNT_SECRET. On the local stack:
          </p>
          <code className="rounded-md bg-muted px-2 py-1 font-mono text-foreground">
            bun run local:status -- --key
          </code>
        </CollapsibleContent>
      </Collapsible>
    </form>
  );
}
