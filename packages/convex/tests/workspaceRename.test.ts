import {
  CopyObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { renameWorkspacePath } from "../model/workspaceFs";
import { workspaceNamespace } from "../model/workspaceRules";

const fake = vi.hoisted(() => ({
  objects: new Map<string, string>(),
  calls: [] as string[],
  inFlight: 0,
  peakInFlight: 0,
  refused: "",
}));

vi.mock("../model/aws", () => ({
  assumeScopedS3Credentials: vi.fn(),
  s3Client: vi.fn(async () => ({
    send: async (command: object): Promise<object> => {
      fake.inFlight += 1;
      fake.peakInFlight = Math.max(fake.peakInFlight, fake.inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      fake.inFlight -= 1;

      return answer(command);
    },
  })),
}));

const REF = { accountId: "account_a", workspaceId: "workspace_a" };
const ROOT = `${await workspaceNamespace(REF.accountId, REF.workspaceId)}/`;

beforeEach(() => {
  vi.stubEnv("FILESYSTEM_BUCKET_NAME", "managed-workspace-bucket");
  fake.objects.clear();
  fake.calls.length = 0;
  fake.peakInFlight = 0;
  fake.refused = "";
});

afterEach(() => {
  vi.unstubAllEnvs();
});

test("a folder rename writes each marker once and deletes after the last copy", async () => {
  fillSource();

  expect(await renameWorkspacePath(REF, "src", "lib")).toBe(41);

  const markers = fake.calls.filter((call) => call.startsWith("put"));
  expect(markers.sort()).toEqual([
    `put ${ROOT}`,
    `put ${ROOT}lib/`,
    `put ${ROOT}lib/d0/`,
    `put ${ROOT}lib/d1/`,
  ]);
  expect(
    fake.calls.findLastIndex((call) => call.startsWith("copy")),
  ).toBeLessThan(fake.calls.findIndex((call) => call.startsWith("delete")));
  expect(fake.peakInFlight).toBe(16);
  expect(fake.objects.get(`${ROOT}lib/d1/f39`)).toBe("39");
  expect(sources()).toBe(0);
});

test("a refused copy deletes no source and leaves no call running", async () => {
  fillSource();
  fake.refused = `copy ${ROOT}lib/d0/f4`;

  await expect(renameWorkspacePath(REF, "src", "lib")).rejects.toThrow(
    "AccessDenied",
  );

  expect(fake.inFlight).toBe(0);
  expect(sources()).toBe(41);
  const started = fake.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(fake.calls.length).toBe(started);
  expect(started).toBeLessThan(41);
});

test("a refused delete fails the rename but still deletes the other sources", async () => {
  fillSource();
  fake.refused = `delete ${ROOT}src/d0/f0`;

  await expect(renameWorkspacePath(REF, "src", "lib")).rejects.toThrow(
    "AccessDenied",
  );

  expect(sources()).toBe(1);
});

test("a folder moved up into its parent copies in key order", async () => {
  fake.objects.set(`${ROOT}a/b/b/x`, "inner");
  fake.objects.set(`${ROOT}a/b/x`, "outer");

  await renameWorkspacePath(REF, "a/b", "a");

  expect(fake.calls.filter((call) => call.startsWith("copy"))).toEqual([
    `copy ${ROOT}a/b/x`,
    `copy ${ROOT}a/x`,
  ]);
  expect(fake.peakInFlight).toBeLessThan(4);
});

// 40 files in two folders, the first of which has its own marker.
function fillSource(): void {
  fake.objects.set(`${ROOT}src/d0/`, "");
  for (let index = 0; index < 40; index += 1) {
    fake.objects.set(`${ROOT}src/d${index % 2}/f${index}`, String(index));
  }
}

function answer(command: object): object {
  if (command instanceof ListObjectsV2Command) {
    const prefix = command.input.Prefix ?? "";
    const keys = [...fake.objects.keys()].filter((key) =>
      key.startsWith(prefix),
    );

    return { Contents: keys.sort().map((key) => ({ Key: key })) };
  }
  if (command instanceof HeadObjectCommand) {
    if (fake.objects.has(command.input.Key ?? "")) return { ContentLength: 1 };
    throw Object.assign(new Error("missing"), { name: "NotFound" });
  }
  if (command instanceof PutObjectCommand) {
    fake.calls.push(`put ${command.input.Key}`);
    fake.objects.set(command.input.Key ?? "", "");

    return {};
  }
  if (command instanceof CopyObjectCommand) {
    const { CopySource: source = "", Key: key = "" } = command.input;
    fake.calls.push(`copy ${key}`);
    refuse(`copy ${key}`);
    const content = fake.objects.get(source.slice(source.indexOf("/") + 1));
    fake.objects.set(key, content ?? "missing");

    return {};
  }
  if (!(command instanceof DeleteObjectCommand)) {
    throw new Error(`unexpected ${command.constructor.name}`);
  }
  fake.calls.push(`delete ${command.input.Key}`);
  refuse(`delete ${command.input.Key}`);
  fake.objects.delete(command.input.Key ?? "");

  return {};
}

function refuse(call: string): void {
  if (call === fake.refused) throw new Error("AccessDenied");
}

function sources(): number {
  return [...fake.objects.keys()].filter((key) => key.startsWith(`${ROOT}src/`))
    .length;
}
