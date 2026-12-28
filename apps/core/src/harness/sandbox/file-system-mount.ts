// Every workspace lives on the deployment's file server: core reads it here over the admin
// API, and a sandbox mounts it (`file-system-session.ts`) with a short-lived token.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
  fileSystemDisk,
  FileSystemDisk,
  fileSystemServer,
  isolatedFolder,
  workspaceDiskBase,
  type FileSystemDiskSettings,
} from "@broods/convex/model/fileSystem";
import { ClientError } from "@broods/convex/model/clientError";
import { RETIRED_DISK_STORAGE } from "@broods/convex/model/sandboxProviders";
import {
  ownBucketStore,
  workspaceStorageOwnAuth,
  workspaceStoreIdentity,
  type WorkspaceBucketKeys,
} from "@broods/convex/model/workspaceRules";
import {
  adminAction,
  adminMutation,
  internal,
} from "../../shared/convex/client.ts";
import { getStorage } from "../../shared/storage.ts";
import type { WorkspaceStorageConfig } from "../../shared/domain/workspace-config.ts";
import { optionalEnv } from "../../shared/env.ts";
import { workspaceDiskLimits } from "../plan-limits.ts";
import { toErrorMessage } from "../../shared/errors.ts";
import { logWarn } from "../../shared/log.ts";
import {
  resolveS3Mount,
  resolveS3MountIdentity,
  workspaceReadContext,
  type S3MountAttribution,
} from "./s3-mount.ts";

// A MicroVM's token is pushed again once it is 12 h old, so its mount has at least 12 h of token
// past the last command. Every other mount gets a new one with each command.
export const MOUNT_TOKEN_REWRITE_SECONDS = 12 * 60 * 60;
const TOKEN_TTL_SECONDS = 24 * 60 * 60;
const TLS_SCHEME = "tls://";
// How far the clocks of two core pods, which both stamp tokens during a deploy, may differ.
const POD_CLOCK_SLACK_MS = 250;
// Own-bucket keys last an hour; a disk used within a mount's life gets new ones this early.
const KEYS_REFRESH_MARGIN_MS = 15 * 60 * 1000;
// Static keys do not expire, but their account may rotate them: they are read again this often.
const STATIC_KEYS_REREAD_MS = 60 * 60 * 1000;
// The file server holds a plain disk's keys in memory only, so the sweep also finds a restarted
// server.
const KEYS_SWEEP_MS = 60 * 1000;
const plainDisks = new Map<string, PlainDisk>();
let keysSweep: ReturnType<typeof setInterval> | undefined;

export interface FileSystemDiskToken {
  disk: string;
  token: string;
}

export interface FileSystemMountHost {
  host: string;
  port: number;
  /** An IP literal, which a CIDR allow-list takes as `fileSystemHostCidr`. */
  ip: boolean;
}

/** What a sandbox mounts the disk with. */
export interface FileSystemMountTarget {
  /** `host:port` to dial. */
  server: string;
  tls: boolean;
  disk: string;
  token: string;
}

export interface FileSystemTokenClaims {
  /**
   * The file server's mount port takes only `mount`; core's `/v1/file-system` only `files`, with
   * `account`.
   */
  aud: FileSystemTokenAudience;
  disk: string;
  /** Unix seconds. */
  exp: number;
  /** Unix milliseconds: the disk refuses any before its `tokens_from`. Signed as `iat` too. */
  iat_ms: number;
  /** The sandbox the token was minted for; revoking it refuses that sandbox's tokens alone. */
  sub?: string;
  write: boolean;
  /** The file server ignores it. */
  account?: string;
}

/** A mount token sits readable beside its mount for 24 h; a files token lives one command. */
export type FileSystemTokenGrant =
  | { aud: "mount"; sub?: string }
  | { aud: "files"; account: string; sub?: string };

type FileSystemTokenAudience = FileSystemTokenGrant["aud"];

