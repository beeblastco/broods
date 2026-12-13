import {
  importLegacyFilesWith,
  staticPlatformKeys,
  type ByeolPlainCredentials,
} from "@broods/convex/model/byeol";
import { assumeScopedMountCredentials } from "../harness/sandbox/s3-mount.ts";
import { optionalEnv } from "./env.ts";

/** Lets core make a managed workspace's disk over its pre-Byeol files (LEGACY_WORKSPACE_BUCKET). */
export function startLegacyImport(): void {
  importLegacyFilesWith(platformBucketKeys);
}

// The mount role reached a managed workspace's prefix before Byeol, so it reaches its old files.
async function platformBucketKeys(
  prefix: string,
): Promise<ByeolPlainCredentials> {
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
