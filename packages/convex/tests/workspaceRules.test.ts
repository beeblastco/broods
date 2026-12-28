/// <reference types="vite/client" />
import { fileSystemDiskId } from "../model/fileSystem";
import { sandboxHoldsWorkspace } from "../model/sandboxProviders";
import { convexTest } from "convex-test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { toPublicWorkspaceConfigResponse } from "../model/responses";
import { normalizeSandboxConfig } from "../model/sandboxRules";
import { listWorkspaceFiles } from "../model/workspaceFs";
import {
  normalizeCreateWorkspaceConfigInput,
  normalizeUpdateWorkspaceConfigInput,
  normalizeWorkspaceConfig,
  ownBucketStore,
  workspaceEnvRefFields,
  type WorkspaceConfig,
  workspaceStorageOwnAuth,
} from "../model/workspaceRules";
import { upsertEnvironmentVariable } from "../model/environmentWrites";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const R2_ENDPOINT =
  "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com";
const R2_BUCKET = {
  provider: "s3" as const,
  bucket: "agent-files",
  prefix: "broods/",
  endpoint: R2_ENDPOINT,
  auth: {
    type: "r2" as const,
    accessKeyId: "${R2_ACCESS_KEY_ID}",
    secretAccessKey: "${R2_SECRET_ACCESS_KEY}",
  },
};
const OWN_BUCKET = {
  provider: "s3" as const,
  bucket: "acme",
  prefix: "agents/",
  auth: {
    type: "assumeRole" as const,
    roleArn: "arn:aws:iam::111122223333:role/broods-mount",
  },
};

