import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { OauthException } from "@workos-inc/node";

// It throws outside a server build, so it is stubbed before the route loads.
await mock.module("server-only", () => ({}));
// The route picks its sign-in mode on load, and a self-hosting checkout sets this.
delete process.env.BROODS_SESSION_SIGNING_KEY;
const authkit = await import("@workos-inc/authkit-nextjs");
const { GET } = await import("@/app/auth/session/route");

const refreshSpy = spyOn(authkit, "refreshSession");

afterEach(() => {
  refreshSpy.mockReset();
});

test("a session ended in another browser answers signed out", async () => {
  refreshSpy.mockRejectedValueOnce(refused("invalid_grant"));

  const response = await GET();

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ token: null });
});

test("any other refusal or an outage fails the request, so the tab stays signed in", async () => {
  for (const failure of [
    refused("invalid_client"),
    new authkit.TokenRefreshError("down", new TypeError("fetch failed")),
  ]) {
    refreshSpy.mockRejectedValueOnce(failure);

    await expect(GET()).rejects.toBe(failure);
  }
});

function refused(code: string): Error {
  return new authkit.TokenRefreshError(
    "Failed to refresh session",
    new OauthException(400, "req_1", code, undefined, {}),
  );
}
