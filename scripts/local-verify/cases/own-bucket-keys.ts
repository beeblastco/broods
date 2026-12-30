import { BroodsAccountApiError } from "../../../packages/broods/src/account.ts";
import {
  FileSystemDisk,
  fileSystemDiskId,
  type FileSystemPlainStore,
} from "../../../packages/convex/model/fileSystem.ts";
import { workspaceNamespace } from "../../../packages/convex/model/workspaceRules.ts";
import { assertStep, pollUntil, type VerifyContext } from "../harness.ts";
import { ensureBucket, listKeys, s3Request } from "../s3.ts";

// Two folders deep: nothing may be written above it, not even a marker of its first folder.
const PREFIX = "team/agents/";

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
        prefix: PREFIX,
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
    // A private folder from before its owner had a disk: the first use must not show it.
    const secret = `agent/fs-${"1".repeat(40)}/private.txt`;
    await s3Request(context.s3, "PUT", `/${bucket}/${PREFIX}${secret}`, {
      body: "an agent's own",
    });
    await account.uploadWorkspaceFile(keys.workspaceId, {
      path: "notes/hello.txt",
      contentBase64: Buffer.from("hello bucket").toString("base64"),
    });
    const shown = (await account.listWorkspaceFiles(keys.workspaceId)).map(
      (file) => file.path,
    );
    const direct = await account
      .readWorkspaceFile(keys.workspaceId, secret)
      .then(
        (file): boolean => file !== null,
        (): boolean => false,
      );
    assertStep(
      "a private folder with no disk yet is not on the shared disk, and stays in the bucket",
      shown.includes("notes/hello.txt") &&
        !shown.some((path) => path.startsWith("agent")) &&
        !direct &&
        (await listKeys(context.s3, bucket, PREFIX)).includes(
          `${PREFIX}${secret}`,
        ),
      JSON.stringify({ shown: shown, direct: direct }),
    );
    const mirrored = await context.measure(
      "an API write reaches the bucket by static keys",
      () =>
        pollUntil(
          { initialIntervalMs: 500, maxIntervalMs: 2_000, timeoutMs: 60_000 },
          async () => {
            const object = await s3Request(
              context.s3,
              "GET",
              `/${bucket}/${PREFIX}notes/hello.txt`,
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
      `/${bucket}/${PREFIX}from-bucket.txt`,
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

    await lostKeysComeBack(context, keys.workspaceId, bucket);
    await nestedFolders(context, keys.workspaceId, bucket);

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
  const left = await listKeys(context.s3, bucket, "");
  assertStep(
    "every object in the bucket lies under the workspace's prefix",
    left.length > 0 && left.every((key) => key.startsWith(PREFIX)),
    JSON.stringify(left),
  );
  assertStep(
    "deleting the workspace leaves its files in the bucket",
    left.includes(`${PREFIX}from-bucket.txt`),
    JSON.stringify(left),
  );
}

// A restarted file server has no keys for the bucket. Wrong ones fail a read in the same way.
async function lostKeysComeBack(
  context: VerifyContext,
  workspaceId: string,
  bucket: string,
): Promise<void> {
  const { accountId } = await context.account.getAccount();
  const disk = new FileSystemDisk(
    { url: context.fileSystem.url, bearer: context.fileSystem.adminSecret },
    await fileSystemDiskId(await workspaceNamespace(accountId, workspaceId)),
  );
  const attached = await disk.attachPlain(
    {
      bucket: bucket,
      prefix: PREFIX,
      endpoint: context.s3.endpoint,
      credentials: { accessKeyId: "lost", secretAccessKey: "lost-in-restart" },
    },
    false,
  );
  const direct = await disk.read("from-bucket.txt").then(
    (): string => "read",
    (error: unknown): string => String(error),
  );
  const read = await context.account.readWorkspaceFile(
    workspaceId,
    "from-bucket.txt",
  );
  const text = await read?.text();
  assertStep(
    "a raw read works at once after the file server lost its keys to the bucket",
    attached &&
      direct !== "read" &&
      read?.status === 200 &&
      text === "made in the bucket",
    JSON.stringify({ direct: direct, status: read?.status, text: text }),
  );
}

// Isolation "agent" with a user's conversation: the user's disk lies inside the agent's prefix.
async function nestedFolders(
  context: VerifyContext,
  workspaceId: string,
  bucket: string,
): Promise<void> {
  const { accountId } = await context.account.getAccount();
  const base = await workspaceNamespace(accountId, workspaceId);
  const agentFolder = `agent/fs-${"a".repeat(40)}`;
  const userFolder = `${agentFolder}/users/fs-${"b".repeat(40)}`;
  const attach = async (folder: string): Promise<FileSystemDisk> => {
    const store: FileSystemPlainStore = {
      bucket: bucket,
      prefix: `${PREFIX}${folder}/`,
      endpoint: context.s3.endpoint,
      credentials: {
        accessKeyId: context.s3.accessKeyId,
        secretAccessKey: context.s3.secretAccessKey,
      },
    };
    const disk = new FileSystemDisk(
      { url: context.fileSystem.url, bearer: context.fileSystem.adminSecret },
      await fileSystemDiskId(`${base}/${folder}`),
    );
    await disk.attachPlain(store, true, `${folder}/`);

    return disk;
  };
  const agent = await attach(agentFolder);
  const user = await attach(userFolder);
  await user.write("private.txt", "the user's");
  const key = `${PREFIX}${userFolder}/private.txt`;
  await pollUntil(
    { initialIntervalMs: 500, maxIntervalMs: 2_000, timeoutMs: 60_000 },
    async () => (await listKeys(context.s3, bucket, key)).includes(key) || null,
  );
  await agent.relist();
  const seen = (await agent.list()).map((file) => file.path);
  const written = await agent
    .write(`users/fs-${"b".repeat(40)}/private.txt`, "the agent's")
    .then(
      (): string => "written",
      (error: unknown): string => String(error),
    );
  assertStep(
    "an agent's own-bucket disk neither lists nor writes the files of a user's folder inside it",
    !seen.some((path) => path.endsWith("private.txt")) &&
      written.includes("Permission denied"),
    JSON.stringify({ seen: seen, written: written }),
  );
  await user.destroy({ purge: true });
  await agent.relist();
  const after = (await agent.list()).map((file) => file.path);
  assertStep(
    "a purge of the user's disk shows its folder to nobody",
    !after.some((path) => path.endsWith("private.txt")),
    JSON.stringify(after),
  );
}
