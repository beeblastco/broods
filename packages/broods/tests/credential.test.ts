import { expect, test } from "bun:test";
import { BroodsAccountClient } from "../src/account.ts";
import { BroodsClient } from "../src/client.ts";
import { BroodsSyncClient } from "../src/sync.ts";
import { BroodsWebSocketClient } from "../src/websocket.ts";

const BASE_URL = "http://broods.test";

const CLIENTS = {
  account: (key: string, send: typeof fetch): Promise<unknown> =>
    new BroodsAccountClient({
      baseUrl: BASE_URL,
      accountSecret: key,
      fetch: send,
    }).listWorkspaces(),
  run: (key: string, send: typeof fetch): Promise<unknown> =>
    new BroodsClient({
      baseUrl: BASE_URL,
      apiKey: key,
      fetch: send,
    }).getAsyncStatus("run_1"),
  sync: (key: string, send: typeof fetch): Promise<unknown> =>
    new BroodsSyncClient({
      baseUrl: BASE_URL,
      token: key,
      fetch: send,
    }).getManifest("app", "dev"),
};

test("the websocket client refuses such a key too", (): void => {
  const open = (): unknown =>
    new BroodsWebSocketClient({ apiKey: "bask_one\nbask_two" });

  expect(open).toThrow("The Broods key or token holds a space");
});

test.each(Object.entries(CLIENTS))(
  "the %s client trims its key, and refuses one no header can carry without showing it",
  async (_name, call): Promise<void> => {
    const sent: (string | null)[] = [];
    const send = Object.assign(
      async (
        _url: string | URL | Request,
        init?: RequestInit,
      ): Promise<Response> => {
        sent.push(new Headers(init?.headers).get("authorization"));

        return Response.json({ workspaces: [] });
      },
      { preconnect: fetch.preconnect },
    );
    const refusal = async (key: string): Promise<string> => {
      try {
        await call(key, send);
      } catch (error) {
        return String(error);
      }

      return "sent";
    };

    await refusal(" bask_one\r\n");
    for (const key of ["bask_one\nbask_two", "bask_one two", "bask_on\u00e8"])
      expect(await refusal(key)).toBe(
        "Error: The Broods key or token holds a space, a line break or another character none has.",
      );

    expect(sent).toEqual(["Bearer bask_one"]);
  },
);

test("a user token with a line break is refused without showing it, over HTTP and a socket", async (): Promise<void> => {
  const userToken = "but_one\nbut_two";
  const run = new BroodsClient({
    apiKey: "bask_one",
    baseUrl: BASE_URL,
    userToken: userToken,
  }).getAsyncStatus("run_1");
  const open = (): unknown =>
    new BroodsWebSocketClient({
      apiKey: "bask_one",
      baseUrl: BASE_URL,
    }).subscribe({
      endpointId: "ep_1",
      input: "hi",
      userToken: userToken,
    });
  const message =
    "The Broods key or token holds a space, a line break or another character none has.";

  expect(await run.catch((error: unknown): string => String(error))).toBe(
    `Error: ${message}`,
  );
  expect(open).toThrow(message);
});