interface PlainDisk {
  disk: FileSystemDisk;
  storage: WorkspaceStorageConfig;
  namespace: string;
  attribution?: S3MountAttribution;
  keysExpireAt: Promise<number | null>;
  usedAt: number;
}

/** Makes the namespace's disk ready and mints a token that reads and writes it alone. */
export async function fileSystemDiskToken(
  storage: WorkspaceStorageConfig | undefined,
  namespace: string,
  ttlSeconds: number,
  grant: FileSystemTokenGrant,
  attribution?: S3MountAttribution,
): Promise<FileSystemDiskToken> {
  const secret = optionalEnv("FILE_SYSTEM_TOKEN_SECRET");
  if (!secret)
    throw new Error(
      "This deployment cannot hand out workspaces: set FILE_SYSTEM_TOKEN_SECRET",
    );
  const disk = await workspaceDisk(storage, namespace, attribution);
  const issuedAt = await tokenIssueTime(storage, disk);

  return {
    disk: disk.id,
    token: mintFileSystemToken(secret, {
      disk: disk.id,
      iat_ms: issuedAt,
      exp: Math.floor(issuedAt / 1000) + ttlSeconds,
      write: true,
      ...grant,
    }),
  };
}

/**
 * The file server host's IPv4 addresses as CIDRs, for Daytona, whose allow-list takes nothing else.
 */
export async function fileSystemMountCidrs(): Promise<string[]> {
  const { host, ip } = fileSystemMountHost();
  const addresses = ip
    ? [{ address: host, family: isIP(host) }]
    : await lookup(host, { all: true });
  const cidrs = addresses
    .filter(({ family }): boolean => family === 4)
    .map(({ address }): string => `${address}/32`);
  if (cidrs.length === 0)
    throw new Error(
      `Daytona needs an IPv4 address for the workspace file server, and ${host} has none`,
    );

  return cidrs;
}

/**
 * Ends the tokens one sandbox got up to now, and answers once a new one is past that cut. Throws
 * when the file server does not end them.
 */
export async function endSandboxTokens(
  namespace: string,
  sub: string,
): Promise<void> {
  const disk = await fileSystemDisk(namespace);
  // A reservation key that names no workspace has no disk.
  if (!workspaceDiskBase(disk.id)) return;
  const now = Date.now();
  // A token is stamped with the file server's time where that is ahead (`tokenIssueTime`).
  const cut = Math.max(now, await disk.tokensFrom()) + POD_CLOCK_SLACK_MS;
  await disk.endSubBefore(sub, cut);
  await delay(cut - now);
}

/** The file server host as an allow-list entry, when its address is an IP. */
export function fileSystemHostCidr({ host }: FileSystemMountHost): string {
  return `${host}/${isIP(host) === 6 ? 128 : 32}`;
}

/** The host a sandbox dials to mount, for its network allow-list. */
export function fileSystemMountHost(): FileSystemMountHost {
  const address = optionalEnv("FILE_SYSTEM_MOUNT_ADDRESS");
  if (!address)
    throw new Error(
      "This deployment cannot mount workspaces: set FILE_SYSTEM_MOUNT_ADDRESS",
    );
  const url = new URL(`tcp://${address.replace(TLS_SCHEME, "")}`);
  const host = url.hostname.replace(/^\[|\]$/g, "");

  return { host: host, port: Number(url.port), ip: isIP(host) !== 0 };
}

/**
 * Makes the namespace's disk ready and answers where and with what token a sandbox mounts it.
 * `address` is for a sandbox whose network reaches the file server under another one.
 */
export async function fileSystemMountTarget(
  storage: WorkspaceStorageConfig | undefined,
  namespace: string,
  attribution?: S3MountAttribution,
  sub?: string,
  { address: given }: { address?: string } = {},
): Promise<FileSystemMountTarget> {
  const address = given ?? optionalEnv("FILE_SYSTEM_MOUNT_ADDRESS");
  if (!address)
    throw new Error(
      "This deployment cannot mount workspaces: set FILE_SYSTEM_MOUNT_ADDRESS and FILE_SYSTEM_TOKEN_SECRET",
    );
  const { disk, token } = await fileSystemDiskToken(
    storage,
    namespace,
    TOKEN_TTL_SECONDS,
    sub ? { aud: "mount", sub: sub } : { aud: "mount" },
    attribution,
  );
  const tls = address.startsWith(TLS_SCHEME);

  return {
    server: tls ? address.slice(TLS_SCHEME.length) : address,
    tls: tls,
    disk: disk,
    token: token,
  };
}

