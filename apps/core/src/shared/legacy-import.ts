import {
  assertNoOldFiles,
  importLegacyFilesWith,
  legacyStore,
  staticPlatformKeys,
  type FileSystemS3Keys,
} from "@broods/convex/model/file-system";
import { assumeScopedMountCredentials } from "../harness/sandbox/s3-mount.ts";
import { optionalEnv } from "./env.ts";
import { deleteS3Prefix, listS3Folders } from "./s3.ts";

// A workspace's own namespace, or an isolated one's: no other prefix is ever deleted under.
const LEGACY_NAMESPACE =
  /^fs-[0-9a-f]{40}(?:\/(?!\.{1,2}\/)[^/]+\/fs-[0-9a-f]{40}){0,2}$/;

const ASK_AGAIN_MS = 10_000;
const DELETE_RETRY_DELAYS_MS = [1_000, 5_000];

/**
 * Deletes what a managed namespace kept in the platform bucket before the file system, with a few
 * tries. Call it before the disk is deleted and leave the disk if it throws: a new disk would
 * import what is left. 0 once the cutover is over. Answers the objects deleted.
 */
export async function deleteLegacyFiles(namespace: string): Promise<number> {
  await assertNoOldFiles();
  if (!optionalEnv("LEGACY_WORKSPACE_BUCKET")) return 0;
  if (!LEGACY_NAMESPACE.test(namespace))
    throw new Error(`not a workspace namespace: ${JSON.stringify(namespace)}`);
  const store = legacyStore(namespace);
  for (let attempt = 0; ; attempt++) {
    try {
      return await deleteS3Prefix(store.bucket, store.prefix, {
        credentials: await platformBucketKeys(store.prefix),
        ...(store.region ? { region: store.region } : {}),
        ...(store.endpoint ? { endpoint: store.endpoint } : {}),
      });
    } catch (error) {
      const delayMs = DELETE_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined) throw error;
      await Bun.sleep(delayMs);
    }
  }
}

/**
 * Lets core make a managed workspace's disk over its pre-file server files
 * (LEGACY_WORKSPACE_BUCKET). Core starts after it: it waits, asking again, while there may be such
 * files and that is not set.
 */
export async function startLegacyImport(): Promise<void> {
  importLegacyFilesWith(platformBucketKeys, listS3Folders);
  for (;;) {
    try {
      return await assertNoOldFiles();
    } catch {
      // The refusal has logged its cause.
      await Bun.sleep(ASK_AGAIN_MS);
    }
  }
}

// The mount role reached a managed workspace's prefix before the file system, so it reaches its old
// files.
async function platformBucketKeys(prefix: string): Promise<FileSystemS3Keys> {
  const fixed = staticPlatformKeys();
  if (fixed) return fixed;
  const roleArn = optionalEnv("SANDBOX_MOUNT_ROLE_ARN");
  const bucket = optionalEnv("LEGACY_WORKSPACE_BUCKET");
  if (!roleArn || !bucket)
    throw new Error(
      "LEGACY_WORKSPACE_BUCKET needs SANDBOX_MOUNT_ROLE_ARN, or LEGACY_WORKSPACE_BUCKET_ACCESS_KEY_ID and LEGACY_WORKSPACE_BUCKET_SECRET_ACCESS_KEY",
    );
  const minted = await assumeScopedMountCredentials({
    roleArn: roleArn,
    bucket: bucket,
    prefix: prefix,
  });

  return {
    accessKeyId: minted.AWS_ACCESS_KEY_ID,
    secretAccessKey: minted.AWS_SECRET_ACCESS_KEY,
    sessionToken: minted.AWS_SESSION_TOKEN,
    ...(minted.AWS_CREDENTIAL_EXPIRATION
      ? { expiresAt: new Date(minted.AWS_CREDENTIAL_EXPIRATION) }
      : {}),
  };
}
