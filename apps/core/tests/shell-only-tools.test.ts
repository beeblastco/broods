import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  fakeByeol,
  type FakeByeol,
} from "../../cloudflare-worker/tests/fake-byeol.ts";
import editTool from "../src/harness/tools/edit.tool.ts";
import globTool from "../src/harness/tools/glob.tool.ts";
import memoryDeleteTool from "../src/harness/tools/memory-delete.tool.ts";
import memoryTool from "../src/harness/tools/memory.tool.ts";
import readTool from "../src/harness/tools/read.tool.ts";
import writeTool from "../src/harness/tools/write.tool.ts";
import type { SandboxToolContext } from "../src/harness/tools/filesystem-utils.ts";

const ORIGINAL_ENV = { ...process.env };
const byeol: FakeByeol = fakeByeol(
  "fs-test",
  "admin-secret-0123456789abcdef0123456789",
);
const server = Bun.serve({
  port: 0,
  fetch: (request): Promise<Response> => byeol.handle(request),
});

// No CLOUDFLARE_WORKER_URL: a command sent to the sandbox would fail the tool.
beforeAll((): void => {
  delete process.env.CLOUDFLARE_WORKER_URL;
  process.env.BYEOL_URL = server.url.origin;
  process.env.BYEOL_ADMIN_SECRET = "admin-secret-0123456789abcdef0123456789";
});

afterAll(async (): Promise<void> => {
  process.env = ORIGINAL_ENV;
  await server.stop(true);
});

const context = {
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
type Runnable = { execute(input: Record<string, unknown>): Promise<unknown> };

describe("file tools on a worker workspace go to Byeol from core", () => {
  it("write, edit, read and glob the disk with nothing run in the sandbox", async () => {
    byeol.write("bin/run.sh", "echo a\n", 0o777);
    const write = writeTool(context).write as unknown as Runnable;
    const edit = editTool(context).edit as unknown as Runnable;
    const read = readTool(context).read as unknown as Runnable;
    const glob = globTool(context).glob as unknown as Runnable;

    const wrote = await write.execute({
      file_path: "src/a.ts",
      content: "const a = 1;\nconst b = 1;\n",
    });
    const edited = await edit.execute({
      file_path: "src/a.ts",
      old_string: "a = 1",
      new_string: "a = 2",
    });
    await edit.execute({
      file_path: "bin/run.sh",
      old_string: "a",
      new_string: "b",
    });

    expect(String(wrote)).toBe("Wrote src/a.ts (26 bytes)");
    expect(String(edited)).toBe("Edited src/a.ts (1 replacement)");
    expect(byeol.read("src/a.ts")).toBe("const a = 2;\nconst b = 1;\n");
    expect(byeol.mode("bin/run.sh")).toBe(0o777);
    expect(String(await read.execute({ file_path: "src/a.ts" }))).toBe(
      "     1\tconst a = 2;\n     2\tconst b = 1;\n",
    );
    expect(String(await glob.execute({ pattern: "**/*.ts" }))).toBe(
      "src/a.ts\n",
    );
    await expect(
      edit.execute({
        file_path: "src/a.ts",
        old_string: "const",
        new_string: "let",
      }),
    ).rejects.toThrow("not unique");
  });

  it("an edit refuses a file another writer changed after it was read, and keeps their change", async () => {
    const edit = editTool(context).edit as unknown as Runnable;
    byeol.write("race.txt", "one\ntwo\n");
    byeol.afterCall = (call): void => {
      if (call !== "GET file race.txt") return;
      byeol.afterCall = undefined;
      byeol.write("race.txt", "one\ntwo\nthree\n");
    };

    await expect(
      edit.execute({
        file_path: "race.txt",
        old_string: "two",
        new_string: "2",
      }),
    ).rejects.toThrow(
      "Error: race.txt changed since it was read; read it again and retry",
    );
    expect(byeol.read("race.txt")).toBe("one\ntwo\nthree\n");
    await edit.execute({
      file_path: "race.txt",
      old_string: "two",
      new_string: "2",
    });
    expect(byeol.read("race.txt")).toBe("one\n2\nthree\n");
  });

  it("an edit keeps a file's byte order mark", async () => {
    const edit = editTool(context).edit as unknown as Runnable;
    byeol.write("bom.csv", "\uFEFFname,age\n");

    await edit.execute({
      file_path: "bom.csv",
      old_string: "age",
      new_string: "years",
    });

    expect(byeol.read("bom.csv")).toBe("\uFEFFname,years\n");
  });

  it("a write keeps an existing file's mode and gives a new one the shared mode", async () => {
    const write = writeTool(context).write as unknown as Runnable;
    byeol.write("private.txt", "old\n", 0o600);

    await write.execute({ file_path: "private.txt", content: "new\n" });
    await write.execute({ file_path: "made.txt", content: "made\n" });

    expect(byeol.mode("private.txt")).toBe(0o600);
    expect(byeol.mode("made.txt")).toBe(0o666);
  });

  it("memory_save and memory_delete keep the file and its index line together, with no sync to run", async () => {
    const save = memoryTool({ ...context, conversationKey: "api:conv_1" })
      .memory_save as unknown as Runnable;
    const remove = memoryDeleteTool(context)
      .memory_delete as unknown as Runnable;
    // Another save lands its line between this save's read of the index and its write.
    byeol.afterCall = (call): void => {
      if (call !== "GET file memory/MEMORY.md") return;
      byeol.afterCall = undefined;
      byeol.write(
        "memory/MEMORY.md",
        "# Memory Index\n- [Other](other.md) — theirs\n",
      );
    };

    expect(
      await save.execute({
        title: "Launch owner",
        description: "Dana owns launch",
        content: "Dana",
      }),
    ).toBe("Saved memory memory/launch-owner.md (indexed in memory/MEMORY.md)");
    expect(byeol.read("memory/MEMORY.md")).toBe(
      "# Memory Index\n- [Other](other.md) — theirs\n- [Launch owner](launch-owner.md) — Dana owns launch\n",
    );
    expect(byeol.read("memory/launch-owner.md")).toContain("\nDana\n");

    expect(await remove.execute({ title: "Launch owner" })).toBe(
      "Deleted memory memory/launch-owner.md and removed its line from memory/MEMORY.md.",
    );
    expect(byeol.read("memory/MEMORY.md")).toBe(
      "# Memory Index\n- [Other](other.md) — theirs\n",
    );
    expect(byeol.read("memory/launch-owner.md")).toBeNull();
    await expect(remove.execute({ title: "Launch owner" })).rejects.toThrow(
      "Error: no memory at memory/launch-owner.md",
    );
  });
});
