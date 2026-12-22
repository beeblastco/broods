// Every workspace lives on the deployment's Byeol server: core reads it here over the admin
// API, and a sandbox mounts it with the script below and a short-lived token.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  byeolDisk,
  isolatedFolder,
  workspaceDiskBase,
  type ByeolDisk,
} from "@broods/convex/model/byeol";
import {
  ownBucketStore,
  workspaceStorageOwnAuth,
  workspaceStoreIdentity,
  type WorkspaceBucketKeys,
} from "@broods/convex/model/workspaceRules";
import { adminMutation, internal } from "../../shared/convex/client.ts";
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
import { shellQuote } from "./utils.ts";

// A MicroVM's token is pushed again once it is 12 h old, so its mount has at least 12 h of token
// past the last command. Every other mount's token file is written on each command.
export const MOUNT_TOKEN_REWRITE_SECONDS = 12 * 60 * 60;
const TOKEN_TTL_SECONDS = 24 * 60 * 60;
const MOUNT_WAIT_TENTHS = 150;
// Each of a drain's steps; a sync on a mount whose token died would wait for good.
const DRAIN_STEP_SECONDS = 30;
// Fits, with the new mount's own wait, in the 30 s a computer's mount command gets.
const SWAP_STEP_SECONDS = 5;
const TLS_SCHEME = "tls://";
// Own-bucket keys last an hour; a disk used within a mount's life gets new ones this early.
const KEYS_REFRESH_MARGIN_MS = 15 * 60 * 1000;
// Static keys do not expire, but their account may rotate them: they are read again this often.
const STATIC_KEYS_REREAD_MS = 60 * 60 * 1000;
// Byeol holds a plain disk's keys in memory only, so the sweep also finds a restarted server.
const KEYS_SWEEP_MS = 60 * 1000;
const plainDisks = new Map<string, PlainDisk>();
let keysSweep: ReturnType<typeof setInterval> | undefined;

export interface ByeolMount {
  env: { BYEOL_TOKEN: string };
  /** Shell that leaves the disk mounted and the shell standing in it, with the token unset. */
  script: string;
  /** The mount point as the shell word `mountPath` gave. */
  path: string;
  /** Shell that ships what the mount holds and stops it, before its sandbox is thrown away. */
  drain: string;
}

export interface ByeolDiskToken {
  disk: string;
  token: string;
}

export interface ByeolMountHost {
  host: string;
  port: number;
  /** An IP literal, which a CIDR allow-list takes as `<ip>/32`. */
  ip: boolean;
}

/** What a sandbox that runs `byeol mount` itself needs: the MicroVM image's `/run` hook. */
export interface ByeolMountTarget {
  /** `host:port` to dial. */
  server: string;
  tls: boolean;
  disk: string;
  token: string;
}

export interface ByeolTokenClaims {
  /** Byeol's mount port takes only `mount`; core's `/v1/byeol` only `files`, with `account`. */
  aud: ByeolTokenAudience;
  disk: string;
  /** Unix seconds. */
  exp: number;
  /** Unix seconds; a revoke on the disk refuses every token issued before it. */
  iat: number;
  /** The sandbox the token was minted for; revoking it refuses that sandbox's tokens alone. */
  sub?: string;
  write: boolean;
  /** Byeol ignores it. */
  account?: string;
}

/** A mount token sits readable beside its mount for 24 h; a files token lives one command. */
export type ByeolTokenGrant =
  | { aud: "mount"; sub?: string }
  | { aud: "files"; account: string; sub?: string };

type ByeolTokenAudience = ByeolTokenGrant["aud"];

interface PlainDisk {
  disk: ByeolDisk;
  storage: WorkspaceStorageConfig;
  namespace: string;
  attribution?: S3MountAttribution;
  keysExpireAt: Promise<number | null>;
  usedAt: number;
}

/** Makes the namespace's disk ready and mints a token that reads and writes it alone. */
export async function byeolDiskToken(
  storage: WorkspaceStorageConfig | undefined,
  namespace: string,
  ttlSeconds: number,
  grant: ByeolTokenGrant,
  attribution?: S3MountAttribution,
): Promise<ByeolDiskToken> {
  const secret = optionalEnv("BYEOL_TOKEN_SECRET");
  if (!secret)
    throw new Error(
      "This deployment cannot hand out workspaces: set BYEOL_TOKEN_SECRET",
    );
  const disk = await workspaceDisk(storage, namespace, attribution);
  // Idempotent, and never cached: the disk may have been destroyed since the last command.
  if (!storage?.bucket) await disk.create();
  const now = Math.floor(Date.now() / 1000);

  return {
    disk: disk.id,
    token: mintByeolToken(secret, {
      disk: disk.id,
      iat: now,
      exp: now + ttlSeconds,
      write: true,
      ...grant,
    }),
  };
}

