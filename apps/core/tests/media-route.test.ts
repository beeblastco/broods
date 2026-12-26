import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { flushUsage } from "../src/harness/plan-limits.ts";
import type { CoreRequest } from "../src/shared/http.ts";
import { sealMediaTicket } from "../src/shared/media-ticket.ts";
import {
  resetStorageForTests,
  setStorageForTests,
  type Storage,
} from "../src/shared/storage.ts";
import {
  startFakeFileSystem,
  type FakeFileSystem,
} from "./helpers/file-system.ts";

const headS3ObjectMock = mock(async (_bucket: string, _key: string) => ({
  contentLength: 12,
  contentType: undefined as string | undefined,
}));
const readS3BytesMock = mock(
  async (_bucket: string, _key: string) => new Uint8Array([1, 2, 3]),
);

await mock.module("../src/shared/s3.ts", () => ({
  headS3Object: headS3ObjectMock,
  readS3Bytes: readS3BytesMock,
  // mock.module swaps the whole module, so transitive importers need its full surface.
  s3ObjectExists: mock(async () => true),
  getS3ObjectUrl: mock(async () => "https://signed.example/photo"),
  readS3Text: mock(async () => ""),
  listS3Folders: mock(async () => []),
  listS3Prefix: mock(async () => []),
  writeS3Object: mock(async () => 0),
  deleteS3Object: mock(async () => {}),
  deleteS3Prefix: mock(async () => 0),
  copyS3Object: mock(async () => {}),
  ensureS3DirectoryMarkers: mock(async () => {}),
  isMissingS3Error: () => false,
}));

const ORIGINAL_ENV = { ...process.env };
const ACCOUNT = "acct_1";
const NS = "fs-0123456789abcdef0123456789abcdef01234567";
const SECRET = "media-ticket-secret";

let meterWrites: { accountId: string; usage: unknown; source?: unknown }[] = [];
let fileSystem: FakeFileSystem;

beforeEach(() => {
  meterWrites = [];
  fileSystem = startFakeFileSystem();
  fileSystem.disks.set(
    NS,
    new Map([
      ["pics/shot.png", new Uint8Array([1, 2, 3])],
      ["pics/logo.svg", new Uint8Array([1, 2, 3])],
    ]),
  );
  process.env.AWS_REGION = "us-east-1";
  process.env.FILESYSTEM_BUCKET_NAME = "filesystem-bucket";
  process.env.MEDIA_TICKET_SECRET = SECRET;
  delete process.env.MEDIA_TICKET_TTL_SECONDS;
  headS3ObjectMock.mockClear();
  readS3BytesMock.mockClear();
  headS3ObjectMock.mockImplementation(async () => ({
    contentLength: 12,
    contentType: undefined,
  }));
  setStorageForTests(storageWithWorkspace());
});

afterEach(async (): Promise<void> => {
  fileSystem.stop();
  await flushUsage();
  process.env = { ...ORIGINAL_ENV };
  resetStorageForTests();
});

