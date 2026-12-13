import {
  BroodsAccountClient,
  BroodsGitError,
} from "../../../packages/broods/src/account.ts";
import { GIT_ZERO_SHA } from "../../../packages/convex/model/gitRepos.ts";
import { assertStep, type VerifyContext } from "../harness.ts";
import { broodsMcpTools } from "../mcp-client.ts";

const AUTHOR = { name: "verify", email: "verify@example.com" };

// Commits and reads with no clone, on an SDK client whose only transport is the fetch it is given.
export async function gitCommitApi(context: VerifyContext): Promise<void> {
  let calls = 0;
  const client = new BroodsAccountClient({
    baseUrl: context.edgeUrl,
    accountSecret: context.accountSecret,
    fetch: Object.assign(
      (
        input: string | URL | Request,
        init?: RequestInit,
      ): Promise<Response> => {
        calls++;

        return fetch(input, init);
      },
      { preconnect: fetch.preconnect },
    ),
  });
  const name = `commits-${context.runId}`;
  await client.createRepo({ name: name });

  const first = await client.commitRepo(name, {
    branch: "main",
    message: "two files",
    author: AUTHOR,
    expectedHead: GIT_ZERO_SHA,
    files: [
      { path: "src/app.ts", content: "export const one = 1;\n" },
      {
        path: "bin/run.sh",
        content: Buffer.from("#!/bin/sh\necho hi\n").toString("base64"),
        encoding: "base64",
        mode: "100755",
      },
    ],
  });
  const tree = await client.repoTree(name, { path: "bin" });
  assertStep(
    "a commit of two files lands with no clone",
    first.parent === null &&
      tree.entries[0]?.name === "run.sh" &&
      tree.entries[0].mode === "100755",
    JSON.stringify(tree),
  );

  const second = await client.commitRepo(name, {
    branch: "main",
    message: "change and delete",
    author: AUTHOR,
    expectedHead: first.commit,
    files: [
      { path: "src/app.ts", content: "export const one = 2;\n" },
      { path: "bin/run.sh", delete: true },
    ],
  });
  const stale = await client
    .commitRepo(name, {
      branch: "main",
      message: "stale",
      author: AUTHOR,
      expectedHead: first.commit,
      files: [{ path: "late.txt", content: "late\n" }],
    })
    .then(
      (): null => null,
      (err: unknown): BroodsGitError | null =>
        err instanceof BroodsGitError ? err : null,
    );
  assertStep(
    "a stale expectedHead answers 409 head_mismatch with the head",
    stale?.status === 409 &&
      stale.code === "head_mismatch" &&
      stale.currentHead === second.commit,
    String(stale?.message),
  );

  const refusals = await Promise.all(
    [
      { path: "src/app.ts/inner", content: "x" },
      { path: "missing.txt", delete: true as const },
      { path: "../escape", content: "x" },
    ].map((file) =>
      client
        .commitRepo(name, {
          branch: "main",
          message: "refused",
          author: AUTHOR,
          files: [file],
        })
        .then(
          (): string => "committed",
          (err: unknown): string =>
            err instanceof BroodsGitError ? (err.code ?? "") : String(err),
        ),
    ),
  );
  assertStep(
    "a write under a file, a missing delete and a path escape are refused",
    refusals.join(",") === "path_conflict,path_not_found,bad_request",
    refusals.join(","),
  );
  const unknownBase = await client
    .commitRepo(name, {
      branch: "feature",
      message: "from nowhere",
      author: AUTHOR,
      baseRef: "no-such-ref",
      files: [{ path: "f.txt", content: "f" }],
    })
    .then(
      (): string => "committed",
      (err: unknown): string =>
        err instanceof BroodsGitError
          ? `${err.status} ${err.code}`
          : String(err),
    );
  assertStep(
    "a branch from an unknown baseRef answers 422 base_ref_not_found",
    unknownBase === "422 base_ref_not_found",
    unknownBase,
  );
  await client.commitRepo(name, {
    branch: "feature",
    message: "feature work",
    author: AUTHOR,
    baseRef: "main",
    files: [{ path: "feature.txt", content: "new\n" }],
  });

  const comparison = await client.compareRepo(name, "main", "feature", {
    patch: true,
  });
  assertStep(
    "compare shows the branch one ahead with its diff",
    comparison.ahead === 1 &&
      comparison.behind === 0 &&
      comparison.mergeBase === second.commit &&
      comparison.files.some(
        (f) => f.path === "feature.txt" && f.status === "A",
      ) &&
      comparison.patch?.includes("+new") === true,
    JSON.stringify(comparison),
  );
  const log = await client.repoLog(name, { limit: 1 });
  const next = await client.repoLog(name, {
    limit: 1,
    cursor: log.nextCursor ?? "",
  });
  const file = await client.readRepoFile(name, "src/app.ts", {
    ref: first.commit,
  });
  assertStep(
    "log pages newest first and a file reads at an older ref",
    log.commits[0]?.sha === second.commit &&
      next.commits[0]?.sha === first.commit &&
      (await file?.text()) === "export const one = 1;\n",
    JSON.stringify({ log: log, next: next }),
  );
  assertStep(
    "every SDK call went through the fetch it was given",
    calls >= 10,
    `${calls} calls`,
  );

  const mcp = await broodsMcpTools(context);
  const viaMcp = await mcp.call("repos", {
    action: "commit",
    repo: name,
    branch: "main",
    message: "from mcp",
    author: AUTHOR,
    files: [{ path: "mcp.txt", content: "mcp\n" }],
  });
  const read = await mcp.call("repos", {
    action: "read",
    repo: name,
    path: "mcp.txt",
  });
  await mcp.close();
  assertStep(
    "the MCP repos tool commits and reads",
    !viaMcp.isError &&
      (JSON.parse(read.text) as { text?: string }).text === "mcp\n",
    `${viaMcp.text}\n${read.text}`,
  );
}
