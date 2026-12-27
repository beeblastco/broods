import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { AgentRecord } from "../src/shared/domain/agents.ts";
import {
  hashAccountSecret,
  type AccountRecord,
} from "../src/shared/domain/accounts.ts";
import type { RolePrincipal } from "@broods/convex/model/apiAuthorization";
import { VIA_GATEWAY_HEADER } from "@broods/convex/model/serviceBridge";
import { sealStageSessionTicket } from "@broods/convex/model/stageSessionTicket";
import {
  AccountCipher,
  createWrappedAccountKey,
  type EncryptedBlob,
} from "@broods/convex/model/envelope";
import {
  sealUserToken,
  USER_TOKEN_HEADER,
} from "@broods/convex/model/userToken";
import { resetAccountKeysForTests } from "../src/shared/convex/account-keys.ts";
import { sealRunToken } from "../src/shared/run-token.ts";
import {
  getStorage,
  resetStorageForTests,
  setStorageForTests,
  type Storage,
} from "../src/shared/storage.ts";
import {
  claimLastUsedWrite,
  extractBearerToken,
  holdsCredential,
  isServiceToken,
  resolveBearerAuth,
  resolveDirectAuthAndAgent,
} from "../src/shared/auth.ts";

const ACCOUNT: AccountRecord = {
  accountId: "acct_1",
  username: "tester",
  secretHash: hashAccountSecret("bask_known-secret"),
  status: "active",
  createdAt: "2026-06-01T00:00:00.000Z",
  updatedAt: "2026-06-01T00:00:00.000Z",
};
const AGENT: AgentRecord = {
  accountId: "acct_1",
  agentId: "agent_1",
  name: "Tester",
  config: {},
  createdAt: "2026-06-01T00:00:00.000Z",
  updatedAt: "2026-06-01T00:00:00.000Z",
};
const DEPLOYMENT_API_KEY = "bsk_known-key";
const ROLE_PRINCIPAL: RolePrincipal = {
  accountId: "acct_1",
  roleId: "brole_1",
  policy: {
    version: 1,
    rules: [{ id: "r1", effect: "allow", actions: ["sandboxes:write"] }],
  },
};
const ROLE_SESSION_TOKEN = "bsts_known-session";
const SCOPED_KEY = "bask_scoped-key";

let accountsById: Record<string, AccountRecord>;
let accountsBySecretHash: Record<string, AccountRecord>;
let runtimeKeyHashes: Set<string>;
let agentsById: Record<string, AgentRecord>;
let roleSessionsByTokenHash: Record<string, RolePrincipal>;
let userTokenSecret: EncryptedBlob | undefined;

beforeEach(() => {
  process.env.ADMIN_ACCOUNT_SECRET = "admin-secret";
  process.env.SERVICE_AUTH_SECRET = "service-secret";
  process.env.STAGE_TICKET_SECRET = "stage-secret";
  accountsById = { [ACCOUNT.accountId]: ACCOUNT };
  accountsBySecretHash = { [ACCOUNT.secretHash]: ACCOUNT };
  runtimeKeyHashes = new Set([sha256Hex(DEPLOYMENT_API_KEY)]);
  agentsById = { [AGENT.agentId]: AGENT };
  roleSessionsByTokenHash = {
    [sha256Hex(ROLE_SESSION_TOKEN)]: ROLE_PRINCIPAL,
  };
  userTokenSecret = undefined;
  setStorageForTests({
    accounts: {
      getById: async (accountId: string) => accountsById[accountId] ?? null,
      getBySecretHash: async (secretHash: string) =>
        accountsBySecretHash[secretHash] ?? null,
    },
    agents: {
      getById: async (_accountId: string, agentId: string) =>
        agentsById[agentId] ?? null,
    },
    directLookups: {
      deploymentAndAgent: async (apiKeyHash: string, agentId: string) =>
        runtimeKeyHashes.has(apiKeyHash)
          ? {
              accountId: ACCOUNT.accountId,
              endpointId: "env-endpoint",
              projectSlug: "demo",
              stageSlug: "development",
              account: ACCOUNT,
              ...(userTokenSecret ? { userTokenSecret: userTokenSecret } : {}),
              agent: agentsById[agentId] ?? null,
              agentDeployment: null,
            }
          : null,
    },
    agentDeployments: {
      getByApiKeyHash: async (apiKeyHash: string) =>
        runtimeKeyHashes.has(apiKeyHash)
          ? {
              accountId: ACCOUNT.accountId,
              endpointId: "env-endpoint",
              projectSlug: "demo",
              stageSlug: "development",
              account: ACCOUNT,
              ...(userTokenSecret ? { userTokenSecret: userTokenSecret } : {}),
            }
          : null,
      touchLastUsed: async () => {},
    },
    roleSessions: {
      resolveByTokenHash: async (tokenHash: string) =>
        roleSessionsByTokenHash[tokenHash] ?? null,
    },
    accountApiKeys: {
      resolveByKeyHash: async (keyHash: string) =>
        keyHash === hashAccountSecret(SCOPED_KEY)
          ? {
              keyId: "key_1",
              account: ACCOUNT,
              principal: ROLE_PRINCIPAL,
              stampDue: true,
            }
          : null,
      touchLastUsed: async () => {},
    },
  } as unknown as Storage);
});