// `mountPath` is a shell word. A directory fsync is what makes the client ship and wait for the
// server; syncfs first hands it the kernel's dirty pages. Without a pid file (a MicroVM, whose
// image stops its own mount) it only flushes. The mount's exit ships the rest, or logs the loss.
export function byeolDrainScript(
  mountPath: string,
  stepSeconds: number = DRAIN_STEP_SECONDS,
): string {
  const within = `timeout -k 1 ${stepSeconds}`;

  return [
    `m=${mountPath}`,
    `if mountpoint -q "$m"; then`,
    `${within} sync -f "$m" && ${within} sync "$m" || { echo "the workspace at $m could not be saved to its disk" >&2; exit 1; }`,
    `fi`,
    `pid=$(cat "$m.pid" 2>/dev/null)`,
    `[ -n "$pid" ] || exit 0`,
    `kill -TERM "$pid" 2>/dev/null`,
    `n=0`,
    `while kill -0 "$pid" 2>/dev/null && ! grep -q '^State:[[:space:]]*Z' "/proc/$pid/status" 2>/dev/null; do`,
    `if [ $n -ge ${stepSeconds * 10} ]; then echo "the workspace mount at $m did not stop in time" >&2; exit 1; fi`,
    `sleep 0.1; n=$((n + 1))`,
    `done`,
    `rm -f "$m.pid"`,
    `if grep -qE 'NOT SHIPPED|lease was lost' "$m.log" 2>/dev/null; then echo "workspace changes were not saved: $(tail -n 3 "$m.log")" >&2; exit 1; fi`,
  ].join("\n");
}

/** `byeolDrainScript` for every Byeol mount the sandbox holds, run before it is deleted. */
export function byeolDrainAllScript(): string {
  return eachMountScript(byeolDrainScript('"$p"'));
}

/** Ships what every Byeol mount holds and leaves it mounted, run before the sandbox is copied. */
export function byeolFlushAllScript(): string {
  return eachMountScript(
    `timeout -k 1 ${DRAIN_STEP_SECONDS} sync -f "$p" && timeout -k 1 ${DRAIN_STEP_SECONDS} sync "$p" || { echo "the workspace at $p could not be saved to its disk" >&2; exit 1; }`,
  );
}

/**
 * Runs a throwaway sandbox's work, then the drain it set once its mount was up, error or not.
 * After a failed run the run's own error stays the error and names the drain's failure too.
 */
export async function withDrain<T>(
  work: (drainWith: (drain: () => Promise<void>) => void) => Promise<T>,
): Promise<T> {
  let drain: (() => Promise<void>) | undefined;
  let value: T;
  try {
    value = await work((set): void => {
      drain = set;
    });
  } catch (error) {
    if (drain)
      await drain().catch((drainError: unknown): void => {
        logWarn("workspace drain after a failed command failed", {
          error: toErrorMessage(drainError),
        });
        if (error instanceof Error)
          error.message += `\n(the workspace's last writes may not be saved: ${toErrorMessage(drainError)})`;
      });
    throw error;
  }
  if (drain) await drain();

  return value;
}

/** Makes the namespace's disk ready and answers how a sandbox shell mounts it. */
export async function byeolMount(
  storage: WorkspaceStorageConfig | undefined,
  namespace: string,
  mountPath: (diskId: string) => string,
  attribution?: S3MountAttribution,
  sub?: string,
): Promise<ByeolMount> {
  const address = optionalEnv("BYEOL_MOUNT_ADDRESS");
  const secret = optionalEnv("BYEOL_TOKEN_SECRET");
  if (!address || !secret)
    throw new Error(
      "This deployment cannot mount workspaces: set BYEOL_MOUNT_ADDRESS and BYEOL_TOKEN_SECRET",
    );
  const { disk, token } = await byeolDiskToken(
    storage,
    namespace,
    TOKEN_TTL_SECONDS,
    sub ? { aud: "mount", sub: sub } : { aud: "mount" },
    attribution,
  );
  const path = mountPath(disk);

  return {
    env: { BYEOL_TOKEN: token },
    script: byeolMountScript(path, address, sub),
    path: path,
    drain: byeolDrainScript(path),
  };
}

/** The Byeol host's addresses as CIDRs, for an allow-list that takes no host names. */
export async function byeolMountCidrs(): Promise<string[]> {
  const { host, ip } = byeolMountHost();
  const addresses = ip
    ? [{ address: host, family: isIP(host) }]
    : await lookup(host, { all: true });

  return addresses.map(
    ({ address, family }): string => `${address}/${family === 6 ? 128 : 32}`,
  );
}

