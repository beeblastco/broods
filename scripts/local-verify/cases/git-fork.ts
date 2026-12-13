import { createHmac } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BroodsGitError } from "../../../packages/broods/src/account.ts";
import { GIT_ZERO_SHA } from "../../../packages/convex/model/gitRepos.ts";
import { broodsCli } from "../cli.ts";
import { gitClient } from "../git.ts";
import { assertStep, pollUntil, type VerifyContext } from "../harness.ts";

interface PushEvent {
  signatureOk: boolean;
  eventId: string;
  body: {
    type: string;
    payload: {
      repoId: string;
      updates: { ref: string; before: string; after: string }[];
    };
  };
}

// A fork is a Byeol branch of its repo's disk: a push to it leaves the source alone, a repo with
// forks is not deleted without cascade, and each push reaches a webhook once, signed.
export async function gitFork(context: VerifyContext): Promise<void> {
  const events: PushEvent[] = [];
  let secret = "";
  const receiver = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request): Promise<Response> => {
      const raw = await request.text();
      events.push({
        signatureOk:
          request.headers.get("x-webhook-signature") ===
          `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`,
        eventId: request.headers.get("x-broods-event-id") ?? "",
        body: JSON.parse(raw),
      });

      return new Response(null, { status: 204 });
    },
  });
  const name = `origin-${context.runId}`;
  const forkName = `fork-${context.runId}`;
  const client = gitClient(context);
  try {
    const origin = await context.account.createRepo({ name: name });
    const hook = await context.account.createGitWebhook({
      url: `http://127.0.0.1:${receiver.port}/hook`,
      repos: [name],
    });
    secret = hook.secret;
    const base = await context.account.commitRepo(name, {
      branch: "main",
      message: "base",
      author: { name: "verify", email: "verify@example.com" },
      files: [{ path: "base.txt", content: "base\n" }],
    });

    const forked = await broodsCli(context, ["repo", "fork", name, forkName]);
    const fork = JSON.parse(forked.stdout) as {
      repoId: string;
      forkOf?: string;
      remoteUrl: string;
    };
    assertStep(
      "broods repo fork makes a fork of the repo",
      forked.status === 0 && fork.forkOf === origin.repoId,
      forked.stderr || forked.stdout,
    );
    const cloned = client.run(client.home, ["clone", fork.remoteUrl, "fork"]);
    const work = join(client.home, "fork");
    writeFileSync(join(work, "fork-only.txt"), "fork\n");
    client.run(work, ["add", "."]);
    client.run(work, ["commit", "-m", "fork work"]);
    const pushed = client.run(work, ["push", "origin", "HEAD:main"]);
    const originHead = (await context.account.repoRefs(name)).refs.find(
      (ref) => ref.name === "refs/heads/main",
    )?.sha;
    const forkHead = (await context.account.repoRefs(forkName)).refs.find(
      (ref) => ref.name === "refs/heads/main",
    )?.sha;
    assertStep(
      "a push to the fork leaves the source unchanged",
      cloned.status === 0 &&
        pushed.status === 0 &&
        originHead === base.commit &&
        forkHead !== base.commit,
      `${pushed.output}\norigin ${originHead} fork ${forkHead}`,
    );

    const refused = await context.account.deleteRepo(name).then(
      (): string => "deleted",
      (err: unknown): string =>
        err instanceof BroodsGitError
          ? `${err.status} ${err.code} ${err.forks?.map((f) => f.name).join(",")}`
          : String(err),
    );
    assertStep(
      "a repo with forks is not deleted without cascade",
      refused === `409 has_forks ${forkName}`,
      refused,
    );

    const second = await context.account.commitRepo(name, {
      branch: "main",
      message: "second",
      author: { name: "verify", email: "verify@example.com" },
      expectedHead: base.commit,
      files: [{ path: "second.txt", content: "two\n" }],
    });
    const delivered = await pollUntil(
      { initialIntervalMs: 250, maxIntervalMs: 1_000, timeoutMs: 30_000 },
      async (): Promise<PushEvent[] | null> =>
        events.length >= 2 ? events : null,
    );
    await Bun.sleep(1_000);
    const [firstEvent, secondEvent] = events;
    assertStep(
      "the webhook gets one signed git.push per push, in order, with before and after",
      delivered !== null &&
        events.length === 2 &&
        events.every(
          (event) => event.signatureOk && event.body.type === "git.push",
        ) &&
        new Set(events.map((event) => event.eventId)).size === 2 &&
        firstEvent?.body.payload.updates[0]?.before === GIT_ZERO_SHA &&
        firstEvent.body.payload.updates[0].after === base.commit &&
        secondEvent?.body.payload.updates[0]?.before === base.commit &&
        secondEvent.body.payload.updates[0].after === second.commit,
      JSON.stringify(events),
    );

    const pinned = await context.account.forkRepo(name, {
      name: `${forkName}-at-base`,
      ref: base.commit,
    });
    const pinnedHead = (
      await context.account.repoRefs(pinned.repoId)
    ).refs.find((ref) => ref.name === "refs/heads/main")?.sha;
    assertStep(
      "a fork at a ref starts its default branch there",
      pinnedHead === base.commit,
      `${pinnedHead} != ${base.commit}`,
    );

    const deleted = await context.account.deleteRepo(name, { cascade: true });
    assertStep(
      "cascade deletes the forks, then the repo",
      deleted?.deleted.length === 3 &&
        (await context.account.getRepo(forkName)) === null &&
        (await context.account.getRepo(name)) === null,
      JSON.stringify(deleted),
    );
    await context.account.deleteGitWebhook(hook.webhookId);
  } finally {
    await receiver.stop(true);
    rmSync(client.home, { recursive: true, force: true });
  }
}