afterEach(() => {
  resetStorageForTests();
});

describe("claimLastUsedWrite", () => {
  it("allows one write per key per interval", () => {
    const writes = new Map<string, number>();

    expect(claimLastUsedWrite(writes, "a", 0, 1_000)).toBe(true);
    expect(claimLastUsedWrite(writes, "a", 999, 1_000)).toBe(false);
    expect(claimLastUsedWrite(writes, "b", 999, 1_000)).toBe(true);
    expect(claimLastUsedWrite(writes, "a", 1_000, 1_000)).toBe(true);
  });
});

describe("extractBearerToken", () => {
  it("extracts the token from a well-formed header", () => {
    expect(extractBearerToken("Bearer abc")).toBe("abc");
    expect(extractBearerToken("bearer abc")).toBe("abc");
  });

  it("rejects malformed headers", () => {
    expect(extractBearerToken(undefined)).toBeNull();
    expect(extractBearerToken("")).toBeNull();
    expect(extractBearerToken("Bearer")).toBeNull();
    expect(extractBearerToken("Bearer a b")).toBeNull();
    expect(extractBearerToken("Basic abc")).toBeNull();
  });
});

describe("holdsCredential", () => {
  it.each([
    ["an account key", "Bearer bask_known-secret", true],
    ["a runtime key", `Bearer ${DEPLOYMENT_API_KEY}`, true],
    ["the service token, with no account named", "Bearer service-secret", true],
    ["a made-up account key", "Bearer bask_made-up", false],
    ["a made-up token", "Bearer made-up", false],
    ["another scheme", "Basic bask_known-secret", false],
  ])("%s: %s is %p", async (_name, authorization, known) => {
    expect(await holdsCredential({ authorization: authorization })).toBe(known);
  });
});