describe("handleMediaRequest", () => {
  it("serves the workspace file a ticket names", async (): Promise<void> => {
    const { handleMediaRequest } = await import("../src/media.ts");

    const response = await handleMediaRequest(mediaRequest(ticket()));

    expect(response.status).toBe(200);
    // The file server stores no content type; the extension keeps it from downloading.
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(fileSystem.requests).toContain(`HEAD /v1/disks/${NS}/file`);
    expect(headS3ObjectMock).not.toHaveBeenCalled();
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    // Egress from a workspace is billed to that workspace's project.
    await flushUsage();
    expect(meterWrites).toEqual([
      {
        accountId: ACCOUNT,
        usage: { egressGb: 3 / 1e9 },
        source: { workspaceId: "ws_a" },
      },
    ]);
  });

  it("answers a HEAD without reading the body", async (): Promise<void> => {
    const { handleMediaRequest } = await import("../src/media.ts");

    const response = await handleMediaRequest({
      ...mediaRequest(ticket()),
      method: "HEAD",
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe("3");
    expect(fileSystem.requests).not.toContain(`GET /v1/disks/${NS}/file`);
  });

  it("lets a cache hold the file only until the ticket expires", async (): Promise<void> => {
    const { handleMediaRequest } = await import("../src/media.ts");
    process.env.MEDIA_TICKET_TTL_SECONDS = "60";

    const response = await handleMediaRequest(mediaRequest(ticket()));
    const maxAge = Number(
      /max-age=(\d+)/.exec(response.headers.get("cache-control") ?? "")?.[1],
    );

    expect(maxAge).toBeGreaterThanOrEqual(59);
    expect(maxAge).toBeLessThanOrEqual(60);
  });

  it("refuses a ticket sealed with another secret", async (): Promise<void> => {
    const { handleMediaRequest } = await import("../src/media.ts");
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    const forged = sealMediaTicket(
      {
        accountId: ACCOUNT,
        workspaceId: "ws_a",
        namespace: NS,
        path: "pics/shot.png",
      },
      "service-secret",
    );

    const response = await handleMediaRequest(mediaRequest(forged));

    expect(response.status).toBe(404);
    expect(readS3BytesMock).not.toHaveBeenCalled();
  });

  it("still opens a ticket sealed with a rotated-out secret that is kept in the list", async (): Promise<void> => {
    const { handleMediaRequest } = await import("../src/media.ts");
    process.env.MEDIA_TICKET_SECRET = `next-secret, ${SECRET}`;

    const response = await handleMediaRequest(mediaRequest(ticket()));

    expect(response.status).toBe(200);
  });

  it("types the response from the extension, not from the stored object", async (): Promise<void> => {
    const { handleMediaRequest } = await import("../src/media.ts");
    // A store that types this itself would host text/html on our origin.
    headS3ObjectMock.mockImplementation(async () => ({
      contentLength: 12,
      contentType: "text/html",
    }));

    const response = await handleMediaRequest(mediaRequest(ticket()));

    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("sends an SVG as an attachment so it cannot script this origin", async (): Promise<void> => {
    const { handleMediaRequest } = await import("../src/media.ts");
    const svg = sealMediaTicket(
      {
        accountId: ACCOUNT,
        workspaceId: "ws_a",
        namespace: NS,
        path: "pics/logo.svg",
      },
      SECRET,
    );

    const response = await handleMediaRequest(mediaRequest(svg));

    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(response.headers.get("content-disposition")).toBe("attachment");
  });

  it("serves an attachment store file without touching the workspace", async (): Promise<void> => {
    const { handleMediaRequest } = await import("../src/media.ts");
    setStorageForTests({
      budgets: meterRecorder(),
      workspaceConfigs: {},
    } as never);

    const response = await handleMediaRequest(
      mediaRequest(
        sealMediaTicket(
          { accountId: ACCOUNT, path: "media/ab12/0-photo.png" },
          SECRET,
        ),
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(headS3ObjectMock.mock.calls[0]).toEqual([
      "filesystem-bucket",
      `attachments/${ACCOUNT}/media/ab12/0-photo.png`,
    ]);
    await flushUsage();
    expect(meterWrites).toEqual([
      { accountId: ACCOUNT, usage: { egressGb: 3 / 1e9 } },
    ]);
  });

  it("404s an expired ticket without touching storage", async (): Promise<void> => {
    const { handleMediaRequest } = await import("../src/media.ts");
    const { DEFAULT_MEDIA_TICKET_TTL_SECONDS, sealMediaTicket: seal } =
      await import("../src/shared/media-ticket.ts");
    const expired = seal(
      {
        accountId: ACCOUNT,
        workspaceId: "ws_a",
        namespace: NS,
        path: "pics/shot.png",
      },
      SECRET,
      Date.now() - (DEFAULT_MEDIA_TICKET_TTL_SECONDS + 60) * 1000,
    );

    const response = await handleMediaRequest(mediaRequest(expired));

    expect(response.status).toBe(404);
    expect(headS3ObjectMock).not.toHaveBeenCalled();
    expect(fileSystem.requests).toEqual([]);
  });

  it("404s once the file is gone", async (): Promise<void> => {
    const { handleMediaRequest } = await import("../src/media.ts");
    fileSystem.disks.set(NS, new Map());

    const response = await handleMediaRequest(mediaRequest(ticket()));

    expect(response.status).toBe(404);
    expect(readS3BytesMock).not.toHaveBeenCalled();
  });
});

describe("routesToMedia", () => {
  it("claims media reads only", async (): Promise<void> => {
    const { routesToMedia } = await import("../src/media.ts");

    expect(routesToMedia("GET", "/v1/media/abc")).toBe(true);
    expect(routesToMedia("HEAD", "/v1/media/abc")).toBe(true);
    expect(routesToMedia("POST", "/v1/media/abc")).toBe(false);
    expect(routesToMedia("GET", "/v1/agents")).toBe(false);
  });
});

function mediaRequest(token: string): CoreRequest {
  return {
    method: "GET",
    path: `/v1/media/${token}`,
    search: "",
    query: new URLSearchParams(),
    headers: {},
    body: "",
    clientIp: "203.0.113.1",
  };
}

function meterRecorder(): Pick<Storage["budgets"], "record"> {
  return {
    record: async function (accountId, usage, source): Promise<void> {
      meterWrites.push({
        accountId: accountId,
        usage: usage,
        ...(source ? { source: source } : {}),
      });
    },
  };
}

function storageWithWorkspace(): Storage {
  return {
    budgets: meterRecorder(),
    workspaceConfigs: {
      getById: async function (accountId: string, workspaceId: string) {
        return accountId === ACCOUNT && workspaceId === "ws_a"
          ? { config: { storage: { provider: "s3" } } }
          : null;
      },
    },
  } as never;
}

function ticket(): string {
  return sealMediaTicket(
    {
      accountId: ACCOUNT,
      workspaceId: "ws_a",
      namespace: NS,
      path: "pics/shot.png",
    },
    SECRET,
  );
}
