import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import https, { type RequestOptions } from "node:https";
import type { LookupFunction } from "node:net";
import { PassThrough } from "node:stream";
import { downloadPromptMedia } from "../src/harness/provider.ts";
import { createSandboxExecutor } from "../src/harness/sandbox/index.ts";
import { MAX_ATTACHMENT_BYTES } from "../src/shared/media-types.ts";
import { readS3Text, type S3Access } from "../src/shared/s3.ts";
import { installFetchMock, requestUrl, stubPublicDns } from "./helpers/http.ts";

const ORIGINAL_FETCH = globalThis.fetch;
const PRIVATE_ADDRESSES = [
  "10.0.0.5",
  "100.64.0.1",
  "127.0.0.1",
  "169.254.169.254",
  "::1",
  "::ffff:10.0.0.5",
  "fd00::1",
];
const STORAGE: S3Access = {
  region: "auto",
  endpoint: "https://storage.tenant.example",
  credentials: { accessKeyId: "id", secretAccessKey: "key" },
};

let dialed: string[];
let restoreDns: () => void;
let restoreHttps: () => void;
let calls: ReturnType<typeof installFetchMock>["calls"];
let responses: Response[];

beforeEach((): void => {
  ({ calls, responses } = installFetchMock());
  ({ dialed, restore: restoreHttps } = stubHttps());
});

afterEach((): void => {
  restoreDns();
  restoreHttps();
  globalThis.fetch = ORIGINAL_FETCH;
  delete process.env.PUBLIC_BASE_URL;
});

describe("a customer-set host", () => {
  it.each(PRIVATE_ADDRESSES)(
    "is never reached when its name resolves to %s",
    async (address): Promise<void> => {
      restoreDns = stubPublicDns(address);

      await expect(readS3Text("bucket", "key", STORAGE)).rejects.toThrow(
        /private address/,
      );
      await expect(
        downloadPromptMedia([
          {
            url: new URL("https://files.tenant.example/a.png"),
            isUrlSupportedByModel: false,
          },
        ]),
      ).rejects.toThrow(/private address/);
      await expect(runOnWorkdir()).rejects.toThrow(/private address/);
      expect(calls).toHaveLength(0);
      expect(dialed).toEqual([]);
    },
  );

  it("refuses a storage endpoint spelled as a private address", async (): Promise<void> => {
    restoreDns = stubPublicDns();

    for (const host of ["0x7f.1", "2130706433", "127.0.0.1.", "[::1]"]) {
      await expect(
        readS3Text("bucket", "key", {
          ...STORAGE,
          endpoint: `https://${host}`,
        }),
      ).rejects.toThrow(/private or internal address/);
    }
  });

  it("checks each redirect of a prompt file download", async (): Promise<void> => {
    restoreDns = stubPublicDns();
    responses.push(
      new Response(null, {
        status: 302,
        headers: { location: "https://169.254.169.254/latest" },
      }),
    );

    await expect(
      downloadPromptMedia([
        {
          url: new URL("https://files.tenant.example/a.png"),
          isUrlSupportedByModel: false,
        },
      ]),
    ).rejects.toThrow();
    expect(calls.map((call): string => requestUrl(call.input))).toEqual([
      "https://93.184.216.34/a.png",
    ]);
  });

  it("stops a prompt file download past the attachment limit", async (): Promise<void> => {
    restoreDns = stubPublicDns();
    responses.push(
      new Response("bytes", {
        headers: { "content-length": String(MAX_ATTACHMENT_BYTES + 1) },
      }),
    );

    await expect(
      downloadPromptMedia([
        {
          url: new URL("https://files.tenant.example/a.png"),
          isUrlSupportedByModel: false,
        },
      ]),
    ).rejects.toThrow(/exceed/);
  });

  it("still downloads our own media link from a private network", async (): Promise<void> => {
    process.env.PUBLIC_BASE_URL = "https://broods.corp.example";
    restoreDns = stubPublicDns("10.0.0.5");
    responses.push(new Response("bytes"));

    await downloadPromptMedia([
      {
        url: new URL("https://broods.corp.example/v1/media/token"),
        isUrlSupportedByModel: false,
      },
    ]);

    expect(calls.map((call): string => requestUrl(call.input))).toEqual([
      "https://broods.corp.example/v1/media/token",
    ]);
  });
});

// Bun's node:https skips the preload's socket guard, so this resolves as it does and never dials.
function stubHttps(): { dialed: string[]; restore: () => void } {
  const dialed: string[] = [];
  const request = spyOn(https, "request").mockImplementation(((
    options: RequestOptions,
  ): PassThrough => {
    const sent = new PassThrough();
    const { lookup } = (
      options.agent as unknown as { options: { lookup?: LookupFunction } }
    ).options;
    const host = String(options.host);
    const settle = (error: Error | null): void => {
      if (!error) dialed.push(host);
      sent.destroy(error ?? new Error(`dialed ${host}`));
    };
    if (lookup) lookup(host, { all: true }, settle);
    else process.nextTick(settle, null);

    return sent;
  }) as unknown as typeof https.request);

  return {
    dialed: dialed,
    restore: (): void => request.mockRestore(),
  };
}

async function runOnWorkdir(): Promise<unknown> {
  const executor = createSandboxExecutor({
    provider: "sandbox",
    options: { workdirUrl: "https://workdir.tenant.example", apiKey: "key" },
  });

  return await executor.run({
    code: "true",
    timeoutSeconds: 5,
    outputLimitBytes: 1_024,
  });
}
