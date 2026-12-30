import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { workspaceNamespace } from "../../../packages/convex/model/workspaceRules.ts";
import {
  assertStep,
  pollUntil,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";
import { broodsMcpTools } from "../mcp-client.ts";
import { mountDisk, readText, seenIn } from "./workspace-sharing.ts";

const LARGE_BYTES = 50 * 1024 * 1024;
const BATCH_PATHS = 1500;

// The file API v2: raw bytes through core, paged listing, batch delete, and the links.
export async function workspaceFilesApi(context: VerifyContext): Promise<void> {
  const account = context.account;
  const { accountId } = await account.getAccount();
  const { workspaceId } = await account.createWorkspace({
    name: `files-api-${context.runId}`,
  });
  const text = async (path: string): Promise<string | null> => {
    const response = await account.readWorkspaceFile(workspaceId, path);

    return response ? await response.text() : null;
  };

  const large = new Uint8Array(LARGE_BYTES);
  for (let index = 0; index < large.length; index += 4096)
    large[index] = index % 251;
  await context.measure("write 50 MiB raw", () =>
    account.writeWorkspaceFile(workspaceId, "big.bin", large),
  );
  const stat = await account.statWorkspaceFile(workspaceId, "big.bin");
  const range = await account.readWorkspaceFile(workspaceId, "big.bin", {
    range: { start: 8192, end: 8195 },
  });
  const ranged = new Uint8Array((await range?.arrayBuffer()) ?? []);
  assertStep(
    "a 50 MiB raw PUT stats with its size and version, and a Range read answers 206",
    stat?.size === LARGE_BYTES &&
      stat.etag !== null &&
      range?.status === 206 &&
      ranged.length === 4 &&
      ranged[0] === 8192 % 251,
    JSON.stringify({ stat: stat, status: range?.status }),
  );

  await account.appendWorkspaceFile(workspaceId, "log.txt", "first\n");
  await account.appendWorkspaceFile(workspaceId, "log.txt", "second\n");
  assertStep(
    "two appends land in order",
    (await text("log.txt")) === "first\nsecond\n",
    String(await text("log.txt")),
  );

  const old = await account.statWorkspaceFile(workspaceId, "log.txt");
  await account.appendWorkspaceFile(workspaceId, "log.txt", "third\n");
  const stale = await account
    .writeWorkspaceFile(workspaceId, "log.txt", "stale", {
      ifMatch: old?.etag ?? "",
    })
    .then(
      () => "written",
      (error: unknown) => String(error),
    );
  assertStep(
    "a write naming an old version answers 409 and changes nothing",
    stale.includes("failed with 409") &&
      (await text("log.txt")) === "first\nsecond\nthird\n",
    stale,
  );
  const createOnly = await fetch(
    `${context.edgeUrl}/v1/workspaces/${workspaceId}/file?path=log.txt`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${context.accountSecret}`,
        "If-None-Match": "*",
      },
      body: "replaced",
    },
  );
  assertStep(
    "a create-only write answers 400 and changes nothing",
    createOnly.status === 400 &&
      (await text("log.txt")) === "first\nsecond\nthird\n",
    `${createOnly.status} ${await createOnly.text()}`,
  );

  for (const name of ["a", "b", "c", "d", "e"])
    await account.writeWorkspaceFile(workspaceId, `page/${name}.txt`, name);
  await account.writeWorkspaceFile(workspaceId, "page/deep/f.txt", "f");
  const pages: string[][] = [];
  let cursor: string | undefined;
  do {
    const page = await account.listWorkspaceFilesPage(workspaceId, {
      prefix: "page/",
      delimiter: "/",
      limit: 2,
      ...(cursor ? { cursor: cursor } : {}),
    });
    pages.push(page.files.map((file) => file.path));
    cursor = page.nextCursor;
  } while (cursor && pages.length < 10);
  assertStep(
    "a one-level listing pages through with its cursor",
    JSON.stringify(pages) ===
      JSON.stringify([
        ["page/a.txt", "page/b.txt"],
        ["page/c.txt", "page/d.txt"],
        ["page/deep", "page/e.txt"],
      ]),
    JSON.stringify(pages),
  );

  const paths = Array.from(
    { length: BATCH_PATHS },
    (_, index) => `missing/${index}.txt`,
  );
  paths[0] = "page/a.txt";
  paths[1] = "page/b.txt";
  paths[2] = "../outside";
  const results = await context.measure("batch delete 1,500 paths", () =>
    account.deleteWorkspaceFiles(workspaceId, paths),
  );
  assertStep(
    "a batch delete answers one row per path, with errors for the missing and invalid",
    results.length === BATCH_PATHS &&
      results[0]?.deleted === true &&
      results[1]?.deleted === true &&
      results[2]?.deleted === false &&
      Boolean(results[2]?.error) &&
      results.slice(3).every((row) => !row.deleted && Boolean(row.error)) &&
      (await text("page/a.txt")) === null,
    JSON.stringify(results.slice(0, 4)),
  );

  const link = await account.createWorkspaceDownloadLink(
    workspaceId,
    "big.bin",
    { expiresInSeconds: 3 },
  );
  const linkRange = await fetch(link?.url ?? "", {
    headers: { Range: "bytes=0-3" },
  });
  const linkBytes = new Uint8Array(await linkRange.arrayBuffer());
  const inline = await account.createWorkspaceDownloadLink(
    workspaceId,
    "log.txt",
    { inline: true },
  );
  const shown = await fetch(inline?.url ?? "");
  assertStep(
    "a link serves a Range of a 50 MiB file, and an inline link is shown sandboxed",
    linkRange.status === 206 &&
      linkBytes.length === 4 &&
      shown.ok &&
      (await shown.text()) === "first\nsecond\nthird\n" &&
      shown.headers.get("content-type") === "text/plain; charset=utf-8" &&
      shown.headers.get("content-disposition")?.startsWith("inline") === true &&
      shown.headers.get("content-security-policy")?.includes("sandbox") ===
        true,
    `${linkRange.status} ${shown.status} ${shown.headers.get("content-disposition")}`,
  );
  await Bun.sleep(3_500);
  const expired = await fetch(link?.url ?? "");
  await expired.body?.cancel();
  assertStep(
    "an expired link answers 404",
    expired.status === 404,
    String(expired.status),
  );

  const scratch = mkdtempSync(join(tmpdir(), "broods-files-api-"));
  const mountPath = join(scratch, "mount");
  try {
    await account.writeWorkspaceFile(workspaceId, "owned.txt", "mine", {
      mode: 0o640,
      uid: 1234,
      gid: 5678,
    });
    const mount = mountDisk(
      context.fileSystem,
      await workspaceNamespace(accountId, workspaceId),
      mountPath,
    );
    const stat = (path: string): string =>
      spawnSync("stat", ["-c", "%a %u %g", join(mountPath, path)], {
        encoding: "utf8",
      }).stdout.trim();
    const owner = stat("owned.txt");
    const upload = await account.createWorkspaceUploadLink(
      workspaceId,
      "uploaded/by-link.txt",
    );
    const put = await fetch(upload?.url ?? "", {
      method: "PUT",
      body: "sent with a link\n",
    });
    const stale = await fetch(upload?.url ?? "", {
      method: "PUT",
      headers: { "If-Match": '"an-older-version"' },
      body: "over an edit made in between\n",
    });
    assertStep(
      "an upload link's PUT that names an older version is refused",
      stale.status === 409,
      `${stale.status} ${await stale.text()}`,
    );
    const seenMs = await seenIn(
      async () =>
        readText(join(mountPath, "uploaded/by-link.txt")) ===
        "sent with a link\n",
    );
    assertStep(
      `mode, uid and gid show in a mount's stat, and an upload link's PUT is read by the mount (in ${seenMs} ms)`,
      mount.ok &&
        owner === "640 1234 5678" &&
        put.status === 204 &&
        seenMs >= 0,
      JSON.stringify({ mount: mount.detail, owner: owner, put: put.status }),
    );
    await account.writeWorkspaceFile(workspaceId, "owned.txt", "mine again");
    await account.writeWorkspaceFile(workspaceId, "plain.txt", "new");
    const writtenMs = await seenIn(
      async () => readText(join(mountPath, "plain.txt")) === "new",
    );
    const modes = ["plain.txt", "uploaded/by-link.txt", "owned.txt"].map(
      (path) => stat(path).split(" ")[0],
    );
    assertStep(
      "a file made by the raw API or a link is writable by every sandbox user, and a rewrite keeps the mode a file has",
      writtenMs >= 0 && modes.join() === "666,666,640",
      modes.join(),
    );
    let seen = 0;
    // The ledger is read oldest first, and other cases write to it too.
    const audited = await pollUntil(
      { initialIntervalMs: 50, maxIntervalMs: 500, timeoutMs: 15_000 },
      async () => {
        const { events } = await account.audit.list({
          since: seen,
          limit: 500,
        });
        seen = events.at(-1)?.seq ?? seen;

        return (
          events.find(
            (event) =>
              event.action === "file-uploaded" &&
              event.resource.id === workspaceId &&
              event.resource.name === "plain.txt",
          ) ?? null
        );
      },
    );
    assertStep(
      "a raw write leaves the audit event an upload leaves",
      audited?.actor.kind === "apiAccountSecret",
      JSON.stringify(audited),
    );
    const invented = `agent/fs-${"0".repeat(40)}/x.txt`;
    const refused = await account
      .writeWorkspaceFile(workspaceId, invented, "lost")
      .then(
        (): string => "written",
        (error: unknown): string => String(error),
      );
    assertStep(
      "a write into an isolated folder nobody has yet is refused, not put in the shared files",
      refused.includes("does not exist yet"),
      refused,
    );
  } finally {
    unmountWorkspace(mountPath);
    rmSync(scratch, { recursive: true, force: true });
  }

  const tools = await broodsMcpTools(context);
  try {
    const call = async (args: Record<string, unknown>): Promise<unknown> => {
      const result = await tools.call("workspace-file", {
        workspaceId: workspaceId,
        ...args,
      });
      if (result.isError) throw new Error(result.text);

      return JSON.parse(result.text);
    };
    await call({
      action: "write",
      path: "mcp/note.txt",
      content: "hello",
      confirm: true,
    });
    await call({
      action: "append",
      path: "mcp/note.txt",
      content: " world",
      confirm: true,
    });
    const read = (await call({
      action: "read",
      path: "mcp/note.txt",
      start: 6,
    })) as { text: string };
    const listed = (await call({
      action: "list",
      prefix: "mcp/",
      limit: 10,
    })) as { files: { path: string }[] };
    const shared = (await call({
      action: "link",
      path: "mcp/note.txt",
      inline: true,
      confirm: true,
    })) as { url: string };
    const removed = (await call({
      action: "delete",
      paths: ["mcp/note.txt"],
      confirm: true,
    })) as { deleted: boolean }[];
    assertStep(
      "broods mcp's workspace-file tool writes, appends, reads a range, lists, links and deletes",
      read.text === "world" &&
        listed.files.map((file) => file.path).join() === "mcp/note.txt" &&
        shared.url.includes("/v1/downloads/") &&
        removed[0]?.deleted === true,
      JSON.stringify({ read: read, listed: listed }),
    );
  } finally {
    await tools.close();
  }

  await account.deleteWorkspace(workspaceId, { purge: true });
}
