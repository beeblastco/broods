import {
  assertNoOldFiles,
  importLegacyFilesWith,
  legacyStore,
  staticPlatformKeys,
  type ByeolS3Keys,
} from "@broods/convex/model/byeol";
import { assumeScopedMountCredentials } from "../harness/sandbox/s3-mount.ts";
import { optionalEnv } from "./env.ts";
import { deleteS3Prefix, listS3Folders } from "./s3.ts";

// A workspace's own namespace, or an isolated one's: no other prefix is ever deleted under.
const LEGACY_NAMESPACE =
  /^fs-[0-9a-f]{40}(?:\/(?!\.{1,2}\/)[^/]+\/fs-[0-9a-f]{40}){0,2}$/;

const ASK_AGAIN_MS = 10_000;

/**
 * Deletes what a managed namespace, purged for good, kept in the platform bucket before Byeol, or
 * its disk would import it again. 0 once the cutover is over. Answers the objects deleted.
 */
export async function deleteLegacyFiles(namespace: string): Promise<number> {
  if (!optionalEnv("LEGACY_WORKSPACE_BUCKET")) return 0;
  if (!LEGACY_NAMESPACE.test(namespace))
    throw new Error(`not a workspace namespace: ${JSON.stringify(namespace)}`);
  const store = legacyStore(namespace);
  const keys = await platformBucketKeys(store.prefix);

  return await deleteS3Prefix(store.bucket, store.prefix, {
    credentials: keys,
    ...(store.region ? { region: store.region } : {}),
    ...(store.endpoint ? { endpoint: store.endpoint } : {}),
  });
}

/**
 * Lets core make a managed workspace's disk over its pre-Byeol files (LEGACY_WORKSPACE_BUCKET).
 * Core starts after it: it waits, asking again, while there may be such files and that is not set.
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

// The mount role reached a managed workspace's prefix before Byeol, so it reaches its old files.
async function platformBucketKeys(prefix: string): Promise<ByeolS3Keys> {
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