describe("resolveBearerAuth", () => {
  it("resolves the admin secret", async () => {
    const auth = await resolveBearerAuth({
      authorization: "Bearer admin-secret",
    });
    expect(auth).toEqual({ kind: "admin" });
  });

  it("refuses a machine proof: only the machine socket resolves one", async () => {
    expect(
      await resolveBearerAuth({ authorization: "Bearer bmac_some-machine" }),
    ).toBeNull();
  });

  it("resolves an account by secret hash", async () => {
    const auth = await resolveBearerAuth({
      authorization: "Bearer bask_known-secret",
    });
    expect(auth).toMatchObject({
      kind: "account",
      account: { accountId: "acct_1" },
    });
  });

  it("resolves a runtime key", async () => {
    const auth = await resolveBearerAuth({
      authorization: `Bearer ${DEPLOYMENT_API_KEY}`,
    });
    expect(auth).toMatchObject({
      kind: "deployment",
      account: { accountId: "acct_1" },
      endpointId: "env-endpoint",
      projectSlug: "demo",
      stageSlug: "development",
    });
    expect(auth).not.toHaveProperty("stageTicket");
  });

  it("sends each known prefix to its one lookup", async () => {
    const storage = getStorage();
    const keyLookup = spyOn(storage.agentDeployments, "getByApiKeyHash");
    const secretLookup = spyOn(storage.accounts, "getBySecretHash");

    await resolveBearerAuth({ authorization: "Bearer bask_known-secret" });
    await resolveBearerAuth({ authorization: `Bearer ${DEPLOYMENT_API_KEY}` });
    expect(secretLookup).toHaveBeenCalledTimes(1);
    expect(keyLookup).toHaveBeenCalledTimes(1);
  });

  it("refuses an old or unknown prefix without a lookup, even when its hash is stored", async () => {
    const storage = getStorage();
    const keyLookup = spyOn(storage.agentDeployments, "getByApiKeyHash");
    const secretLookup = spyOn(storage.accounts, "getBySecretHash");
    const sessionLookup = spyOn(storage.roleSessions, "resolveByTokenHash");
    const oldTokens = [
      "sk_issued-before",
      "fp_agent_issued-before",
      "ask_issued-before",
      "fp_acct_issued-before",
      "fp_sts_issued-before",
      "unprefixed-secret",
    ];
    for (const token of oldTokens) {
      runtimeKeyHashes.add(sha256Hex(token));
      accountsBySecretHash[hashAccountSecret(token)] = ACCOUNT;
      roleSessionsByTokenHash[sha256Hex(token)] = ROLE_PRINCIPAL;
    }

    for (const token of oldTokens) {
      expect(
        await resolveBearerAuth({ authorization: `Bearer ${token}` }),
      ).toBeNull();
    }
    expect(keyLookup).not.toHaveBeenCalled();
    expect(secretLookup).not.toHaveBeenCalled();
    expect(sessionLookup).not.toHaveBeenCalled();
  });

  it("resolves a bsts_ role session to role auth", async () => {
    const auth = await resolveBearerAuth({
      authorization: `Bearer ${ROLE_SESSION_TOKEN}`,
    });
    expect(auth).toMatchObject({
      kind: "role",
      account: { accountId: "acct_1" },
      role: { roleId: "brole_1" },
    });
  });

  it("resolves a scoped bask_ key to role auth and stamps its use", async () => {
    const touch = spyOn(getStorage().accountApiKeys, "touchLastUsed");
    const auth = await resolveBearerAuth({
      authorization: `Bearer ${SCOPED_KEY}`,
    });
    expect(auth).toMatchObject({
      kind: "role",
      account: { accountId: "acct_1" },
      role: { roleId: "brole_1" },
    });
    expect(touch).toHaveBeenCalledWith("key_1", expect.any(Number));
  });

  it("rejects unknown or foreign bsts_ tokens without falling through", async () => {
    expect(
      await resolveBearerAuth({ authorization: "Bearer bsts_unknown" }),
    ).toBeNull();
  });

  it("rejects role sessions whose account is disabled", async () => {
    accountsById.acct_1 = { ...ACCOUNT, status: "disabled" };
    expect(
      await resolveBearerAuth({
        authorization: `Bearer ${ROLE_SESSION_TOKEN}`,
      }),
    ).toBeNull();
  });

  it("rejects unknown tokens", async () => {
    expect(
      await resolveBearerAuth({ authorization: "Bearer nope" }),
    ).toBeNull();
    expect(await resolveBearerAuth({})).toBeNull();
  });

  it("resolves the service token only with a valid X-Account-Id header", async () => {
    const auth = await resolveBearerAuth({
      authorization: "Bearer service-secret",
      "x-account-id": "acct_1",
    });
    expect(auth).toMatchObject({
      kind: "account",
      viaServiceToken: true,
      account: { accountId: "acct_1" },
    });

    expect(
      await resolveBearerAuth({ authorization: "Bearer service-secret" }),
    ).toBeNull();
    expect(
      await resolveBearerAuth({
        authorization: "Bearer service-secret",
        "x-account-id": "acct_missing",
      }),
    ).toBeNull();
  });

  it("refuses the service token on a request the gateway proxied", async () => {
    expect(
      await resolveBearerAuth({
        authorization: "Bearer service-secret",
        "x-account-id": "acct_1",
        [VIA_GATEWAY_HEADER]: "1",
      }),
    ).toBeNull();
    expect(isServiceToken({}, "service-secret")).toBe(true);
    expect(
      isServiceToken({ [VIA_GATEWAY_HEADER]: "1" }, "service-secret"),
    ).toBe(false);
  });

  it("rejects the service token for disabled accounts", async () => {
    accountsById.acct_1 = { ...ACCOUNT, status: "disabled" };
    const headers = {
      authorization: "Bearer service-secret",
      "x-account-id": "acct_1",
    };

    expect(await resolveBearerAuth(headers)).toBeNull();
    expect(
      await resolveBearerAuth(headers, { allowDisabledAccountSecret: true }),
    ).toBeNull();
  });

  it("rejects disabled accounts on the secret-hash path", async () => {
    accountsBySecretHash[ACCOUNT.secretHash] = {
      ...ACCOUNT,
      status: "disabled",
    };
    expect(
      await resolveBearerAuth({ authorization: "Bearer bask_known-secret" }),
    ).toBeNull();
  });

  it("allows a disabled account key only for an explicit deletion retry", async () => {
    accountsBySecretHash[ACCOUNT.secretHash] = {
      ...ACCOUNT,
      status: "disabled",
    };
    const headers = { authorization: "Bearer bask_known-secret" };

    expect(await resolveBearerAuth(headers)).toBeNull();
    expect(
      await resolveBearerAuth(headers, { allowDisabledAccountSecret: true }),
    ).toMatchObject({
      kind: "account",
      account: { accountId: "acct_1", status: "disabled" },
    });
  });
});

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

