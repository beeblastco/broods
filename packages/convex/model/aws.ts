// Node runtime only: import from "use node" actions. A bootstrap user's static key assumes
// ConvexAwsRole (CONVEX_AWS_ROLE_ARN, from apps/core/sst.config.ts) for scoped credentials.

import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import { S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";
import { assertPublicHttpsUrl } from "./agentRules";
import { publicHostLookup } from "./publicHost";

// Over the 5 minutes a signed download link lasts: it ends early with the credentials behind it.
const CREDENTIALS_MIN_LEFT_MS = 6 * 60_000;

export interface AssumedCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  // The SDK asks for new credentials as this nears.
  expiration?: Date;
}

interface AwsAccess {
  region: string;
  roleArn: string;
  externalId: string;
  accessKeyId: string;
  secretAccessKey: string;
}

// Core's S3Access, but "platform", our own role, never goes to a store at another address.
export type S3Access =
  | { credentials: AssumedCredentials; region?: string; endpoint?: string }
  | { credentials: "platform"; region?: undefined; endpoint?: undefined };

// An operation passes one access object to all its calls: they share a client, no one else does.
const clients = new WeakMap<S3Access, S3Client>();

let cached: Required<AssumedCredentials> | null = null;

// A port of core's assumeScopedMountCredentials: never broader than the tenant's mount.
export async function assumeScopedS3Credentials(params: {
  roleArn: string;
  bucket: string;
  prefix: string;
  externalId: string;
}): Promise<AssumedCredentials> {
  const access = awsAccess();
  const objectResource = `arn:aws:s3:::${params.bucket}/${params.prefix}*`;
  const statements = [
    {
      Effect: "Allow",
      Action: [
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject",
        "s3:AbortMultipartUpload",
      ],
      Resource: [objectResource],
    },
    {
      Effect: "Allow",
      Action: ["s3:ListBucket"],
      Resource: [`arn:aws:s3:::${params.bucket}`],
      ...(params.prefix
        ? { Condition: { StringLike: { "s3:prefix": [`${params.prefix}*`] } } }
        : {}),
    },
  ];
  const sts = new STSClient({
    region: access.region,
    credentials: await assumeCredentials(),
  });
  const result = await sts.send(
    new AssumeRoleCommand({
      RoleArn: params.roleArn,
      RoleSessionName: "broods-convex-workspace",
      DurationSeconds: 3600,
      Policy: JSON.stringify({ Version: "2012-10-17", Statement: statements }),
      ExternalId: params.externalId,
    }),
  );
  const credentials = result.Credentials;
  if (
    !credentials?.AccessKeyId ||
    !credentials.SecretAccessKey ||
    !credentials.SessionToken
  ) {
    throw new Error("Failed to assume the workspace S3 storage role");
  }

  return {
    accessKeyId: credentials.AccessKeyId,
    secretAccessKey: credentials.SecretAccessKey,
    sessionToken: credentials.SessionToken,
  };
}

export async function s3Client(
  access: S3Access = { credentials: "platform" },
): Promise<S3Client> {
  const existing = clients.get(access);
  if (existing) return existing;
  const client = new S3Client({
    region: access.region ?? awsAccess().region,
    credentials:
      access.credentials === "platform"
        ? assumeCredentials
        : access.credentials,
    // A non-AWS S3 endpoint rarely resolves virtual-hosted bucket subdomains.
    ...(access.endpoint
      ? {
          endpoint: access.endpoint,
          forcePathStyle: true,
          ...publicEndpointOnly(access.endpoint),
        }
      : {}),
  });
  clients.set(access, client);

  return client;
}

async function assumeCredentials(): Promise<AssumedCredentials> {
  if (
    cached &&
    cached.expiration.getTime() - Date.now() > CREDENTIALS_MIN_LEFT_MS
  ) {
    return cached;
  }

  const access = awsAccess();
  const sts = new STSClient({
    region: access.region,
    credentials: {
      accessKeyId: access.accessKeyId,
      secretAccessKey: access.secretAccessKey,
    },
  });
  const result = await sts.send(
    new AssumeRoleCommand({
      RoleArn: access.roleArn,
      RoleSessionName: "broods-convex",
      ExternalId: access.externalId,
      DurationSeconds: 3600,
    }),
  );
  const credentials = result.Credentials;
  if (
    !credentials?.AccessKeyId ||
    !credentials.SecretAccessKey ||
    !credentials.SessionToken
  ) {
    throw new Error("AssumeRole returned no credentials");
  }

  cached = {
    accessKeyId: credentials.AccessKeyId,
    secretAccessKey: credentials.SecretAccessKey,
    sessionToken: credentials.SessionToken,
    expiration: credentials.Expiration ?? new Date(Date.now() + 3600_000),
  };

  return cached;
}

// The operator's own switch for a private object store turns this off.
function publicEndpointOnly(
  endpoint: string,
): Pick<S3ClientConfig, "requestHandler"> {
  if (process.env.ALLOW_PRIVATE_STORAGE_ENDPOINTS === "true") return {};
  assertPublicHttpsUrl(endpoint, "storage endpoint");

  return { requestHandler: { httpsAgent: { lookup: publicHostLookup } } };
}

function awsAccess(): AwsAccess {
  const region = process.env.AWS_REGION;
  const roleArn = process.env.CONVEX_AWS_ROLE_ARN;
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
  if (!region || !roleArn || !accessKeyId || !secretAccessKey) {
    throw new Error(
      "Convex AWS access requires AWS_REGION, CONVEX_AWS_ROLE_ARN, AWS_ACCESS_KEY_ID, and AWS_SECRET_ACCESS_KEY",
    );
  }

  return {
    region: region,
    roleArn: roleArn,
    externalId: process.env.CONVEX_AWS_EXTERNAL_ID ?? "broods-convex",
    accessKeyId: accessKeyId,
    secretAccessKey: secretAccessKey,
  };
}
