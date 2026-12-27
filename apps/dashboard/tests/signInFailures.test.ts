import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

// It throws outside a server build, so it is stubbed before the pages load.
await mock.module("server-only", () => ({}));
// The pages pick their sign-in mode on load, and a self-hosting checkout sets this.
delete process.env.BROODS_SESSION_SIGNING_KEY;
const authkit = await import("@workos-inc/authkit-nextjs");
const serverPage = await import("@/app/lib/serverPage");
const { default: CliAuthStartPage } = await import("@/app/cli-auth/start/page");
const { connectMcpClient } = await import("@/app/mcp-auth/start/actions");

const ORG = {
  orgId: "org_1",
  slug: "example-team",
  name: "Example Team",
  role: "member",
  selected: true,
  provisioned: true,
  disabled: false,
};
const LINK = { code_challenge: "a".repeat(43) };

const withAuthSpy = spyOn(authkit, "withAuth");
const tokenSpy = spyOn(serverPage, "signedInAccessToken");
const callerSpy = spyOn(serverPage, "syncedCaller");
const logSpy = spyOn(console, "error");

afterEach(() => {
  for (const spy of [withAuthSpy, tokenSpy, callerSpy, logSpy]) spy.mockReset();
});

test("an organization whose API account is turned off is refused before the code box", async () => {
  signedIn([{ ...ORG, disabled: true }]);

  const page = await loginPage();

  expect(page).toContain("API account is turned off");
  expect(page).not.toContain("Code from your terminal");
});

test("a member who may not make the API account is told to ask an owner", async () => {
  logSpy.mockImplementation(() => {});
  signedIn([{ ...ORG, provisioned: false }], async () => {
    throw new Error("Org not found or no permission to make keys");
  });

  const page = await loginPage();

  expect(page).toContain("Example Team has no API account yet");
  expect(page).not.toContain("Code from your terminal");
});

test("an organization without an API account gets one, then the code box", async () => {
  signedIn([{ ...ORG, provisioned: false }], async () => ({}));

  expect(await loginPage()).toContain("Code from your terminal");
});

test("an organization that is gone when the MCP form is sent goes back to the picker", async () => {
  signedIn([]);
  const form = new FormData();
  form.set("external_auth_id", "ext_1");
  form.set("org", "example-team");

  await expect(connectMcpClient(form)).rejects.toMatchObject({
    digest: expect.stringContaining("/mcp-auth/start?external_auth_id=ext_1;"),
  });
});

async function loginPage(): Promise<string> {
  return renderToStaticMarkup(
    await CliAuthStartPage({ searchParams: Promise.resolve(LINK) }),
  );
}

function signedIn(
  orgs: (typeof ORG)[],
  provision: () => Promise<unknown> = async () => ({}),
): void {
  tokenSpy.mockResolvedValue("token");
  withAuthSpy.mockResolvedValue({
    accessToken: "token",
    user: { email: "you@example.com" },
  } as never);
  callerSpy.mockResolvedValue({
    action: provision,
    mutation: async () => ({ orgId: ORG.orgId, needsProvision: false }),
    query: async () => orgs,
  } as never);
}
