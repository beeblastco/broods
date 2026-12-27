import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import type { WorkspaceStorageConfig } from "../../../../apps/core/src/shared/domain/workspace-config.ts";
import type { S3ObjectInfo } from "../../../../apps/core/src/shared/s3.ts";
import type { ResolvedWorkspace } from "../../../../apps/core/src/shared/workspaces.ts";
import {
  startFakeFileSystem,
  type FakeFileSystem,
} from "../../../../apps/core/tests/helpers/file-system.ts";

const S3_PATH = import.meta.resolve("../../../../apps/core/src/shared/s3.ts");
const realS3 = await import(S3_PATH);
const ORIGINAL_ENV = { ...process.env };
const NAMESPACE = "fs-agent15";
const SKILL_TEXT =
  "---\nname: report-skill\ndescription: Builds reports\n---\n\nWrite the report.\n";

let listings: Record<string, S3ObjectInfo[]> = {};
let fileSystem: FakeFileSystem | undefined;

await mock.module(S3_PATH, (): object => ({
  ...realS3,
  readS3Text: async (): Promise<string> => SKILL_TEXT,
  readS3TextHead: async (): Promise<string> => SKILL_TEXT,
  readS3Bytes: async (): Promise<Uint8Array> =>
    new TextEncoder().encode(SKILL_TEXT),
  listS3Prefix: async (
    _bucket: string,
    prefix: string,
  ): Promise<S3ObjectInfo[]> => listings[prefix] ?? [],
}));

const { loadConfiguredSkillPrompt } =
  await import("../../../../apps/core/src/harness/skills.ts");

function object(key: string): S3ObjectInfo {
  return { key: key, size: 10, etag: "etag" } as S3ObjectInfo;
}

function workspace(storage: WorkspaceStorageConfig): ResolvedWorkspace {
  return {
    name: "default",
    workspaceId: "ws_agent15",
    namespace: NAMESPACE,
    config: { storage: storage },
  };
}

beforeEach((): void => {
  process.env.SKILLS_BUCKET_NAME = "agent15-skills";
  delete process.env.FILESYSTEM_BUCKET_NAME;
  listings = {};
});

afterEach((): void => {
  fileSystem?.stop();
  fileSystem = undefined;
  process.env = { ...ORIGINAL_ENV };
});

describe("loadConfiguredSkillPrompt", (): void => {
  test("refuses a run with no account", async (): Promise<void> => {
    await expect(
      loadConfiguredSkillPrompt(
        undefined,
        ["acct_one/report-skill"],
        "acct_one/report-skill",
      ),
    ).rejects.toThrow("Skills require an account-scoped run");
  });

  test("a deployment with no file server cannot stage a skill", async (): Promise<void> => {
    listings["acct_one/report-skill/"] = [
      object("acct_one/report-skill/SKILL.md"),
    ];

    await expect(
      loadConfiguredSkillPrompt(
        "acct_one",
        ["acct_one/report-skill"],
        "acct_one/report-skill",
        [],
        workspace({ provider: "s3" }),
      ),
    ).rejects.toThrow("This deployment has no file server");
  });

  test("stages the bundle whole with SKILL.md first and drops stale files", async (): Promise<void> => {
    fileSystem = startFakeFileSystem();
    const staged = new TextEncoder().encode("stale");
    fileSystem.disks.set(
      NAMESPACE,
      new Map([[".claude/skills/report-skill/old.txt", staged]]),
    );
    listings["acct_one/report-skill/"] = [
      object("acct_one/report-skill/scripts/b.py"),
      object("acct_one/report-skill/notes/"),
      object("acct_one/report-skill/SKILL.md"),
      object("acct_one/report-skill/scripts/a.py"),
    ];
    const result = await loadConfiguredSkillPrompt(
      "acct_one",
      ["acct_one/report-skill"],
      "acct_one/report-skill",
      [],
      workspace({ provider: "s3" }),
    );

    expect(result.stagedPath).toBe(".claude/skills/report-skill");
    expect(result.stagedFiles).toEqual([
      "SKILL.md",
      "scripts/a.py",
      "scripts/b.py",
    ]);
    expect([...(fileSystem.disks.get(NAMESPACE)?.keys() ?? [])].sort()).toEqual(
      [
        ".agents/skills/report-skill/SKILL.md",
        ".agents/skills/report-skill/scripts/a.py",
        ".agents/skills/report-skill/scripts/b.py",
        ".claude/skills/report-skill/SKILL.md",
        ".claude/skills/report-skill/scripts/a.py",
        ".claude/skills/report-skill/scripts/b.py",
      ],
    );
  });
});