describe("workspace config", () => {
  it("defaults to an s3 workspace when config is empty or null", () => {
    expect(normalizeWorkspaceConfig(undefined)).toEqual({
      storage: { provider: "s3" },
    });
    expect(normalizeWorkspaceConfig({})).toEqual({
      storage: { provider: "s3" },
    });
  });

  it("rejects unsupported storage providers plus non-object storage/harness", () => {
    expect(() =>
      normalizeWorkspaceConfig({ storage: { provider: "vercel" } }),
    ).toThrow('config.storage.provider "vercel" is not supported yet');
    expect(() =>
      normalizeWorkspaceConfig({ storage: { provider: "ftp" } }),
    ).toThrow("config.storage.provider must be one of: s3, gcs, azure");
    expect(() => normalizeWorkspaceConfig({ storage: "s3" })).toThrow(
      "config.storage must be an object",
    );
    expect(() => normalizeWorkspaceConfig({ harness: true })).toThrow(
      "config.harness must be an object",
    );
    expect(() =>
      normalizeWorkspaceConfig({ harness: { workspace: "yes" } }),
    ).toThrow("config.harness.workspace must be an object");
    expect(() =>
      normalizeWorkspaceConfig({ harness: { workspace: { enabled: "yes" } } }),
    ).toThrow("config.harness.workspace.enabled must be a boolean");
  });

  it("keeps harness feature toggles when present and drops unknown fields", () => {
    expect(
      normalizeWorkspaceConfig({
        storage: { provider: "s3" },
        harness: { workspace: { enabled: false } },
        extra: "x",
      }),
    ).toEqual({
      storage: { provider: "s3" },
      harness: { workspace: { enabled: false } },
    });
    // Unknown harness keys, the old top-level `enabled` among them, are dropped.
    expect(
      normalizeWorkspaceConfig({
        storage: { provider: "s3" },
        harness: { enabled: true },
      }),
    ).toEqual({ storage: { provider: "s3" } });
  });

  it("normalizes the harness memory toggle and validates its shape", () => {
    expect(
      normalizeWorkspaceConfig({
        storage: { provider: "s3" },
        harness: { memory: { enabled: false } },
      }),
    ).toEqual({
      storage: { provider: "s3" },
      harness: { memory: { enabled: false } },
    });
    // Features default to on, so `enabled: true` or `{}` normalizes away to the omitted form.
    expect(
      normalizeWorkspaceConfig({
        storage: { provider: "s3" },
        harness: { workspace: { enabled: true }, memory: {} },
      }),
    ).toEqual({ storage: { provider: "s3" } });
    expect(() =>
      normalizeWorkspaceConfig({ harness: { memory: true } }),
    ).toThrow("config.harness.memory must be an object");
    expect(() =>
      normalizeWorkspaceConfig({ harness: { memory: { enabled: "yes" } } }),
    ).toThrow("config.harness.memory.enabled must be a boolean");
  });

  it("stores the isolation level and refuses booleans and unknown modes", () => {
    expect(
      normalizeWorkspaceConfig({
        storage: { provider: "s3" },
        isolation: "agent",
      }),
    ).toEqual({ storage: { provider: "s3" }, isolation: "agent" });
    expect(
      normalizeWorkspaceConfig({
        storage: { provider: "s3" },
        isolation: "conversation",
      }),
    ).toEqual({ storage: { provider: "s3" }, isolation: "conversation" });
    for (const isolation of [true, false, "channel"]) {
      expect(() => normalizeWorkspaceConfig({ isolation: isolation })).toThrow(
        "config.isolation must be one of: conversation, agent",
      );
    }
  });

  it("parses a bring-your-own bucket with assume-role auth", () => {
    expect(
      normalizeWorkspaceConfig({
        storage: {
          provider: "s3",
          bucket: "acme-workspaces",
          region: "us-west-2",
          endpoint: "https://s3.us-west-2.amazonaws.com",
          prefix: "agents/",
          auth: {
            type: "assumeRole",
            roleArn: "arn:aws:iam::111122223333:role/broods-mount",
          },
        },
      }),
    ).toEqual({
      storage: {
        provider: "s3",
        bucket: "acme-workspaces",
        region: "us-west-2",
        endpoint: "https://s3.us-west-2.amazonaws.com",
        prefix: "agents/",
        auth: {
          type: "assumeRole",
          roleArn: "arn:aws:iam::111122223333:role/broods-mount",
        },
      },
    });
  });

  it("refuses a customer-chosen externalId: Broods assigns it per account", () => {
    for (const externalId of ["ext-1", "", null]) {
      expect(() =>
        normalizeWorkspaceConfig({
          storage: {
            provider: "s3",
            bucket: "acme-workspaces",
            prefix: "agents/",
            auth: {
              type: "assumeRole",
              roleArn: "arn:aws:iam::111122223333:role/broods-mount",
              externalId: externalId,
            },
          },
        }),
      ).toThrow(
        /config\.storage\.auth\.externalId is no longer accepted: Broods assigns the external id.*GET \/v1\/account\/storage-trust/,
      );
    }
  });

  it("drops a stored externalId on a PATCH that sends it as null", () => {
    const existing = {
      storage: {
        provider: "s3",
        bucket: "acme-workspaces",
        prefix: "agents/",
        auth: {
          type: "assumeRole",
          roleArn: "arn:aws:iam::111122223333:role/broods-mount",
          externalId: "old",
        },
      },
    } as unknown as WorkspaceConfig;
    expect(
      normalizeUpdateWorkspaceConfigInput(existing, {
        config: { storage: { auth: { externalId: null } } },
      }).config.storage.auth,
    ).toEqual({
      type: "assumeRole",
      roleArn: "arn:aws:iam::111122223333:role/broods-mount",
    });
    expect(() =>
      normalizeUpdateWorkspaceConfigInput(existing, { name: "renamed" }),
    ).not.toThrow();
  });

  it("accepts managed auth and an assume-role", () => {
    expect(
      normalizeWorkspaceConfig({
        storage: { provider: "s3", auth: { type: "managed" } },
      }),
    ).toEqual({ storage: { provider: "s3", auth: { type: "managed" } } });
    expect(
      normalizeWorkspaceConfig({
        storage: {
          provider: "s3",
          bucket: "acme",
          prefix: "p",
          auth: { type: "assumeRole", roleArn: "arn:aws:iam::1:role/r" },
        },
      }),
    ).toEqual({
      storage: {
        provider: "s3",
        bucket: "acme",
        prefix: "p",
        auth: { type: "assumeRole", roleArn: "arn:aws:iam::1:role/r" },
      },
    });
  });

  it("keeps only a wish for fast saves, and refuses safe ones on your own bucket", () => {
    const storage = (value: object): unknown =>
      normalizeWorkspaceConfig({ storage: value }).storage;

    expect(storage({ saves: "fast" })).toEqual({
      provider: "s3",
      saves: "fast",
    });
    expect(storage({ saves: "safe" })).toEqual({ provider: "s3" });
    expect(storage({ ...OWN_BUCKET, saves: "fast" })).toEqual({
      ...OWN_BUCKET,
      saves: "fast",
    });
    expect(() => storage({ ...OWN_BUCKET, saves: "safe" })).toThrow(
      'config.storage.saves "safe" is not available on your own bucket',
    );
    expect(() => storage({ saves: "sometimes" })).toThrow(
      "config.storage.saves",
    );
  });

  it("refuses a region or a bucket that could change the URL a disk is reached at", () => {
    const own = (storage: Record<string, unknown>): unknown =>
      normalizeWorkspaceConfig({
        storage: {
          provider: "s3",
          bucket: "acme",
          prefix: "p",
          auth: { type: "assumeRole", roleArn: "arn:aws:iam::1:role/r" },
          ...storage,
        },
      });
    const gcs = {
      provider: "gcs",
      auth: { type: "gcs", serviceAccountKey: "${GCS_KEY}" },
    };
    const azure = {
      provider: "azure",
      account: "acmefiles",
      auth: { type: "azure", accountKey: "${AZURE_KEY}" },
    };

    for (const region of ["x@127.0.0.1:7071/v1/disks?", "EU", "a".repeat(33)])
      expect(() => own({ region: region }), region).toThrow("storage.region");
    for (const prefix of [
      "team*",
      "a?b",
      "a#b",
      "a\\b",
      "a\nb",
      "a/../b",
      "./a",
      "a/%2e%2e/b",
    ])
      expect(() => own({ prefix: prefix }), prefix).toThrow("storage.prefix");
    for (const prefix of ["team/..a/b.c", "100%/x y", "/a/b/"])
      expect(() => own({ prefix: prefix }), prefix).not.toThrow();
    for (const endpoint of [
      "https://user:pw@s3.example.com",
      "https://s3.example.com/?x=1",
      "https://s3.example.com/#x",
    ])
      expect(() => own({ endpoint: endpoint }), endpoint).toThrow(
        "no user, query or fragment",
      );
    for (const storage of [
      { bucket: "platform-files/sub" },
      { bucket: "acme?x" },
      { bucket: "ab" },
      { ...gcs, bucket: "acme/sub" },
      { ...azure, bucket: "acme/sub" },
      { ...azure, bucket: "acme--files" },
    ])
      expect(() => own(storage), storage.bucket).toThrow("storage.bucket");
    for (const storage of [
      { bucket: "acme.files-1", region: "us-gov-west-1" },
      { ...gcs, bucket: "acme_files.example.com" },
      { ...azure, bucket: "acme-files" },
    ])
      expect(() => own(storage), storage.bucket).not.toThrow();
  });

  it("rejects malformed storage auth and fields", () => {
    expect(() =>
      normalizeWorkspaceConfig({
        storage: { provider: "s3", auth: { type: "assumeRole" } },
      }),
    ).toThrow("config.storage.auth.roleArn must be a non-empty string");
    expect(() =>
      normalizeWorkspaceConfig({
        storage: { provider: "s3", auth: { type: "ssh" } },
      }),
    ).toThrow(
      "config.storage.auth.type must be one of: managed, assumeRole, r2, keys, gcs, azure, anonymous",
    );
    expect(() =>
      normalizeWorkspaceConfig({
        storage: { provider: "s3", auth: "managed" },
      }),
    ).toThrow("config.storage.auth must be an object");
    expect(() =>
      normalizeWorkspaceConfig({ storage: { provider: "s3", bucket: 5 } }),
    ).toThrow("config.storage.bucket must be a string");
  });

  it("refuses a name with a line break or another control character", () => {
    for (const name of ["two\nlines", "a\u0000b", "a\u001b[31mb"]) {
      const input = { name: name, config: {} };
      expect(() => normalizeCreateWorkspaceConfigInput(input)).toThrow(
        "name must not contain control characters",
      );
      expect(() =>
        normalizeUpdateWorkspaceConfigInput(
          normalizeWorkspaceConfig({}),
          input,
        ),
      ).toThrow("name must not contain control characters");
    }
  });

  it("trims name/description through create input", () => {
    expect(
      normalizeCreateWorkspaceConfigInput({
        name: "  notes  ",
        description: "  shared notes  ",
        config: { harness: { workspace: { enabled: false } } },
      }),
    ).toEqual({
      name: "notes",
      description: "shared notes",
      config: {
        storage: { provider: "s3" },
        harness: { workspace: { enabled: false } },
      },
    });
  });

  it("merges a config patch on update and clears description with null", () => {
    const existing: WorkspaceConfig = {
      storage: { provider: "s3" },
      harness: { workspace: { enabled: false } },
    };
    const patched = normalizeUpdateWorkspaceConfigInput(existing, {
      name: "renamed",
      description: null,
      config: { harness: { workspace: { enabled: true } } },
    });
    // Re-enabling removes the opt-out rather than storing `enabled: true`.
    expect(patched).toEqual({
      name: "renamed",
      description: null,
      config: { storage: { provider: "s3" } },
    });
  });

  it("refuses an update that moves an existing workspace to other storage", () => {
    const ownBucket: WorkspaceConfig = {
      storage: {
        provider: "s3",
        bucket: "acme-workspaces",
        prefix: "agents/",
        auth: {
          type: "assumeRole",
          roleArn: "arn:aws:iam::111122223333:role/broods-mount",
        },
      },
    };
    const moves = [
      { storage: { bucket: "acme-other" } },
      { storage: { prefix: "elsewhere" } },
      { storage: { region: "eu-west-1" } },
      { storage: { bucket: null, prefix: null, auth: null } },
    ];

    for (const config of moves)
      expect(() =>
        normalizeUpdateWorkspaceConfigInput(ownBucket, { config: config }),
      ).toThrow(
        /^A workspace's storage cannot change .*Create a new workspace for the new storage$/,
      );
    expect(() =>
      normalizeUpdateWorkspaceConfigInput(
        { storage: { provider: "s3" } },
        { config: ownBucket },
      ),
    ).toThrow(/cannot change/);
    // A new role or the same prefix spelled with its slash is the same store.
    expect(
      normalizeUpdateWorkspaceConfigInput(ownBucket, {
        config: {
          storage: {
            prefix: "agents",
            auth: {
              type: "assumeRole",
              roleArn: "arn:aws:iam::111122223333:role/broods-mount-2",
            },
          },
        },
      }).config.storage.prefix,
    ).toBe("agents");
  });

  it("keeps the existing config when no config patch is supplied", () => {
    const existing: WorkspaceConfig = {
      storage: { provider: "s3" },
      harness: { memory: { enabled: false } },
    };
    expect(
      normalizeUpdateWorkspaceConfigInput(existing, { name: "renamed" }),
    ).toEqual({ name: "renamed", config: existing });
  });

  it("projects the config unredacted with ISO timestamps (no secrets)", () => {
    const doc = {
      _id: "ws_1",
      _creationTime: 0,
      accountId: "acct_1",
      name: "notes",
      config: { storage: { provider: "s3" } },
      createdAt: Date.parse("2026-01-01T00:00:00.000Z"),
      updatedAt: Date.parse("2026-01-01T00:00:00.000Z"),
    } as unknown as Doc<"workspaceConfigs">;
    expect(toPublicWorkspaceConfigResponse(doc)).toEqual({
      accountId: "acct_1",
      workspaceId: "ws_1",
      name: "notes",
      config: { storage: { provider: "s3" } },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
  });
});

describe("workspace storage prefix", () => {
  it("requires a prefix for a bring-your-own bucket", () => {
    expect(() =>
      normalizeWorkspaceConfig({ storage: { provider: "s3", bucket: "acme" } }),
    ).toThrow(
      "config.storage.prefix is required when config.storage.bucket is set",
    );
    expect(() =>
      normalizeWorkspaceConfig({
        storage: { provider: "s3", bucket: "acme", prefix: "/" },
      }),
    ).toThrow(
      "config.storage.prefix is required when config.storage.bucket is set",
    );
    expect(
      normalizeWorkspaceConfig({
        storage: { ...OWN_BUCKET, prefix: "agents" },
      }).storage,
    ).toEqual({ ...OWN_BUCKET, prefix: "agents" });
  });
});

describe("workspace storage access", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("requires a named bucket to bring its own auth", () => {
    expect(() =>
      normalizeWorkspaceConfig({
        storage: { provider: "s3", bucket: "acme", prefix: "agents" },
      }),
    ).toThrow('is required when config.storage.bucket is set on provider "s3"');
    expect(() =>
      normalizeWorkspaceConfig({
        storage: { ...OWN_BUCKET, auth: { type: "managed" } },
      }),
    ).toThrow('is required when config.storage.bucket is set on provider "s3"');
  });

  it("refuses a platform bucket, whatever its case", () => {
    vi.stubEnv("SKILLS_BUCKET_NAME", "Platform-Skills");
    expect(() =>
      normalizeWorkspaceConfig({
        storage: { ...OWN_BUCKET, bucket: "platform-SKILLS" },
      }),
    ).toThrow("config.storage.bucket must be a bucket you own");
  });

  it("refuses a role in the platform account", () => {
    vi.stubEnv("CONVEX_AWS_ROLE_ARN", "arn:aws:iam::999900001111:role/convex");
    expect(() =>
      normalizeWorkspaceConfig({
        storage: {
          ...OWN_BUCKET,
          auth: {
            type: "assumeRole",
            roleArn: "arn:aws:iam::999900001111:role/anything",
          },
        },
      }),
    ).toThrow("roleArn must not be a role in the platform AWS account");
    expect(() =>
      normalizeWorkspaceConfig({
        storage: {
          ...OWN_BUCKET,
          auth: { type: "assumeRole", roleArn: "not-an-arn" },
        },
      }),
    ).toThrow("roleArn must be an IAM role ARN");
  });

  it("requires a public https endpoint unless the operator allows private ones", () => {
    const storage = { ...OWN_BUCKET, endpoint: "http://10.0.0.5:9000" };
    expect(() => normalizeWorkspaceConfig({ storage: storage })).toThrow(
      "config.storage.endpoint must use https",
    );
    expect(() =>
      normalizeWorkspaceConfig({
        storage: { ...OWN_BUCKET, endpoint: "https://169.254.169.254" },
      }),
    ).toThrow("must not point to a private or internal address");
    expect(() =>
      normalizeWorkspaceConfig({
        storage: { provider: "s3", endpoint: "https://r2.example.com" },
      }),
    ).toThrow("config.storage.endpoint requires config.storage.bucket");
    vi.stubEnv("ALLOW_PRIVATE_STORAGE_ENDPOINTS", "true");
    expect(normalizeWorkspaceConfig({ storage: storage }).storage).toEqual(
      storage,
    );
    const clusterStorage = { ...OWN_BUCKET, endpoint: "http://minio:9000" };
    expect(
      normalizeWorkspaceConfig({ storage: clusterStorage }).storage,
    ).toEqual(clusterStorage);
    expect(() =>
      normalizeWorkspaceConfig({
        storage: { ...OWN_BUCKET, endpoint: "http://r2.example.com" },
      }),
    ).toThrow("config.storage.endpoint must use https");
  });

  it("refuses a stored row that names a bucket without its own auth at resolve time", async () => {
    await expect(
      listWorkspaceFiles({
        accountId: "acct_1",
        workspaceId: "ws_1",
        storage: { provider: "s3", bucket: "acme", prefix: "agents/" },
      }),
    ).rejects.toThrow(
      'is required when config.storage.bucket is set on provider "s3"',
    );
  });

  it("lists the stored rows the rules refuse", async () => {
    const t = convexTest(schema, modules);
    const now = Date.now();
    const refusedId = await t.run(async (ctx) => {
      const orgId = await ctx.db.insert("orgs", {
        name: "Beeblast",
        slug: "beeblast",
        ownerAuthId: "auth_owner",
        plan: "free",
        createdAt: now,
      });
      const accountId = await ctx.db.insert("accounts", {
        orgId: orgId,
        username: "beeblast",
        secretHash: "hash",
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      const row = {
        accountId: accountId,
        createdAt: now,
        updatedAt: now,
      };
      await ctx.db.insert("workspaceConfigs", {
        ...row,
        name: "managed",
        config: { storage: { provider: "s3" } },
      });
      await ctx.db.insert("workspaceConfigs", {
        ...row,
        name: "own",
        config: { storage: OWN_BUCKET },
      });

      return await ctx.db.insert("workspaceConfigs", {
        ...row,
        name: "refused",
        config: { storage: { provider: "s3", bucket: "acme", prefix: "a/" } },
      });
    });

    const result = await t.query(
      internal.workspace.configs.listStorageRuleViolations,
      { paginationOpts: { numItems: 10, cursor: null } },
    );
    expect(result.isDone).toBe(true);
    expect(result.violations).toEqual([
      expect.objectContaining({
        workspaceId: refusedId,
        name: "refused",
        bucket: "acme",
      }),
    ]);
  });

  it("refuses the retired sandbox s3Endpoint option with its replacement", () => {
    expect(() =>
      normalizeSandboxConfig({
        provider: "daytona",
        options: { s3Endpoint: "https://s3.example.com" },
      }),
    ).toThrow(
      "config.options.s3Endpoint was removed; leave it out, workspaces mount through the deployment's file server",
    );
  });
});

describe("R2 workspace storage", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("accepts an R2 bucket whose keys are env refs on the account R2 endpoint", () => {
    expect(normalizeWorkspaceConfig({ storage: R2_BUCKET }).storage).toEqual(
      R2_BUCKET,
    );
    expect(() =>
      normalizeWorkspaceConfig({
        storage: {
          ...R2_BUCKET,
          auth: { ...R2_BUCKET.auth, secretAccessKey: "plain-secret" },
        },
      }),
    ).toThrow("must be one ${NAME} env reference");
    expect(() =>
      normalizeWorkspaceConfig({
        storage: { ...R2_BUCKET, endpoint: "https://s3.example.com" },
      }),
    ).toThrow("your account R2 endpoint");
    expect(() =>
      normalizeWorkspaceConfig({
        storage: { provider: "s3", auth: R2_BUCKET.auth },
      }),
    ).toThrow('"r2" requires config.storage.bucket');
    expect(() =>
      normalizeWorkspaceConfig({
        storage: { ...R2_BUCKET, region: "eu-west-1" },
      }),
    ).toThrow('config.storage.region must be "auto" or omitted for R2');
    expect(() =>
      normalizeWorkspaceConfig({
        storage: { ...R2_BUCKET, bucket: "${R2_BUCKET}" },
      }),
    ).toThrow("config.storage.bucket cannot be an env reference");
  });

  it("mints scoped credentials only for the owner's own prefix", async () => {
    vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
    const t = convexTest(schema, modules);
    const now = Date.now();
    const { accountId, otherAccountId } = await t.run(async (ctx) => {
      const orgId = await ctx.db.insert("orgs", {
        name: "Beeblast",
        slug: "beeblast",
        ownerAuthId: "auth_owner",
        plan: "free",
        createdAt: now,
      });
      const account = {
        orgId: orgId,
        status: "active" as const,
        createdAt: now,
        updatedAt: now,
      };
      const accountId = await ctx.db.insert("accounts", {
        ...account,
        username: "beeblast",
        secretHash: "hash",
      });
      const otherAccountId = await ctx.db.insert("accounts", {
        ...account,
        username: "other",
        secretHash: "other-hash",
      });

      return { accountId: accountId, otherAccountId: otherAccountId };
    });
    const workspaceId = await t.mutation(internal.workspace.configs.create, {
      accountId: accountId,
      name: "r2",
      config: { storage: R2_BUCKET },
    });
    for (const [name, value] of [
      ["R2_ACCESS_KEY_ID", "parent-key-id"],
      ["R2_SECRET_ACCESS_KEY", "parent-secret"],
    ]) {
      await t.mutation(internal.account.envVars.set, {
        accountId: accountId,
        name: name!,
        value: value!,
      });
    }

    const credentials = await t.mutation(
      internal.workspace.configs.bucketCredentials,
      {
        accountId: accountId,
        workspaceId: workspaceId,
        prefix: "broods/conversation/abc/",
      },
    );

    if (!("sessionToken" in credentials) || !credentials.sessionToken)
      throw new Error("R2 keys carry a session token");
    expect(credentials.accessKeyId).toBe("parent-key-id");
    const jwt = atob(credentials.sessionToken).replace(/^jwt\//, "");
    const [header, payload, signature] = jwt.split(".");
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode("parent-secret"),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const decode = (part: string): Uint8Array<ArrayBuffer> =>
      Uint8Array.from(
        atob(part.replace(/-/g, "+").replace(/_/g, "/")),
        (char) => char.charCodeAt(0),
      );
    expect(
      await crypto.subtle.verify(
        "HMAC",
        key,
        decode(signature!),
        new TextEncoder().encode(`${header}.${payload}`),
      ),
    ).toBe(true);
    expect(
      JSON.parse(new TextDecoder().decode(decode(payload!))),
    ).toMatchObject({
      bucket: "agent-files",
      scope: "object-read-write",
      paths: { prefixPaths: ["broods/conversation/abc/"] },
      sub: "0123456789abcdef0123456789abcdef",
      iss: "parent-key-id",
      aud: new URL(R2_ENDPOINT).host,
    });
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(jwt),
    );
    expect(credentials.secretAccessKey).toBe(
      Buffer.from(digest).toString("hex"),
    );

    await expect(
      t.mutation(internal.workspace.configs.bucketCredentials, {
        accountId: accountId,
        workspaceId: workspaceId,
        prefix: "other/",
      }),
    ).rejects.toThrow("outside the workspace prefix");
    await expect(
      t.mutation(internal.workspace.configs.bucketCredentials, {
        accountId: otherAccountId,
        workspaceId: workspaceId,
        prefix: "broods/",
      }),
    ).rejects.toThrow("Workspace not found");
    await expect(
      t.mutation(internal.account.envVars.remove, {
        accountId: accountId,
        name: "R2_SECRET_ACCESS_KEY",
      }),
    ).rejects.toThrow("still referenced by a workspace's bucket keys");
    await t.mutation(internal.workspace.configs.update, {
      accountId: accountId,
      workspaceId: workspaceId,
      config: { storage: { provider: "s3" } },
    });
    expect(
      await t.mutation(internal.account.envVars.remove, {
        accountId: accountId,
        name: "R2_SECRET_ACCESS_KEY",
      }),
    ).toBe(true);
  });

  it("mints a CLI-synced workspace's credentials from its stage env vars", async (): Promise<void> => {
    vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
    const t = convexTest(schema, modules);
    const now = Date.now();
    const { accountId, projectId, stageId, workspaceId } = await t.run(
      async (ctx) => {
        const orgId = await ctx.db.insert("orgs", {
          name: "Beeblast",
          slug: "beeblast",
          ownerAuthId: "auth_owner",
          plan: "free",
          createdAt: now,
        });
        const accountId = await ctx.db.insert("accounts", {
          orgId: orgId,
          status: "active",
          username: "beeblast",
          secretHash: "hash",
          createdAt: now,
          updatedAt: now,
        });
        const projectId = await ctx.db.insert("projects", {
          authId: "auth_owner",
          orgId: orgId,
          name: "app",
          slug: "app",
          updatedAt: now,
        });
        const stageId = await ctx.db.insert("stages", {
          authId: "auth_owner",
          projectId: projectId,
          name: "Development",
          kind: "development",
          isDefault: true,
          updatedAt: now,
        });
        await upsertEnvironmentVariable(ctx, {
          projectId: projectId,
          stageId: stageId,
          name: "R2_ACCESS_KEY_ID",
          value: "stage-key-id",
        });
        const workspaceId = await ctx.db.insert("workspaceConfigs", {
          accountId: accountId,
          projectId: projectId,
          stageId: stageId,
          name: "r2",
          config: { storage: R2_BUCKET },
          createdAt: now,
          updatedAt: now,
        });

        return {
          accountId: accountId,
          projectId: projectId,
          stageId: stageId,
          workspaceId: workspaceId,
        };
      },
    );
    const mint = async (): Promise<string> => {
      const keys = await t.mutation(
        internal.workspace.configs.bucketCredentials,
        { accountId: accountId, workspaceId: workspaceId, prefix: "broods/" },
      );

      return "accessKeyId" in keys ? keys.accessKeyId : "";
    };

    await expect(mint()).rejects.toThrow(
      "${R2_SECRET_ACCESS_KEY} has no value; set it with broods env set",
    );
    await t.run(async (ctx) => {
      await upsertEnvironmentVariable(ctx, {
        projectId: projectId,
        stageId: stageId,
        name: "R2_SECRET_ACCESS_KEY",
        value: "stage-secret",
      });
    });
    expect(await mint()).toBe("stage-key-id");
  });
});

describe("own-bucket backends", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const KEYS = {
    provider: "s3" as const,
    bucket: "files",
    prefix: "agents/",
    endpoint: "https://s3.eu-central-003.backblazeb2.com",
    auth: {
      type: "keys" as const,
      accessKeyId: "${B2_KEY_ID}",
      secretAccessKey: "${B2_SECRET}",
    },
  };
  const GCS = {
    provider: "gcs" as const,
    bucket: "files",
    prefix: "agents/",
    auth: { type: "gcs" as const, serviceAccountKey: "${GCS_KEY}" },
  };
  const AZURE = {
    provider: "azure" as const,
    account: "acmefiles",
    bucket: "workspaces",
    prefix: "agents/",
    auth: { type: "azure" as const, accountKey: "${AZURE_KEY}" },
  };

  it("takes static keys on any S3-compatible store, GCS and Azure, each key an env ref", () => {
    for (const storage of [KEYS, GCS, AZURE])
      expect(normalizeWorkspaceConfig({ storage: storage }).storage).toEqual(
        storage,
      );
    const client = {
      ...AZURE,
      auth: {
        type: "azure" as const,
        tenantId: "acme.onmicrosoft.com",
        clientId: "0f9a4c1e-1111-4222-8333-abcdefabcdef",
        clientSecret: "${AZURE_SECRET}",
      },
    };
    expect(normalizeWorkspaceConfig({ storage: client }).storage).toEqual(
      client,
    );
    for (const bad of [
      { tenantId: "acme/../common" },
      { tenantId: "acme..com" },
      { tenantId: "x@127.0.0.1:7071" },
      { clientId: "client" },
      { clientId: `${client.auth.clientId}&scope=x` },
    ])
      expect(() =>
        normalizeWorkspaceConfig({
          storage: { ...client, auth: { ...client.auth, ...bad } },
        }),
      ).toThrow(`config.storage.auth.${Object.keys(bad)[0]} must be`);
    expect(() =>
      normalizeWorkspaceConfig({
        storage: { ...KEYS, auth: { ...KEYS.auth, secretAccessKey: "raw" } },
      }),
    ).toThrow("secretAccessKey must be one ${NAME} env reference");
    expect(() =>
      normalizeWorkspaceConfig({
        storage: { ...AZURE, auth: { ...client.auth, accountKey: "${K}" } },
      }),
    ).toThrow("takes accountKey, or tenantId, clientId and clientSecret");
  });

  it("keeps each auth to its provider and each field to where it means something", () => {
    expect(() =>
      normalizeWorkspaceConfig({ storage: { ...GCS, auth: KEYS.auth } }),
    ).toThrow('"gcs", "anonymous" is required');
    expect(() =>
      normalizeWorkspaceConfig({ storage: { ...KEYS, auth: GCS.auth } }),
    ).toThrow('"assumeRole", "r2", "keys", "anonymous" is required');
    expect(() =>
      normalizeWorkspaceConfig({ storage: { ...GCS, region: "eu" } }),
    ).toThrow('config.storage.region is only for provider "s3"');
    expect(() =>
      normalizeWorkspaceConfig({ storage: { ...AZURE, account: "Bad_Name" } }),
    ).toThrow("config.storage.account must be the Azure storage account");
    expect(() =>
      normalizeWorkspaceConfig({ storage: { ...KEYS, account: "acme" } }),
    ).toThrow('config.storage.account is only for provider "azure"');
    expect(() =>
      normalizeWorkspaceConfig({ storage: { provider: "gcs" } }),
    ).toThrow('config.storage.provider "gcs" requires config.storage.bucket');
    expect(() =>
      normalizeWorkspaceConfig({
        storage: { ...KEYS, endpoint: "http://10.0.0.5:9000" },
      }),
    ).toThrow("config.storage.endpoint must use https");
  });

  it("reads a public bucket with no keys on any provider", () => {
    for (const provider of ["s3", "gcs"] as const) {
      const storage = {
        provider: provider,
        bucket: "public-data",
        prefix: "datasets/",
        auth: { type: "anonymous" as const },
      };
      expect(normalizeWorkspaceConfig({ storage: storage }).storage).toEqual(
        storage,
      );
      expect(
        workspaceEnvRefFields(normalizeWorkspaceConfig({ storage: storage })),
      ).toEqual({ r2AccessKeyEnv: undefined, r2SecretAccessKeyEnv: undefined });
    }
  });

  it("indexes every secret env ref, so deleting one the workspace uses is refused", () => {
    expect(workspaceEnvRefFields({ storage: KEYS })).toEqual({
      r2AccessKeyEnv: "B2_KEY_ID",
      r2SecretAccessKeyEnv: "B2_SECRET",
    });
    expect(workspaceEnvRefFields({ storage: GCS })).toEqual({
      r2AccessKeyEnv: "GCS_KEY",
      r2SecretAccessKeyEnv: undefined,
    });
    expect(workspaceEnvRefFields({ storage: AZURE }).r2AccessKeyEnv).toBe(
      "AZURE_KEY",
    );
  });

  it("builds the store the file server is handed: scheme, Azure account, and no region to detect", () => {
    expect(
      ownBucketStore(KEYS, "agents/", {
        accessKeyId: "id",
        secretAccessKey: "s",
      }),
    ).toEqual({
      scheme: "s3",
      bucket: "files",
      prefix: "agents/",
      endpoint: KEYS.endpoint,
      credentials: { accessKeyId: "id", secretAccessKey: "s" },
    });
    expect(ownBucketStore(AZURE, "agents/x/", { accountKey: "k" })).toEqual({
      scheme: "az",
      bucket: "acmefiles/workspaces",
      prefix: "agents/x/",
      credentials: { accountKey: "k" },
    });
    expect(
      ownBucketStore(
        { ...GCS, auth: { type: "anonymous" } },
        "agents/",
        undefined,
      ),
    ).toEqual({ scheme: "gs", bucket: "files", prefix: "agents/" });
  });

  it("hands out the stored keys, and Azure's app keys with their ids", async () => {
    vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
    const t = convexTest(schema, modules);
    const now = Date.now();
    const accountId = await t.run(async (ctx) => {
      const orgId = await ctx.db.insert("orgs", {
        name: "Beeblast",
        slug: "beeblast",
        ownerAuthId: "auth_owner",
        plan: "free",
        createdAt: now,
      });

      return await ctx.db.insert("accounts", {
        orgId: orgId,
        status: "active" as const,
        createdAt: now,
        updatedAt: now,
        username: "beeblast",
        secretHash: "hash",
      });
    });
    for (const [name, value] of [
      ["B2_KEY_ID", "key-id"],
      ["B2_SECRET", "key-secret"],
      ["AZURE_SECRET", "app-secret"],
    ])
      await t.mutation(internal.account.envVars.set, {
        accountId: accountId,
        name: name!,
        value: value!,
      });
    const keysId = await t.mutation(internal.workspace.configs.create, {
      accountId: accountId,
      name: "keys",
      config: { storage: KEYS },
    });
    const azureId = await t.mutation(internal.workspace.configs.create, {
      accountId: accountId,
      name: "azure",
      config: {
        storage: {
          ...AZURE,
          auth: {
            type: "azure",
            tenantId: "tenant",
            clientId: "0f9a4c1e-1111-4222-8333-abcdefabcdef",
            clientSecret: "${AZURE_SECRET}",
          },
        },
      },
    });

    expect(
      await t.mutation(internal.workspace.configs.bucketCredentials, {
        accountId: accountId,
        workspaceId: keysId,
        prefix: "agents/",
      }),
    ).toEqual({ accessKeyId: "key-id", secretAccessKey: "key-secret" });
    expect(
      await t.mutation(internal.workspace.configs.bucketCredentials, {
        accountId: accountId,
        workspaceId: azureId,
        prefix: "agents/",
      }),
    ).toEqual({
      tenantId: "tenant",
      clientId: "0f9a4c1e-1111-4222-8333-abcdefabcdef",
      clientSecret: "app-secret",
    });
    await expect(
      t.mutation(internal.account.envVars.remove, {
        accountId: accountId,
        name: "AZURE_SECRET",
      }),
    ).rejects.toThrow("still referenced by a workspace's bucket keys");
  });
});

describe("workspace storage on the file system", () => {
  it("refuses the removed disk storage with what to do instead", () => {
    expect(() =>
      normalizeWorkspaceConfig({ storage: { provider: "disk" } }),
    ).toThrow('"disk" was removed: every workspace is a file system disk now');
  });

  it("leaves a retired disk by the null its refusal names, and by nothing less", () => {
    const retired = { storage: { provider: "disk" as never } };
    const patch = (config: object): object =>
      normalizeUpdateWorkspaceConfigInput(retired, { config: config }).config;

    expect(() => patch({})).toThrow("set config.storage to null in a PATCH");
    expect(patch({ storage: null })).toEqual({ storage: { provider: "s3" } });
    expect(() => workspaceStorageOwnAuth(retired.storage)).toThrow(
      '"disk" was removed',
    );
  });

  it("mounts on the sandboxes that run file-system mount or read it over the file API, and on nothing else", () => {
    for (const provider of [
      "machine",
      "sandbox",
      "daytona",
      "vercel",
      "worker",
      "lambda",
    ])
      expect(sandboxHoldsWorkspace({ provider: provider })).toBe(true);
    for (const provider of ["e2b", "cloudflare", "custom"])
      expect(sandboxHoldsWorkspace({ provider: provider })).toBe(false);
  });

  it("names one disk per namespace within the file server's id rules", async () => {
    const base = "fs-5b8b6a7019251b79d388ec03c44dcc3751e6cddc";
    const isolated = await fileSystemDiskId(
      `${base}/agent/fs-0123/users/fs-4567`,
    );
    expect(await fileSystemDiskId(base)).toBe(base);
    expect(isolated).toMatch(/^[a-z0-9-]{1,64}$/);
    expect(isolated.startsWith(`${base}-`)).toBe(true);
    expect(await fileSystemDiskId(`${base}/agent/fs-89ab`)).not.toBe(isolated);
  });
});