/** The host a sandbox dials to mount, for its network allow-list. */
export function byeolMountHost(): ByeolMountHost {
  const address = optionalEnv("BYEOL_MOUNT_ADDRESS");
  if (!address)
    throw new Error(
      "This deployment cannot mount workspaces: set BYEOL_MOUNT_ADDRESS",
    );
  const url = new URL(`tcp://${address.replace(TLS_SCHEME, "")}`);
  const host = url.hostname.replace(/^\[|\]$/g, "");

  return { host: host, port: Number(url.port), ip: isIP(host) !== 0 };
}

// `mountPath` is a shell word. The mount runs in its own session, so a kill of a finished
// command's group spares it. Its token file is replaced whole on every command, before anything
// touches the mount: one whose token a delete revoked waits for a newer one. A mount running for
// another `sub` (a fork's copy) is stopped first: Byeol refuses it this token.
export function byeolMountScript(
  mountPath: string,
  address: string,
  sub = "",
): string {
  const tls = address.startsWith(TLS_SCHEME);
  const server = shellQuote(tls ? address.slice(TLS_SCHEME.length) : address);
  const owner = shellQuote(sub);

  return [
    `m=${mountPath}`,
    `mkdir -p "$(dirname "$m")" || exit 1`,
    `(`,
    `exec 9>"$m.lock" && flock 9`,
    `put() { rm -f "$m.token.new" && (umask 077 && printf '%s\\n' "$BYEOL_TOKEN" >"$m.token.new") && mv -f "$m.token.new" "$m.token" && printf '%s\\n' ${owner} >"$m.token-sub"; }`,
    `same=0; [ "$(cat "$m.token-sub" 2>/dev/null)" = ${owner} ] && same=1`,
    `[ $same = 0 ] || put || exit 1`,
    `up=0`,
    `mountpoint -q "$m" && kill -0 "$(cat "$m.pid" 2>/dev/null)" 2>/dev/null && up=1`,
    `if [ $up = 1 ] && [ $same = 0 ]; then`,
    `up=0; ( ${byeolDrainScript('"$m"', SWAP_STEP_SECONDS)} ); saved=$?`,
    `pid=$(cat "$m.pid" 2>/dev/null); [ -z "$pid" ] || kill -9 "$pid" 2>/dev/null`,
    `fusermount3 -uz "$m" 2>/dev/null; rm -f "$m.pid"`,
    `[ $saved = 0 ] || exit 1`,
    `fi`,
    `[ $same = 1 ] || put || exit 1`,
    `if [ $up = 0 ]; then`,
    `command -v byeol >/dev/null 2>&1 || { echo "this sandbox has no byeol binary on its PATH, so it cannot mount the workspace: install byeol and fusermount3" >&2; exit 127; }`,
    `fusermount3 -uz "$m" 2>/dev/null`,
    `mkdir -p "$m" && rm -f "$m.pid"`,
    // The kernel's writeback cache turns an append into a write at an offset, over other mounts'.
    `setsid sh -c 'echo $$ > "$1.pid"; unset BYEOL_TOKEN; exec byeol mount --server "$2" $3 --no-writeback-cache --token-file "$1.token" --cache-dir "$1.cache" "$1"' sh "$m" ${server} ${tls ? "--tls" : "''"} </dev/null >"$m.log" 2>&1 9>&- &`,
    `n=0`,
    `until mountpoint -q "$m"; do`,
    `pid=$(cat "$m.pid" 2>/dev/null)`,
    `if { [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; } || [ $n -ge ${MOUNT_WAIT_TENTHS} ]; then echo "byeol mount failed: $(tail -n 3 "$m.log")" >&2; exit 1; fi`,
    `sleep 0.1; n=$((n + 1))`,
    `done`,
    `fi`,
    `) || exit $?`,
    `unset BYEOL_TOKEN`,
    `cd "$m" || exit 1`,
  ].join("\n");
}