describe("stage session tickets", () => {
  const ticket = {
    accountId: ACCOUNT.accountId,
    endpointId: "stage-abcd1234",
    projectId: "proj_shop",
    projectSlug: "shop",
    stageId: "stage_dev",
    stageSlug: "development",
    expiresAt: Date.now() + 60_000,
  };

  it("resolves a valid ticket as the stage's deployment", async () => {
    const token = await sealStageSessionTicket(ticket, "stage-secret");

    expect(
      await resolveBearerAuth({ authorization: `Bearer ${token}` }),
    ).toMatchObject({
      kind: "deployment",
      account: { accountId: "acct_1" },
      endpointId: "stage-abcd1234",
      projectSlug: "shop",
      stageSlug: "development",
      stageTicket: {
        projectId: "proj_shop",
        stageId: "stage_dev",
        sandboxWrite: false,
        readOnly: false,
        expiresAt: ticket.expiresAt,
      },
    });
  });

  it("carries sandboxWrite, readOnly and admin only when the minter was given them", async () => {
    const token = await sealStageSessionTicket(
      { ...ticket, sandboxWrite: true, readOnly: true, admin: true },
      "stage-secret",
    );
    const plain = await sealStageSessionTicket(ticket, "stage-secret");

    expect(
      await resolveBearerAuth({ authorization: `Bearer ${token}` }),
    ).toMatchObject({
      stageTicket: { sandboxWrite: true, readOnly: true, admin: true },
    });
    expect(
      await resolveBearerAuth({ authorization: `Bearer ${plain}` }),
    ).toMatchObject({
      stageTicket: { sandboxWrite: false, readOnly: false, admin: false },
    });
  });

  it("rejects a ticket signed with another secret, expired, or for a disabled account", async () => {
    const foreign = await sealStageSessionTicket(ticket, "service-secret");
    expect(
      await resolveBearerAuth({ authorization: `Bearer ${foreign}` }),
    ).toBeNull();

    const expired = await sealStageSessionTicket(
      { ...ticket, expiresAt: Date.now() - 1 },
      "stage-secret",
    );
    expect(
      await resolveBearerAuth({ authorization: `Bearer ${expired}` }),
    ).toBeNull();

    accountsById[ACCOUNT.accountId] = { ...ACCOUNT, status: "disabled" };
    const valid = await sealStageSessionTicket(ticket, "stage-secret");
    expect(
      await resolveBearerAuth({ authorization: `Bearer ${valid}` }),
    ).toBeNull();
  });
});