/**
 * The disk `id` for a caller that only holds its token. An own-bucket one this pod used lately, as
 * when it made that token, can send its keys again.
 */
export function usedDisk(id: string): FileSystemDisk {
  const used = [...plainDisks.values()]
    .filter((entry): boolean => entry.disk.id === id)
    .sort((a, b): number => b.usedAt - a.usedAt)[0];

  return used?.disk ?? new FileSystemDisk(fileSystemServer(), id);
}

/**
 * Makes sure the disk is there and answers the Unix ms to stamp a token of it with: now, or where
 * this clock is behind the file server's, the first one the disk takes.
 */
export async function tokenIssueTime(
  storage: WorkspaceStorageConfig | undefined,
  disk: FileSystemDisk,
): Promise<number> {
  // Idempotent, and never cached: the disk may have been destroyed since the last command.
  const from = await (storage?.bucket ? disk.tokensFrom() : disk.create());

  return Math.max(Date.now(), from);
}

/** Whether a sandbox's mount could still save its writes: its disk and its session are there. */
export async function mountCanShip(
  namespace: string,
  sub: string,
): Promise<boolean> {
  const disk = await fileSystemDisk(namespace);
  // A key that names no workspace says nothing about the disk.
  if (!workspaceDiskBase(disk.id)) return true;
  const revocation = await disk.revocation();

  return revocation !== null && !revocation.subs?.includes(sub);
}

/**
 * Ends the tokens one sandbox was handed for a namespace's disk, so a copy taken out of a
 * sandbox stops working once it is gone. Convex tries again what the file server does not answer.
 */
export async function revokeSandboxTokens(
  namespace: string | undefined,
  sub: string,
): Promise<void> {
  if (!namespace) return;
  try {
    const disk = await fileSystemDisk(namespace);
    // A reservation key that names no workspace has no disk to revoke on.
    if (!workspaceDiskBase(disk.id)) return;
    await disk.revokeSub(sub).catch(async (): Promise<void> => {
      await adminMutation(internal.sandbox.machineMounts.revokeLater, {
        sub: sub,
        namespace: namespace,
      });
    });
  } catch (error) {
    logWarn("sandbox token revoke failed", {
      namespace: namespace,
      sub: sub,
      error: toErrorMessage(error),
    });
  }
}

/**
 * `v2.<kid>.<claims>.<hmac-sha256 of "v2.<kid>.<claims>">`, base64url: the file server's
 * `verify_token`.
 */
export function mintFileSystemToken(
  secret: string,
  claims: FileSystemTokenClaims,
): string {
  const named = {
    aud: claims.aud,
    disk: claims.disk,
    exp: claims.exp,
    iat: Math.floor(claims.iat_ms / 1000),
    iat_ms: claims.iat_ms,
    write: claims.write,
    ...(claims.sub ? { sub: claims.sub } : {}),
    ...(claims.account ? { account: claims.account } : {}),
  };
  // By name, as the file server writes them, so a token is byte for byte the one
  // `file-system token` prints.
  const json = JSON.stringify(named, Object.keys(named).sort());
  const body = `${tokenPrefix(secret)}${Buffer.from(json).toString("base64url")}`;

  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}

/**
 * The claims of a token `mintFileSystemToken` signed with `secret`; null when forged or expired.
 */
