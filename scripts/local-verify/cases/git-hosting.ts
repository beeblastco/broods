import { createHash, randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { broodsCli } from "../cli.ts";
import { gitBasicAuth, gitClient, p50 } from "../git.ts";
import { assertStep, pollUntil, type VerifyContext } from "../harness.ts";
import { broodsMcpTools } from "../mcp-client.ts";

const TIMING_RUNS = 7;

// Git over HTTPS on a repo's own disk: clone, push, a blobless clone, Git LFS, the credential
// helper, and the tokens git takes: read cannot push, expired and revoked are refused.
export async function gitHosting(context: VerifyContext): Promise<void> {
  const name = `hosting-${context.runId}`;
  const created = await broodsCli(context, ["repo", "create", name]);
  const repo = JSON.parse(created.stdout) as {
    repoId: string;
    remoteUrl: string;
  };
  assertStep(
    "broods repo create makes a repo with a remote URL",
    created.status === 0 && repo.remoteUrl.endsWith(`/${name}.git`),
    created.stderr || created.stdout,
  );
  const mcp = await broodsMcpTools(context);
  const listed = await mcp.call("repos", { action: "list" });
  await mcp.close();
  assertStep(
    "the MCP repos tool lists it",
    !listed.isError && listed.text.includes(repo.repoId),
    listed.text,
  );

  const pusher = gitClient(context);
  try {
    const cloned = pusher.run(pusher.home, ["clone", repo.remoteUrl, "work"]);
    const work = join(pusher.home, "work");
    assertStep(
      "the credential helper clones the empty repo with a broods login",
      cloned.status === 0,
      cloned.output,
    );
    assertStep(
      "no token lands in .git/config",
      !readFileSync(join(work, ".git", "config"), "utf8").includes("bgt_"),
      "the clone's config holds a token",
    );

    const lfsBytes = randomBytes(200_000);
    const oid = createHash("sha256").update(lfsBytes).digest("hex");
    const writer = await context.account.createRepoToken(name, { write: true });
    const lfs = `${repo.remoteUrl}/info/lfs/objects`;
    const batch = await fetch(`${lfs}/batch`, {
      method: "POST",
      headers: {
        Authorization: gitBasicAuth(writer.token),
        Accept: "application/vnd.git-lfs+json",
        "Content-Type": "application/vnd.git-lfs+json",
      },
      body: JSON.stringify({
        operation: "upload",
        transfers: ["basic"],
        objects: [{ oid: oid, size: lfsBytes.byteLength }],
      }),
    });
    const offered = (await batch.json()) as {
      objects: {
        actions?: { upload?: { href: string; header: Record<string, string> } };
      }[];
    };
    const upload = offered.objects[0]?.actions?.upload;
    assertStep(
      "the LFS batch API offers an upload",
      batch.status === 200 && upload !== undefined,
      JSON.stringify(offered),
    );
    const put = await fetch(upload.href, {
      method: "PUT",
      headers: upload.header,
      body: lfsBytes,
    });
    assertStep(
      "the LFS object uploads",
      put.status === 200,
      `status ${put.status}`,
    );

    writeFileSync(join(work, "README.md"), "# hosted\n");
    writeFileSync(
      join(work, "model.bin"),
      `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${lfsBytes.byteLength}\n`,
    );
    pusher.run(work, ["add", "."]);
    pusher.run(work, ["commit", "-m", "first"]);
    const pushed = pusher.run(work, ["push", "origin", "HEAD:main"]);
    assertStep("git push lands a commit", pushed.status === 0, pushed.output);

    const reader = gitClient(context);
    const blobless = reader.run(reader.home, [
      "clone",
      "--filter=blob:none",
      repo.remoteUrl,
      "copy",
    ]);
    assertStep(
      "a blobless clone elsewhere gets the commit",
      blobless.status === 0 &&
        readFileSync(join(reader.home, "copy", "README.md"), "utf8") ===
          "# hosted\n",
      blobless.output,
    );
    const download = await fetch(`${lfs}/batch`, {
      method: "POST",
      headers: {
        Authorization: gitBasicAuth(writer.token),
        "Content-Type": "application/vnd.git-lfs+json",
      },
      body: JSON.stringify({
        operation: "download",
        objects: [{ oid: oid, size: lfsBytes.byteLength }],
      }),
    });
    const href = (
      (await download.json()) as {
        objects: { actions?: { download?: { href: string } } }[];
      }
    ).objects[0]?.actions?.download?.href;
    const fetched = href
      ? await fetch(href, {
          headers: { Authorization: gitBasicAuth(writer.token) },
        })
      : null;
    assertStep(
      "the LFS object downloads byte for byte",
      fetched !== null &&
        Buffer.from(await fetched.arrayBuffer()).equals(lfsBytes),
      `href ${href}`,
    );
    const resolved = await context.account.readRepoFile(name, "model.bin", {
      lfs: "resolve",
    });
    assertStep(
      "the read API resolves the LFS pointer to its content",
      resolved !== null &&
        Buffer.from(await resolved.arrayBuffer()).equals(lfsBytes),
      "read API answered the pointer",
    );
    rmSync(reader.home, { recursive: true, force: true });

    const readOnly = await context.account.createRepoToken(name);
    const fixed = gitClient(context, { BROODS_GIT_TOKEN: readOnly.token });
    const viaRead = fixed.run(fixed.home, ["clone", repo.remoteUrl, "ro"]);
    writeFileSync(join(fixed.home, "ro", "blocked.txt"), "no\n");
    fixed.run(join(fixed.home, "ro"), ["add", "."]);
    fixed.run(join(fixed.home, "ro"), ["commit", "-m", "blocked"]);
    const refused = fixed.run(join(fixed.home, "ro"), [
      "push",
      "origin",
      "HEAD:main",
    ]);
    assertStep(
      "a read token clones but cannot push",
      viaRead.status === 0 && refused.status !== 0,
      refused.output,
    );
    rmSync(fixed.home, { recursive: true, force: true });

    const brief = await context.account.createRepoToken(name, {
      ttlSeconds: 1,
    });
    await Bun.sleep(2_000);
    const late = gitClient(context, { BROODS_GIT_TOKEN: brief.token });
    const expired = late.run(late.home, ["ls-remote", repo.remoteUrl]);
    assertStep(
      "an expired token is refused",
      expired.status !== 0,
      expired.output,
    );

    await context.account.revokeRepoToken(name, writer.tokenId);
    const revoked = await pollUntil(
      { initialIntervalMs: 500, maxIntervalMs: 1_000, timeoutMs: 15_000 },
      async (): Promise<true | null> => {
        const response = await fetch(
          `${repo.remoteUrl}/info/refs?service=git-upload-pack`,
          {
            headers: { Authorization: gitBasicAuth(writer.token) },
          },
        );
        await response.body?.cancel();

        return response.status === 401 ? true : null;
      },
    );
    assertStep(
      "a revoked token is refused within seconds",
      revoked === true,
      "still served",
    );
    rmSync(late.home, { recursive: true, force: true });

    const big = randomBytes(9 * 1024 * 1024);
    writeFileSync(join(work, "big.bin"), big);
    pusher.run(work, ["add", "."]);
    pusher.run(work, ["commit", "-m", "too big"]);
    const tooBig = pusher.run(work, ["push", "origin", "HEAD:main"]);
    const head = (await context.account.repoRefs(name)).refs.find(
      (ref) => ref.name === "refs/heads/main",
    );
    assertStep(
      "a push over the size limit is refused and leaves the branch",
      tooBig.status !== 0 &&
        head?.sha !== pusher.run(work, ["rev-parse", "HEAD"]).output.trim(),
      tooBig.output,
    );
    pusher.run(work, ["reset", "--hard", "HEAD~1"]);

    const timings = await gitTimings(pusher.run, work);
    console.log(
      `  git p50 over ${TIMING_RUNS}: ls-remote ${timings.lsRemote} ms, fetch ${timings.fetch} ms, push ${timings.push} ms`,
    );
  } finally {
    rmSync(pusher.home, { recursive: true, force: true });
  }
}

async function gitTimings(
  run: ReturnType<typeof gitClient>["run"],
  work: string,
): Promise<{ lsRemote: number; fetch: number; push: number }> {
  const timed = (args: string[]): number => {
    const started = performance.now();
    const result = run(work, args);
    if (result.status !== 0)
      throw new Error(`git ${args[0]} failed: ${result.output}`);

    return Math.round(performance.now() - started);
  };
  const samples = {
    lsRemote: [] as number[],
    fetch: [] as number[],
    push: [] as number[],
  };
  for (let i = 0; i < TIMING_RUNS; i++) {
    samples.lsRemote.push(timed(["ls-remote", "origin"]));
    samples.fetch.push(timed(["fetch", "origin"]));
    writeFileSync(join(work, "counter.txt"), `${i}\n`);
    run(work, ["add", "counter.txt"]);
    run(work, ["commit", "-m", `count ${i}`]);
    samples.push.push(timed(["push", "origin", "HEAD:main"]));
  }

  return {
    lsRemote: p50(samples.lsRemote),
    fetch: p50(samples.fetch),
    push: p50(samples.push),
  };
}
