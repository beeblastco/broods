import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import memoryTool, {
  type MemoryToolContext,
} from "../../../../apps/core/src/harness/tools/memory.tool.ts";
import type { ResolvedWorkspace } from "../../../../apps/core/src/shared/workspaces.ts";
import {
  startFakeFileSystem,
  type FakeFileSystem,
} from "../../../../apps/core/tests/helpers/file-system.ts";

const ORIGINAL_ENV = { ...process.env };
const CONVERSATION = "acct:acct_1:agent:a1:slack:T1:C1:171.0";

let fileSystem: FakeFileSystem;

beforeEach((): void => {
  fileSystem = startFakeFileSystem();
});

afterEach((): void => {
  fileSystem.stop();
  process.env = { ...ORIGINAL_ENV };
});

function workspace(
  overrides: Partial<ResolvedWorkspace> = {},
): ResolvedWorkspace {
  return {
    name: "notes",
    workspaceId: "ws_1",
    namespace: "fs-1",
    config: { storage: { provider: "s3" } },
    sandbox: { provider: "lambda" },
    ...overrides,
  };
}

function stored(path: string): string {
  return new TextDecoder().decode(fileSystem.disks.get("fs-1")?.get(path));
}

function save(
  input: object,
  target: ResolvedWorkspace = workspace(),
): Promise<unknown> {
  const context: MemoryToolContext = {
    workspaces: [target],
    conversationKey: CONVERSATION,
  };

  return Promise.resolve(
    memoryTool(context).memory_save?.execute?.(input, {
      toolCallId: "call_1",
      messages: [],
    }),
  );
}

const FACT = { title: "Team Lead", description: "Ana leads it", content: "x" };

describe("memoryTool execute", (): void => {
  test("a read-only workspace cannot remember", async (): Promise<void> => {
    await expect(save(FACT, workspace({ sandbox: undefined }))).rejects.toThrow(
      "workspace is read-only",
    );
  });

  test("a workspace with the memory harness off is refused", async (): Promise<void> => {
    await expect(
      save(
        FACT,
        workspace({
          config: {
            storage: { provider: "s3" },
            harness: { memory: { enabled: false } },
          },
        }),
      ),
    ).rejects.toThrow("memory harness is disabled for workspace notes");
  });

  test("a title that is only brackets is empty", async (): Promise<void> => {
    await expect(save({ ...FACT, title: " [ ] " })).rejects.toThrow(
      "title must not be empty",
    );
  });

  test("a blank description is refused", async (): Promise<void> => {
    await expect(save({ ...FACT, description: "  " })).rejects.toThrow(
      "description must not be empty",
    );
  });

  test("an entry is saved with its type and origin", async (): Promise<void> => {
    expect(await save({ ...FACT, type: "user" })).toBe(
      "Saved memory memory/team-lead.md (indexed in memory/MEMORY.md)",
    );

    const entry = stored("memory/team-lead.md");
    expect(entry).toContain("  type: user");
    expect(entry).toContain("  originSessionId: slack:T1:C1");
    expect(stored("memory/MEMORY.md")).toBe(
      "# Memory Index\n- [Team Lead](team-lead.md) — Ana leads it\n",
    );
  });

  test("an unknown type is saved as a project memory", async (): Promise<void> => {
    await save({ ...FACT, type: "other" });

    expect(stored("memory/team-lead.md")).toContain("  type: project");
  });

  test("a failed save reports the file server's words", async (): Promise<void> => {
    fileSystem.before = (method, path): Response | undefined =>
      method === "PUT" && path.includes("team-lead.md")
        ? Response.json({ error: "the disk is locked" }, { status: 409 })
        : undefined;

    await expect(save(FACT)).rejects.toThrow("the disk is locked");
    expect(stored("memory/MEMORY.md")).toBe("");
  });
});