/** Makes the namespace's disk ready and answers where and with what token a sandbox mounts it. */
export async function byeolMountTarget(
  storage: WorkspaceStorageConfig | undefined,
  namespace: string,
  attribution?: S3MountAttribution,
  sub?: string,
): Promise<ByeolMountTarget> {
  const address = optionalEnv("BYEOL_MOUNT_ADDRESS");
  if (!address)
    throw new Error(
      "This deployment cannot mount workspaces: set BYEOL_MOUNT_ADDRESS",
    );
  const { disk, token } = await byeolDiskToken(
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

/** Whether a sandbox's mount could still save its writes: its disk and its session are there. */
export async function mountCanShip(
  namespace: string,
  sub: string,
): Promise<boolean> {
  const disk = await byeolDisk(namespace);
  // A key that names no workspace says nothing about the disk.
  if (!workspaceDiskBase(disk.id)) return true;
  const revocation = await disk.revocation();

  return revocation !== null && !revocation.subs?.includes(sub);
}

/**
 * Ends the tokens one sandbox was handed for a namespace's disk, so a copy taken out of a
 * sandbox stops working once it is gone. Convex tries again what Byeol does not answer.
 */
export async function revokeSandboxTokens(
  namespace: string | undefined,
  sub: string,
): Promise<void> {
  if (!namespace) return;
  try {
    const disk = await byeolDisk(namespace);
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

/** `v2.<kid>.<claims>.<hmac-sha256 of "v2.<kid>.<claims>">`, base64url: Byeol's `verify_token`. */
export function mintByeolToken(
  secret: string,
  claims: ByeolTokenClaims,
): string {
  // Byeol's own field order, so a token is byte for byte the one `byeol token` prints.
  const json = JSON.stringify({
    aud: claims.aud,
    disk: claims.disk,
    exp: claims.exp,
    iat: claims.iat,
    write: claims.write,
    ...(claims.sub ? { sub: claims.sub } : {}),
    ...(claims.account ? { account: claims.account } : {}),
  });
  const body = `${tokenPrefix(secret)}${Buffer.from(json).toString("base64url")}`;

  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}

/** The claims of a token `mintByeolToken` signed with `secret`; null when forged or expired. */
export function verifyByeolToken(
  secret: string,
  token: string,
): ByeolTokenClaims | null {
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
): Promise<ByeolDisk> {
  if (!storage?.bucket)
    return await byeolDisk(namespace, undefined, () =>
      workspaceDiskLimits(attribution?.accountId ?? storage?.owner?.accountId),
    );
  const disk = await byeolDisk(namespace, async (self): Promise<void> => {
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

// A mount reads and writes through Byeol, never core, so a disk mounted but idle in core still
// needs its keys renewed for as long as such a mount may live. Runs every KEYS_SWEEP_MS.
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

// Answers when the keys run out, or null when `create` is off and the disk is gone. An AWS role
// is assumed here; every other key is read by Convex; a public bucket has none.
async function attachKeys(
  disk: ByeolDisk,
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

function eachMountScript(script: string): string {
  return [
    `rc=0`,
    // /proc/mounts writes a space in a path as \040, so a mount path is one word here.
    `for p in $(awk '$3 == "fuse.byeol" { print $2 }' /proc/mounts 2>/dev/null); do`,
    `( ${script} ) || rc=1`,
    `done`,
    `exit $rc`,
  ].join("\n");
}

function plainDiskKey(diskId: string, storage: WorkspaceStorageConfig): string {
  return `${diskId} ${workspaceStoreIdentity(storage)}`;
}

// Only renews: a disk deleted since (its workspace deleted) leaves the sweep, never comes back.
async function refreshPlainDisk(key: string, entry: PlainDisk): Promise<void> {
  const expiresAt = (await entry.keysExpireAt.catch((): null => null)) ?? 0;
  if (
    expiresAt - Date.now() > KEYS_REFRESH_MARGIN_MS &&
    (await entry.disk.plainKeys()) === "valid"
  )
    return;
  const renewed = await renewKeys(
    entry,
    entry.disk,
    entry.storage,
    entry.namespace,
    entry.attribution,
    false,
  );
  if (renewed === null && plainDisks.get(key) === entry) plainDisks.delete(key);
}

function renewKeys(
  entry: PlainDisk | undefined,
  disk: ByeolDisk,
  storage: WorkspaceStorageConfig,
  namespace: string,
  attribution: S3MountAttribution | undefined,
  create: boolean,
): Promise<number | null> {
  const keys = attachKeys(disk, storage, namespace, attribution, create);
  if (entry) entry.keysExpireAt = keys;

  return keys;
}

// A body that is not a JSON object with a numeric `exp` is no token.
function parseClaims(encoded: string): ByeolTokenClaims | null {
  try {
    const claims: unknown = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    );

    return typeof claims === "object" &&
      claims !== null &&
      "exp" in claims &&
      typeof claims.exp === "number"
      ? (claims as ByeolTokenClaims)
      : null;
  } catch {
    return null;
  }
}

// Byeol's `kid`: a server holding the current and previous secret picks one by it.
function tokenPrefix(secret: string): string {
  const kid = createHash("sha256")
    .update("byeol-kid:")
    .update(secret)
    .digest("hex")
    .slice(0, 16);

  return `v2.${kid}.`;
}
