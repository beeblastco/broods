// `broods login`'s browser step: the terminal prints a code and waits. Typing that code
// here and approving is what it collects.

import { Private } from "@/app/components/Private";
import { StatusFacts, StatusPage } from "@/app/components/StatusPage";
import { SubmitButton } from "@/app/components/SubmitButton";
import { Button } from "@/app/components/ui/button";
import { Input } from "@/app/components/ui/input";
import { approveCliLogin } from "@/app/cli-auth/start/actions";
import { selfHosted } from "@/app/lib/selfHostSession";
import {
  firstParam,
  provisionOrg,
  signedInAccessToken,
  syncedCaller,
} from "@/app/lib/serverPage";
import { api } from "@broods/convex/_generated/api";
import { withAuth } from "@workos-inc/authkit-nextjs";
import type { ConvexHttpClient } from "convex/browser";
import type { FunctionReturnType } from "convex/server";
import Link from "next/link";

// What Convex accepts as a challenge: a link cut short in copying is caught before the form.
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
// A host name only: the link picks this text, and it sits beside the approve button.
const DEVICE_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const OUTCOMES = {
  approved: {
    title: "Approved",
    description: "Return to your terminal. You can close this tab.",
  },
  cancelled: {
    title: "Sign-in cancelled",
    description: "Press Ctrl+C in the terminal, then close this tab.",
  },
};

type McpSignInOrgs = FunctionReturnType<typeof api.cli.auth.mcpSignInOrgs>;
type SearchParams = Record<string, string | string[] | undefined>;

export default async function CliAuthStartPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}): Promise<React.JSX.Element> {
  const accessToken = await signedInAccessToken();
  const params = await searchParams;
  const codeChallenge = firstParam(params.code_challenge);
  const outcome = firstParam(params.outcome);
  if (outcome === "approved" || outcome === "cancelled") {
    return (
      <StatusPage
        label="broods login"
        title={OUTCOMES[outcome].title}
        description={OUTCOMES[outcome].description}
      >
        {null}
      </StatusPage>
    );
  }
  if (outcome) {
    return (
      <Failure description="The sign-in could not be approved. Press Ctrl+C in the terminal, then run broods login again." />
    );
  }
  if (firstParam(params.callback) || firstParam(params.code)) {
    return (
      <Failure description="This link is from an older broods CLI. Press Ctrl+C in the terminal, update broods, then run broods login again." />
    );
  }
  if (!codeChallenge || !CHALLENGE_PATTERN.test(codeChallenge)) {
    return (
      <Failure description="This login link is incomplete. Press Ctrl+C in the terminal, then run broods login again." />
    );
  }

  const org = await loginOrg(await syncedCaller(accessToken));
  if (typeof org === "string") return <Failure description={org} />;
  const email = selfHosted ? undefined : (await withAuth()).user?.email;
  const named = firstParam(params.device);
  const device = named && DEVICE_PATTERN.test(named) ? named : undefined;
  const wrong = Boolean(firstParam(params.wrong));

  return (
    <StatusPage label="broods login" title="Approve broods login?">
      <form
        action={approveCliLogin}
        className="flex w-72 flex-col items-center gap-3"
      >
        <input type="hidden" name="code_challenge" value={codeChallenge} />
        <input type="hidden" name="org" value={org.slug} />
        {device && <input type="hidden" name="device" value={device} />}
        <div className="flex flex-col items-center gap-1">
          <Input
            id="code"
            name="code"
            aria-describedby={wrong ? "code-error" : undefined}
            aria-invalid={wrong || undefined}
            aria-label="Code from your terminal"
            autoCapitalize="characters"
            autoComplete="off"
            placeholder="XXXX-XXXX"
            required
            spellCheck={false}
            className="w-48 text-center font-mono tracking-widest"
          />
          {wrong ? (
            <p
              id="code-error"
              role="alert"
              className="text-sm text-destructive"
            >
              Not the code in your terminal
            </p>
          ) : (
            <label htmlFor="code" className="text-sm text-muted-foreground">
              Code from your terminal
            </label>
          )}
        </div>
        <StatusFacts
          facts={[
            ["Account", email ? <Private>{email}</Private> : null],
            ["Organization", org.name],
            ["Device", device && <span className="font-mono">{device}</span>],
          ]}
        />
        <p className="text-sm font-medium text-foreground">
          Only approve a login you started.
        </p>
        <div className="flex justify-center gap-2">
          <SubmitButton>Approve</SubmitButton>
          <Button
            variant="outline"
            nativeButton={false}
            render={<Link href="/cli-auth/start?outcome=cancelled" />}
            className="cursor-pointer"
          >
            Cancel
          </Button>
        </div>
      </form>
    </StatusPage>
  );
}

/** The organization a login lands in, with its API account made when missing, or why it cannot. */
async function loginOrg(
  client: ConvexHttpClient,
): Promise<McpSignInOrgs[number] | string> {
  // A first sign-in creates the user's own org, as the dashboard does.
  await client.mutation(api.org.orgs.getOrCreate, {});
  const current = async (): Promise<McpSignInOrgs[number] | undefined> =>
    (await client.query(api.cli.auth.mcpSignInOrgs, {})).find(
      ({ selected }) => selected,
    );
  const org = await current();
  if (!org) {
    return "Signing in the CLI needs membership in your current organization. Press Ctrl+C in the terminal, switch organizations in the dashboard, then run broods login again.";
  }
  if (!org.provisioned) {
    try {
      await provisionOrg(
        client,
        org.orgId,
        async () => !(await current())?.provisioned,
      );
    } catch (error) {
      console.error("[cli-auth] no API account could be made", error);

      return `${org.name} has no API account yet. Press Ctrl+C in the terminal and ask an owner to set it up under Organization > API Access.`;
    }
  }
  if (org.disabled) {
    return `${org.name}'s API account is turned off. Press Ctrl+C in the terminal and ask support to turn it back on.`;
  }

  return org;
}

function Failure({ description }: { description: string }): React.JSX.Element {
  return (
    <StatusPage
      title="broods login failed"
      description={description}
      error={true}
    >
      <Button
        nativeButton={false}
        render={<Link href="/" />}
        className="cursor-pointer"
      >
        Open dashboard
      </Button>
    </StatusPage>
  );
}