export function verifyFileSystemToken(
  secret: string,
  token: string,
): FileSystemTokenClaims | null {
  const prefix = tokenPrefix(secret);
  const dot = token.lastIndexOf(".");
  const body = token.slice(0, dot);
  const signature = Buffer.from(token.slice(dot + 1), "base64url");
  const expected = createHmac("sha256", secret).update(body).digest();
  if (
    dot < 0 ||
    !body.startsWith(prefix) ||
    signature.byteLength !== expected.byteLength ||
    !timingSafeEqual(signature, expected)
  )
    return null;
  const claims = parseClaims(body.slice(prefix.length));

  return claims && claims.exp > Date.now() / 1000 ? claims : null;
}

/** The namespace's disk, ready to use: an own-bucket one holds fresh keys to that bucket. */
export async function workspaceDisk(
  storage: WorkspaceStorageConfig | undefined,
  namespace: string,
  attribution?: S3MountAttribution,
): Promise<FileSystemDisk> {
  const provider: string | undefined = storage?.provider;
  if (provider === "disk")
    throw new ClientError(`config.storage.provider ${RETIRED_DISK_STORAGE}`);
  if (!storage?.bucket)
    return await fileSystemDisk(namespace, undefined, {
      limits: () =>
        workspaceDiskLimits(
          attribution?.accountId ?? storage?.owner?.accountId,
        ),
      ...(storage?.owner
        ? {
            saves: { asked: storage.saves, apply: applySaves(storage.owner) },
          }
        : {}),
    });
  const disk = await fileSystemDisk(namespace, async (self): Promise<void> => {
    const entry = plainDisks.get(plainDiskKey(self.id, storage));
    await renewKeys(entry, self, storage, namespace, attribution, true);
  });
  // By store too: keys are only ever handed to the store they were made for.
  const key = plainDiskKey(disk.id, storage);
  const known = plainDisks.get(key);
  const entry: PlainDisk =
    known &&
    ((await known.keysExpireAt.catch((): null => null)) ?? 0) - Date.now() >
      KEYS_REFRESH_MARGIN_MS
      ? known
      : {
          disk: disk,
          storage: storage,
          namespace: namespace,
          ...(attribution ? { attribution: attribution } : {}),
          keysExpireAt: attachKeys(disk, storage, namespace, attribution, true),
          usedAt: 0,
        };
  // The latest config's credentials, for the sweep's next renewal.
  entry.storage = storage;
  entry.usedAt = Date.now();
  plainDisks.set(key, entry);
  if (!keysSweep) {
    keysSweep = setInterval(refreshPlainDisks, KEYS_SWEEP_MS);
    keysSweep.unref();
  }
  await entry.keysExpireAt;

  return disk;
}

// A mount reads and writes through the file system, never core, so a disk mounted but idle in core
// still needs its keys renewed for as long as such a mount may live. Runs every KEYS_SWEEP_MS.
export function refreshPlainDisks(): void {
  const now = Date.now();
  for (const [key, entry] of plainDisks) {
    if (now - entry.usedAt > TOKEN_TTL_SECONDS * 1000) {
      plainDisks.delete(key);
      continue;
    }
    void refreshPlainDisk(key, entry).catch((): void => {});
  }
}

// Not waited for, a disk that should be fast is only slower until it lands.
function applySaves(
  owner: NonNullable<WorkspaceStorageConfig["owner"]>,
): NonNullable<FileSystemDiskSettings["saves"]>["apply"] {
  return async (disk, isWaited): Promise<void> => {
    const applied = adminAction(internal.aws.workspaceFiles.applySaves, {
      ...owner,
      disk: disk,
    });
    if (isWaited) {
      await applied;

      return;
    }
    void applied.catch((error: unknown): void => {
      logWarn("The saves setting of a disk is not set yet", {
        ...owner,
        disk: disk,
        error: toErrorMessage(error),
      });
    });
  };
}

