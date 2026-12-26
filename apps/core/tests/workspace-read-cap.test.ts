import { expect, test } from "bun:test";
import {
  diskReadNumbered,
  workspaceMediaBytes,
} from "../src/harness/tools/filesystem-utils.ts";
import readTool from "../src/harness/tools/read.tool.ts";
import type { ResolvedWorkspace } from "../src/shared/workspaces.ts";

const workspace: ResolvedWorkspace = {
  name: "docs",
  workspaceId: "ws_1",
  namespace: "fs-acct",
  config: { storage: { provider: "s3" } },
};

const readTools = readTool({
  workspaces: [workspace],
  agentConfig: { model: { provider: "openai", modelId: "test-model" } },
});

test.each([
  [
    "send-files",
    "big.png",
    workspaceMediaBytes,
    "over the 26214400 byte limit",
  ],
  [
    "read-only text read",
    "big.log",
    diskReadNumbered,
    "big.log is over the 25 MB core reads from a workspace",
  ],
  [
    "audio read",
    "big.wav",
    async (_ws: ResolvedWorkspace, rel: string): Promise<unknown> =>
      await readTools.read?.execute?.({ file_path: rel } as never, {
        toolCallId: "call_1",
        messages: [],
        context: undefined,
      }),
    "big.wav is over the 25 MB of audio the read tool transcribes",
  ],
])(
  "refuses a 2 GB workspace file on the %s path before buffering it",
  async (_path, rel, read, refusal): Promise<void> => {
    process.env.FILE_SYSTEM_URL = "http://file-system.test";
    process.env.FILE_SYSTEM_ADMIN_SECRET =
      "admin-secret-0123456789abcdef0123456789";
    let buffered = false;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string): Promise<Response> =>
      new URL(url).pathname.includes("/file")
        ? new Response(
            new ReadableStream(
              {
                pull: (): void => {
                  buffered = true;
                },
              },
              { highWaterMark: 0 },
            ),
            { headers: { "content-length": String(2 * 1024 * 1024 * 1024) } },
          )
        : Response.json({ bytes: 1 })) as unknown as typeof fetch;

    const failure = await read(workspace, rel).then(
      (): string => "read",
      (error: unknown): string => String(error),
    );
    globalThis.fetch = realFetch;

    expect(failure).toContain(refusal);
    expect(buffered).toBe(false);
  },
);
