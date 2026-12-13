import { dirname } from "node:path";

import { BroodsAccountApiError } from "../../../packages/broods/src/account.ts";
import {
  assertStep,
  connectMachine,
  pollUntil,
  type VerifyContext,
} from "../harness.ts";
import { ensureBucket, listKeys, s3Request } from "../s3.ts";

// An own bucket on the stack's MinIO, reached by static keys and by none: files go both
// ways, a relist brings the bucket's changes now, and a public bucket refuses writes.
export async function ownBucketKeys(context: VerifyContext): Promise<void> {
  const account = context.account;
  const run = context.runId.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  const bucket = `keys-${run}`.slice(0, 63);
  const publicBucket = `public-${run}`.slice(0, 63);
  await ensureBucket(context.s3, bucket);
  await ensureBucket(context.s3, publicBucket, { public: true });
  await account.setEnvVar("MINIO_KEY_ID", context.s3.accessKeyId);
  await account.setEnvVar("MINIO_SECRET", context.s3.secretAccessKey);
  const keys = await account.createWorkspace({
    name: `keys-${context.runId}`,
    config: {
      storage: {
        provider: "s3",
        bucket: bucket,
        prefix: "agents/",
        endpoint: context.s3.endpoint,
        auth: {
          type: "keys",
          accessKeyId: "${MINIO_KEY_ID}",
          secretAccessKey: "${MINIO_SECRET}",
        },
      },
    },
  });
  try {
    await account.uploadWorkspaceFile(keys.workspaceId, {
      path: "notes/hello.txt",
      contentBase64: Buffer.from("hello bucket").toString("base64"),
    });
    const mirrored = await context.measure(
      "an API write reaches the bucket by static keys",
      () =>
        pollUntil(
          { initialIntervalMs: 500, maxIntervalMs: 2_000, timeoutMs: 60_000 },
          async () => {
            const object = await s3Request(
              context.s3,
              "GET",
              `/${bucket}/agents/notes/hello.txt`,
            );

            return object.ok ? await object.text() : null;
          },
        ),
    );
    assertStep(
      "a file written through the API is a plain object at bucket/prefix/path",
      mirrored === "hello bucket",
      String(mirrored),
    );

    const made = await s3Request(
      context.s3,
      "PUT",
      `/${bucket}/agents/from-bucket.txt`,
      { body: "made in the bucket" },
    );
    const relisted = await account.relistWorkspace(keys.workspaceId);
    const files = (await account.listWorkspaceFiles(keys.workspaceId)).map(
      (file) => file.path,
    );
    assertStep(
      "relist brings an object made in the bucket now, not at the next listing",
      made.ok && files.includes("from-bucket.txt") && relisted.status !== null,
      JSON.stringify({ files: files, status: relisted.status }),
    );

    await mountedOnSandbox(context, keys.workspaceId, bucket);

    // A control character cannot be an object key: the file stays on the disk alone.
    await account.uploadWorkspaceFile(keys.workspaceId, {
      path: "notes/bad\u0001name.txt",
      contentBase64: Buffer.from("disk only").toString("base64"),
    });
    const skipped = await pollUntil(
      { initialIntervalMs: 500, maxIntervalMs: 2_000, timeoutMs: 60_000 },
      async () => {
        const status = (await account.getWorkspace(keys.workspaceId))?.status;

        return status?.notMirroredCount ? status : null;
      },
    );
    assertStep(
      "the status lists the name that cannot be an object key, with why",
      skipped?.notMirrored?.[0]?.key === "notes/bad\u0001name.txt" &&
        Boolean(skipped.notMirrored[0]?.reason),
      JSON.stringify(skipped),
    );

    await s3Request(context.s3, "PUT", `/${publicBucket}/sets/data.csv`, {
      body: "a,b\n1,2\n",
    });
    const open = await account.createWorkspace({
      name: `public-${context.runId}`,
      config: {
        storage: {
          provider: "s3",
          bucket: publicBucket,
          prefix: "sets/",
          endpoint: context.s3.endpoint,
          auth: { type: "anonymous" },
        },
      },
    });
    try {
      const listed = (await account.listWorkspaceFiles(open.workspaceId)).map(
        (file) => file.path,
      );
      const url = await account.getWorkspaceFileUrl(
        open.workspaceId,
        "data.csv",
      );
      const read = url ? await (await fetch(url)).text() : null;
      const refused = await account
        .uploadWorkspaceFile(open.workspaceId, {
          path: "new.txt",
          contentBase64: Buffer.from("no").toString("base64"),
        })
        .then(
          (): number => 200,
          (error: unknown): number =>
            error instanceof BroodsAccountApiError ? error.status : 0,
        );
      assertStep(
        "a public bucket lists and reads with no keys and refuses a write with 403",
        listed.includes("data.csv") && read === "a,b\n1,2\n" && refused === 403,
        JSON.stringify({ listed: listed, read: read, refused: refused }),
      );
    } finally {
      await account.deleteWorkspace(open.workspaceId, { purge: true });
    }
  } finally {
    await account.deleteWorkspace(keys.workspaceId, { purge: true });
    await account.deleteEnvVar("MINIO_KEY_ID").catch((): boolean => false);
    await account.deleteEnvVar("MINIO_SECRET").catch((): boolean => false);
  }
  const left = await listKeys(context.s3, bucket, "agents/");
  assertStep(
    "deleting the workspace leaves its files in the bucket",
    left.includes("agents/from-bucket.txt"),
    JSON.stringify(left),
  );
}

// A machine sandbox mounts the static-key workspace: it reads the bucket's file and its write
// lands in the bucket as a plain object.
async function mountedOnSandbox(
  context: VerifyContext,
  workspaceId: string,
  bucket: string,
): Promise<void> {
  const path = process.env.PATH;
  process.env.PATH = `${dirname(context.byeol.bin)}:${path}`;
  const machine = await connectMachine(context, {
    computer: false,
    name: `keys-mount-${context.runId}`,
  });
  try {
    const ran = await context.measure("exec on a static-key bucket", () =>
      context.account.execWorkspace(
        workspaceId,
        "cat notes/hello.txt && echo from-sandbox > sandbox.txt",
        { sandbox: machine.sandboxId },
      ),
    );
    const landed = await pollUntil(
      { initialIntervalMs: 500, maxIntervalMs: 2_000, timeoutMs: 60_000 },
      async () => {
        const object = await s3Request(
          context.s3,
          "GET",
          `/${bucket}/agents/sandbox.txt`,
        );

        return object.ok ? await object.text() : null;
      },
    );
    assertStep(
      "a sandbox mounts a static-key bucket: it reads the bucket's file and its write lands there",
      ran.ok && ran.stdout === "hello bucket" && landed === "from-sandbox\n",
      JSON.stringify({ ran: ran, landed: landed }),
    );
  } finally {
    await machine.stop();
    process.env.PATH = path;
  }
}