describe("resolveBearerAuth with a run token", () => {
  const subject = { accountId: ACCOUNT.accountId, agentId: AGENT.agentId };

  it("resolves a run token to its agent", async () => {
    const auth = await resolveBearerAuth({
      authorization: `Bearer ${sealRunToken(subject)}`,
    });
    expect(auth).toEqual({
      kind: "agent",
      account: ACCOUNT,
      agentId: AGENT.agentId,
    });
  });

  it("refuses an expired token, a tampered one and a disabled account", async () => {
    expect(
      await resolveBearerAuth({
        authorization: `Bearer ${sealRunToken(subject, Date.now() - 120_000, 60_000)}`,
      }),
    ).toBeNull();
    const token = sealRunToken(subject);
    expect(
      await resolveBearerAuth({ authorization: `Bearer ${token}x` }),
    ).toBeNull();
    accountsById[ACCOUNT.accountId] = { ...ACCOUNT, status: "disabled" };
    expect(
      await resolveBearerAuth({ authorization: `Bearer ${token}` }),
    ).toBeNull();
  });
});

describe.each([
  ["resolveBearerAuth", resolveBearerAuth],
  [
    "resolveDirectAuthAndAgent",
    async (headers: Record<string, string>) =>
      (await resolveDirectAuthAndAgent(headers, AGENT.agentId))?.auth,
  ],
])("runtime key with a user token through %s", (_name, resolveAuth) => {
  const KEK = "core-test-kek";
  const SIGNING_SECRET = "bsig_stage-signing-secret";
  const runtimeKey = `Bearer ${DEPLOYMENT_API_KEY}`;

  beforeEach(async () => {
    process.env.ACCOUNT_CONFIG_ENCRYPTION_SECRET = KEK;
    const keys = [await createWrappedAccountKey(ACCOUNT.accountId, [KEK])];
    resetAccountKeysForTests(async () => keys);
    userTokenSecret = await new AccountCipher(
      ACCOUNT.accountId,
      [KEK],
      keys,
    ).encrypt("agentDeployments:userTokenSecretCiphertext", {
      value: SIGNING_SECRET,
    });
  });

  afterEach(() => {
    resetAccountKeysForTests();
  });

  it("puts the token's user on the deployment auth", async () => {
    const token = await sealUserToken(
      { userId: "alice", expiresAt: Date.now() + 60_000 },
      SIGNING_SECRET,
    );

    expect(
      await resolveAuth({
        authorization: runtimeKey,
        [USER_TOKEN_HEADER]: token,
      }),
    ).toMatchObject({ kind: "deployment", user: { userId: "alice" } });
    expect(await resolveAuth({ authorization: runtimeKey })).not.toHaveProperty(
      "user",
    );
  });

  it("refuses the whole key with a forged, expired or garbage token", async () => {
    const forged = await sealUserToken(
      { userId: "alice", expiresAt: Date.now() + 60_000 },
      "bsig_someone-else",
    );
    const expired = await sealUserToken(
      { userId: "alice", expiresAt: Date.now() - 500 },
      SIGNING_SECRET,
      Date.now() - 1_000,
    );

    for (const token of [forged, expired, "buat_garbage", ""]) {
      expect(
        await resolveAuth({
          authorization: runtimeKey,
          [USER_TOKEN_HEADER]: token,
        }),
        token.slice(0, 12),
      ).toBeNull();
    }
  });

  it("refuses any token while the stage has no signing secret", async () => {
    userTokenSecret = undefined;
    const token = await sealUserToken(
      { userId: "alice", expiresAt: Date.now() + 60_000 },
      SIGNING_SECRET,
    );

    expect(
      await resolveAuth({
        authorization: runtimeKey,
        [USER_TOKEN_HEADER]: token,
      }),
    ).toBeNull();
  });
});