// Answers when the keys run out, or null when `create` is off and the disk is gone. An AWS role
// is assumed here; every other key is read by Convex; a public bucket has none.
async function attachKeys(
  disk: FileSystemDisk,
  storage: WorkspaceStorageConfig,
  namespace: string,
  attribution: S3MountAttribution | undefined,
  create: boolean,
): Promise<number | null> {
  const context = {
    ...workspaceReadContext(storage, namespace),
    ...(attribution ? { attribution: attribution } : {}),
  };
  const { prefix } = resolveS3MountIdentity(context);
  const auth = workspaceStorageOwnAuth(storage);
  const owner = storage.owner;
  let keys: WorkspaceBucketKeys | undefined;
  if (auth?.type === "assumeRole") {
    const minted = (await resolveS3Mount(context)).credentials;
    if (!minted) throw new Error("an own-bucket workspace resolved no keys");
    keys = {
      accessKeyId: minted.AWS_ACCESS_KEY_ID,
      secretAccessKey: minted.AWS_SECRET_ACCESS_KEY,
      sessionToken: minted.AWS_SESSION_TOKEN,
      ...(minted.AWS_CREDENTIAL_EXPIRATION
        ? { expiration: minted.AWS_CREDENTIAL_EXPIRATION }
        : {}),
    };
  } else if (auth && auth.type !== "anonymous") {
    if (!owner) throw new Error("own-bucket workspace storage has no owner");
    keys = await getStorage().workspaceConfigs.mintBucketCredentials(
      owner.accountId,
      owner.workspaceId,
      prefix,
    );
  }
  const store = ownBucketStore(storage, prefix, keys);
  if (!(await disk.attachPlain(store, create, isolatedFolder(namespace))))
    return null;
  const expiration = keys && "expiration" in keys ? keys.expiration : undefined;
  if (expiration) return Date.parse(expiration);

  return keys
    ? Date.now() + STATIC_KEYS_REREAD_MS + KEYS_REFRESH_MARGIN_MS
    : Number.POSITIVE_INFINITY;
}

function plainDiskKey(diskId: string, storage: WorkspaceStorageConfig): string {
  return `${diskId} ${workspaceStoreIdentity(storage)}`;
}

// Only renews: a disk deleted since leaves the sweep. In the trash it gets no keys of the customer,
// unless its purge began: that may wait for them.
async function refreshPlainDisk(key: string, entry: PlainDisk): Promise<void> {
  const expiresAt = (await entry.keysExpireAt.catch((): null => null)) ?? 0;
  if (
    expiresAt - Date.now() > KEYS_REFRESH_MARGIN_MS &&
    (await entry.disk.plainKeys()) === "valid"
  )
    return;
  const where = await entry.disk.inTrash();
  const isGone =
    where === "trashed" ||
    ((await renewKeys(
      entry,
      entry.disk,
      entry.storage,
      entry.namespace,
      entry.attribution,
      false,
    )) === null &&
      !where);
  if (isGone && plainDisks.get(key) === entry) plainDisks.delete(key);
}

function renewKeys(
  entry: PlainDisk | undefined,
  disk: FileSystemDisk,
  storage: WorkspaceStorageConfig,
  namespace: string,
  attribution: S3MountAttribution | undefined,
  create: boolean,
): Promise<number | null> {
  const keys = attachKeys(disk, storage, namespace, attribution, create);
  if (entry) entry.keysExpireAt = keys;

  return keys;
}

// A body that is not a JSON object with a numeric `exp` and `iat_ms` is no token.
function parseClaims(encoded: string): FileSystemTokenClaims | null {
  try {
    const claims: unknown = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    );

    return typeof claims === "object" &&
      claims !== null &&
      "exp" in claims &&
      typeof claims.exp === "number" &&
      "iat_ms" in claims &&
      typeof claims.iat_ms === "number"
      ? (claims as FileSystemTokenClaims)
      : null;
  } catch {
    return null;
  }
}

// The file server's `kid`: a server holding the current and previous secret picks one by it.
function tokenPrefix(secret: string): string {
  const kid = createHash("sha256")
    .update("file-system-kid:")
    .update(secret)
    .digest("hex")
    .slice(0, 16);

  return `v2.${kid}.`;
}
