// MCP sign-in's browser step: WorkOS sends an MCP client's sign-in here (its Login URI), and
// the org picked here goes into the client's token, so dashboard switching never moves it.

import { PaintingPage } from "@/app/components/PaintingPage";
import { Private } from "@/app/components/Private";
import { StatusFacts } from "@/app/components/StatusPage";
import { Button } from "@/app/components/ui/button";
import { connectMcpClient } from "@/app/mcp-auth/start/actions";
import {
  continueUrl,
  failureOf,
  MCP_SIGN_IN_PATH,
  type McpSignInOrg,
} from "@/app/lib/mcpSignIn";
import { selfHosted } from "@/app/lib/selfHostSession";
import { firstParam, syncedCaller } from "@/app/lib/serverPage";
import { api } from "@broods/convex/_generated/api";
import type { OrgRole } from "@broods/convex/model/ownership/org";
import { withAuth } from "@workos-inc/authkit-nextjs";
import Link from "next/link";

type SearchParams = Record<string, string | string[] | undefined>;

export default async function McpAuthStartPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}): Promise<React.JSX.Element> {
  const params = await searchParams;
  const externalAuthId = firstParam(params.external_auth_id);
  const failed = failureOf(firstParam(params.failed));
  const next = firstParam(params.continue) ? await continueUrl() : undefined;
  if (next) return <Continue url={next} />;
  if (selfHosted) {
    return (
      <Failure
        title="MCP sign-in is off"
        description="This dashboard signs in with keys. Connect an MCP client with an account key instead."
      />
    );
  }
  if (firstParam(params.cancelled)) {
    return (
      <PaintingPage
        label="Broods MCP sign-in"
        title="Connection cancelled"
        description="Your MCP client is not connected. You can close this tab."
      />
    );
  }
  if (failed === "not-admin") return <NotAdmin />;
  if (failed && failed !== "expired") {
    return (
      <Failure
        title="Sign-in failed"
        description={
          <>
            Ref <code className="font-mono">{failed}</code>
          </>
        }
      />
    );
  }
  if (!externalAuthId || failed) {
    return (
      <Failure
        title="This sign-in link expired"
        description="Start the connection again from your MCP client, for example with /mcp in Claude Code."
      />
    );
  }

  const { accessToken, user } = await withAuth({ ensureSignedIn: true });
  const client = await syncedCaller(accessToken);
  // A first sign-in creates the user's own org, as the dashboard and `broods login` do.
  await client.mutation(api.org.orgs.getOrCreate, {});
  const orgs = await client.query(api.cli.auth.mcpSignInOrgs, {});
  if (orgs.length === 0) return <NotAdmin />;

  return (
    <PaintingPage label="Broods MCP sign-in" title="Connect your MCP client?">
      <OrgPicker
        email={user.email}
        externalAuthId={externalAuthId}
        orgs={orgs}
      />
    </PaintingPage>
  );
}

function Continue({ url }: { url: string }): React.JSX.Element {
  return (
    <PaintingPage
      label="Broods MCP sign-in"
      title="Connecting your MCP client"
      description="Taking you back to your MCP client."
      whole={true}
    >
      <meta httpEquiv="refresh" content={`0;url=${url}`} />
      <Button
        size="lg"
        nativeButton={false}
        render={<a href={url}>Continue</a>}
        className="cursor-pointer max-md:h-11 md:w-53"
      />
    </PaintingPage>
  );
}

function Failure({
  description,
  title,
}: {
  description: React.ReactNode;
  title: string;
}): React.JSX.Element {
  return (
    <PaintingPage
      label="Broods MCP sign-in"
      title={title}
      description={description}
    >
      <Button
        size="lg"
        nativeButton={false}
        render={<Link href="/" />}
        className="cursor-pointer max-md:h-11 md:w-53"
      >
        Open dashboard
      </Button>
    </PaintingPage>
  );
}

function NotAdmin(): React.JSX.Element {
  return (
    <Failure
      title="Can't connect yet"
      description="Connecting an MCP client needs membership in an organization. Ask an owner to invite you, or create your own organization."
    />
  );
}

function OrgPicker({
  email,
  externalAuthId,
  orgs,
}: {
  email: string;
  externalAuthId: string;
  orgs: (McpSignInOrg & { role: OrgRole; selected: boolean })[];
}): React.JSX.Element {
  return (
    <form
      action={connectMcpClient}
      className="flex max-w-md flex-col gap-4 md:gap-5"
    >
      <input type="hidden" name="external_auth_id" value={externalAuthId} />
      <StatusFacts facts={[["Account", <Private>{email}</Private>]]} />
      <fieldset className="flex max-h-52 min-w-0 flex-col overflow-y-auto rounded-md border text-left">
        <legend className="sr-only">Organization</legend>
        {orgs.map((org, index) => (
          <label
            key={org.slug}
            className="flex cursor-pointer items-center gap-3 border-t px-3 py-2 first:border-t-0 has-checked:bg-muted"
          >
            <input
              type="radio"
              name="org"
              value={org.slug}
              defaultChecked={index === 0}
              required={true}
              className="cursor-pointer accent-primary"
            />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-sm font-medium wrap-anywhere text-foreground">
                {org.name}
              </span>
              <span className="font-mono text-xs text-muted-foreground">
                {org.slug}
              </span>
            </span>
            <span className="flex flex-col items-end text-sm text-muted-foreground">
              {roleLabel(org.role)}
              {org.selected && (
                <span className="text-xs">Active in dashboard</span>
              )}
            </span>
          </label>
        ))}
      </fieldset>
      <p className="text-lg font-semibold text-balance text-foreground">
        Connect only if you started this yourself. Whoever did can act in the
        organization you pick.
      </p>
      <div className="grid gap-2 md:grid-cols-2 md:gap-x-6">
        <Button type="submit" size="lg" className="cursor-pointer max-md:h-11">
          Connect
        </Button>
        <Button
          variant="outline"
          size="lg"
          nativeButton={false}
          render={<Link href={`${MCP_SIGN_IN_PATH}?cancelled=1`} />}
          className="cursor-pointer max-md:h-11"
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}

function roleLabel(role: OrgRole): string {
  return role === "owner" ? "Owner" : role === "admin" ? "Admin" : "Member";
}
