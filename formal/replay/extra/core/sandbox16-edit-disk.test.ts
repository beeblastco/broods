import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import editTool from "../../../../apps/core/src/harness/tools/edit.tool.ts";
import type { SandboxToolContext } from "../../../../apps/core/src/harness/tools/filesystem-utils.ts";
import {
  startFakeFileSystem,
  type FakeFileSystem,
} from "../../../../apps/core/tests/helpers/file-system.ts";

const ORIGINAL_ENV = { ...process.env };

const CONTEXT = {
  workspaces: [
    {
      name: "project",
      workspaceId: "ws_a",
      namespace: "fs-test",
      config: {},
      sandbox: { provider: "worker", network: { mode: "deny-all" } },
    },
  ],
} as unknown as SandboxToolContext;

let fileSystem: FakeFileSystem;

beforeEach((): void => {
  fileSystem = startFakeFileSystem();
});

afterEach((): void => {
  fileSystem.stop();
  process.env = { ...ORIGINAL_ENV };
});

function holds(path: string, text: string): void {
  fileSystem.disks.set(
    "fs-test",
    new Map([[path, new TextEncoder().encode(text)]]),
  );
}

function stored(path: string): string {
  return new TextDecoder().decode(fileSystem.disks.get("fs-test")?.get(path));
}

async function edit(input: {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
  file_path?: string;
}): Promise<unknown> {
  return await editTool(CONTEXT).edit?.execute?.(
    { file_path: "a.ts", ...input },
    { toolCallId: "call_1", messages: [] },
  );
}

describe("editOnDisk", (): void => {
  test("an empty old_string is refused", async (): Promise<void> => {
    await expect(edit({ old_string: "", new_string: "x" })).rejects.toThrow(
      "old_string must not be empty",
    );
  });

  test("an unchanged string is refused", async (): Promise<void> => {
    await expect(
      edit({ old_string: "same", new_string: "same" }),
    ).rejects.toThrow("old_string and new_string are identical");
  });

  test("a missing file is reported", async (): Promise<void> => {
    fileSystem.disks.set("fs-test", new Map());
    await expect(edit({ old_string: "a", new_string: "b" })).rejects.toThrow(
      "Error: file not found: a.ts",
    );
  });

  test("a missing old_string is refused", async (): Promise<void> => {
    holds("a.ts", "one two");
    await expect(
      edit({ old_string: "three", new_string: "b" }),
    ).rejects.toThrow("old_string not found in a.ts");
  });

  test("a repeated old_string needs replace_all", async (): Promise<void> => {
    holds("a.ts", "x x");
    await expect(edit({ old_string: "x", new_string: "y" })).rejects.toThrow(
      "not unique (2 matches)",
    );
    expect(stored("a.ts")).toBe("x x");
  });

  test("replace_all rewrites every match", async (): Promise<void> => {
    holds("a.ts", "x x");
    expect(
      await edit({ old_string: "x", new_string: "y", replace_all: true }),
    ).toBe("Edited a.ts (2 replacements)");
    expect(stored("a.ts")).toBe("y y");
  });

  test("one match is replaced in a nested file", async (): Promise<void> => {
    holds("src/a.ts", "const a = 1;");
    expect(
      await edit({ file_path: "src/a.ts", old_string: "1", new_string: "2" }),
    ).toBe("Edited src/a.ts (1 replacement)");
    expect(stored("src/a.ts")).toBe("const a = 2;");
  });

  test("a folder is not a file to edit", async (): Promise<void> => {
    holds("a.ts/inner.ts", "x");
    await expect(edit({ old_string: "x", new_string: "y" })).rejects.toThrow(
      "Error: file not found: a.ts",
    );
  });
});
