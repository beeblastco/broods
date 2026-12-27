import { afterEach, expect, spyOn, test } from "bun:test";
import { renewToken } from "@/app/lib/renewToken";

const fetchSpy = spyOn(globalThis, "fetch");

afterEach(() => {
  fetchSpy.mockReset();
});

test("a dropped network or a restarting server delays the token, it does not end the session", async () => {
  fetchSpy
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
    .mockResolvedValueOnce(Response.json({ token: "fresh" }));

  expect(await renewToken()).toBe("fresh");
  expect(fetchSpy).toHaveBeenCalledTimes(3);
});

test("a server that answers without a token ends the session at once", async () => {
  fetchSpy.mockResolvedValueOnce(Response.json({ token: null }));

  expect(await renewToken()).toBeNull();
  expect(fetchSpy).toHaveBeenCalledTimes(1);
});
