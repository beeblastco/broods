import { z } from "zod/mini";

import { type ActionCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import type { Doc } from "../../_generated/dataModel";
import {
  ACCOUNT_KEY_PREFIX,
  createAccountSecret,
  keyHint,
  sha256Hex,
} from "../../model/accountSecrets";
import { ADMIN_ONLY_REFUSAL, memberDenial } from "../../model/access";
import { roleDenial, rolePrincipal } from "../../model/apiAuthorization";
import { auditDetailsJson, type AuditActor } from "../../model/auditEvents";
import {
  nonEmptyString,
  parseInput,
  positiveInteger,
} from "../../model/inputSchema";
import {
  auditActorForAuth,
  getAccountById,
  json,
  jsonError,
  methodNotAllowed,
  parseJsonRequest,
  requireAdminAuth,
  requireSelfAccount,
  writeAudit,
  type ConfigAuth,
} from "./shared";
import { ClientError } from "../../model/clientError";
import type { StorageTrust } from "../../model/storageTrust";

type AccountHttpRoute =
  | { kind: "self" }
  | { kind: "selfRotate" }
  | { kind: "selfStorageTrust" }
  | { kind: "selfKeys" }
  | { kind: "adminList" }
  | { kind: "adminRecord"; accountId: string }
  | { kind: "adminRotate"; accountId: string }
  | { kind: "adminUnknown" };

const MAX_AUDIT_RETENTION_DAYS = 3650;
const MAX_KEY_LIFETIME_SECONDS = 365 * 24 * 60 * 60;

const RETENTION_DAYS_ERROR = `must be an integer between 1 and ${MAX_AUDIT_RETENTION_DAYS}, or null`;
const ACCOUNT_UPDATE_INPUT = z.looseObject(
  {
    username: z.optional(nonEmptyString),
    description: z.optional(z.nullable(z.string())),
    auditRetentionDays: z.optional(
      z.nullable(
        z
          .number({ error: RETENTION_DAYS_ERROR })
          .check(
            z.refine(
              (days): boolean =>
                Number.isInteger(days) &&
                days >= 1 &&
                days <= MAX_AUDIT_RETENTION_DAYS,
              { error: RETENTION_DAYS_ERROR },
            ),
          ),
      ),
    ),
  },
  { error: "Request body must be an object" },
);

const STAGE_KEY_INPUT = z.object(
  {
    project: nonEmptyString,
    stage: nonEmptyString,
    expiresInSeconds: positiveInteger(MAX_KEY_LIFETIME_SECONDS),
    name: z.optional(nonEmptyString),
  },
  { error: "Request body must be an object" },
);

type AccountUpdateInput = {
  username?: string;
  description?: string | null;
  auditRetentionDays?: number | null;
};

export async function handleAccountRoute(
  ctx: ActionCtx,
  req: Request,
  route: AccountHttpRoute,
): Promise<Response> {
  if (
    route.kind === "self" ||
    route.kind === "selfRotate" ||
    route.kind === "selfStorageTrust" ||
    route.kind === "selfKeys"
  )
    return await handleSelfAccountRoute(ctx, req, route);

  const admin = await requireAdminAuth(ctx, req);
  if (admin instanceof Response) return admin;

  if (route.kind === "adminUnknown") return jsonError(404, "Not found");

  if (route.kind === "adminList") {
    if (req.method !== "GET") return methodNotAllowed(["GET"]);
    const accounts: Doc<"accounts">[] = await ctx.runQuery(
      internal.account.accounts.list,
      {},
    );

    return json({
      accounts: accounts.map((account) => toPublicAccount(account)),
    });
  }

  if (route.kind === "adminRecord") {
    if (req.method === "GET") {
      const account: Doc<"accounts"> | null = await getAccountById(
        ctx,
        route.accountId,
      );

      return account
        ? json({ account: toPublicAccount(account) })
        : jsonError(404, "Account not found");
    }
    if (req.method === "PATCH")
      return await updateAccountResponse(
        ctx,
        route.accountId,
        { kind: "admin" },
        await parseJsonRequest(req),
      );

    return methodNotAllowed(["GET", "PATCH"]);
  }

  if (req.method === "POST")
    return await rotateAccountSecretResponse(ctx, route.accountId, {
      kind: "admin",
    });

  return methodNotAllowed(["POST"]);
}

async function handleSelfAccountRoute(
  ctx: ActionCtx,
  req: Request,
  route: Extract<
    AccountHttpRoute,
    { kind: "self" | "selfRotate" | "selfStorageTrust" | "selfKeys" }
  >,
): Promise<Response> {
  const accountAuth = await requireSelfAccount(ctx, req);
  if (accountAuth instanceof Response) return accountAuth;
  const account = accountAuth.account;
  const actor = auditActorForAuth(accountAuth);

  // Rotating the master secret would be privilege escalation: no role policy can grant it.
  if (
    route.kind === "selfRotate" &&
    (accountAuth.kind === "role" || accountAuth.cliLogin !== undefined)
  ) {
    return jsonError(
      403,
      "Scoped keys, role sessions and CLI logins may not rotate the account key",
    );
  }
  if (route.kind === "selfKeys") {
    // Like role management: a key that could mint keys could mint wider ones.
    if (accountAuth.kind === "role") {
      return jsonError(
        403,
        "Minting a key requires the account key or a CLI login",
      );
    }
    if (accountAuth.kind === "member") {
      return jsonError(403, ADMIN_ONLY_REFUSAL);
    }
    if (req.method !== "POST") return methodNotAllowed(["POST"]);

    return await createStageKeyResponse(ctx, req, accountAuth, actor);
  }
  if (accountAuth.kind === "role" || accountAuth.kind === "member") {
    const resource = { type: "account" as const, id: account._id };
    const denial =
      accountAuth.kind === "role"
        ? roleDenial(rolePrincipal(accountAuth.role), req.method, resource)
        : memberDenial(accountAuth.policies, req.method, resource);
    if (denial) return jsonError(403, denial);
  }

  if (route.kind === "self") {
    if (req.method === "GET")
      return json({ account: toPublicAccount(account) });
    if (req.method === "PATCH")
      return await patchSelfResponse(ctx, req, accountAuth, actor);

    return methodNotAllowed(["GET", "PATCH"]);
  }

  if (route.kind === "selfStorageTrust") {
    if (req.method !== "GET") return methodNotAllowed(["GET"]);
    const trust: StorageTrust = await ctx.runMutation(
      internal.account.storageTrust.get,
      { accountId: account._id },
    );

    return json({ storageTrust: trust });
  }

  if (req.method === "POST")
    return await rotateAccountSecretResponse(ctx, account._id, actor);

  return methodNotAllowed(["POST"]);
}

export function parseAccountRoute(pathname: string): AccountHttpRoute | null {
  if (pathname === "/v1/account") return { kind: "self" };
  if (pathname === "/v1/account/rotate-secret") return { kind: "selfRotate" };
  if (pathname === "/v1/account/storage-trust")
    return { kind: "selfStorageTrust" };
  if (pathname === "/v1/account/keys") return { kind: "selfKeys" };
  if (pathname === "/v1/accounts") return { kind: "adminList" };
  if (!pathname.startsWith("/v1/accounts/")) return null;

  const record = pathname.match(/^\/v1\/accounts\/([^/]+)$/);
  if (record?.[1])
    return { kind: "adminRecord", accountId: decodeURIComponent(record[1]) };

  const rotate = pathname.match(/^\/v1\/accounts\/([^/]+)\/rotate-secret$/);
  if (rotate?.[1])
    return { kind: "adminRotate", accountId: decodeURIComponent(rotate[1]) };

  return { kind: "adminUnknown" };
}

async function createStageKeyResponse(
  ctx: ActionCtx,
  req: Request,
  auth: Extract<ConfigAuth, { kind: "account" }>,
  actor: AuditActor,
): Promise<Response> {
  const input = parseInput(STAGE_KEY_INPUT, await parseJsonRequest(req), "");
  const expiresAt = Date.now() + input.expiresInSeconds * 1000;
  const key = await ctx.runMutation(internal.accountApiKeys.createStageKey, {
    accountId: auth.account._id,
    project: input.project,
    stage: input.stage,
    name: input.name?.trim(),
    expiresAt: expiresAt,
    createdByAuthId: auth.cliLogin?.authId,
    actor: actor,
  });
  if (!key) return jsonError(404, `No stage ${input.project}/${input.stage}`);

  return json({ ...key, expiresAt: new Date(expiresAt).toISOString() }, 201);
}

function normalizeAccountUpdateInput(value: unknown): AccountUpdateInput {
  const input = parseInput(ACCOUNT_UPDATE_INPUT, value, "");
  if ("config" in input)
    throw new ClientError(
      "Agent config must be updated through /v1/agents/{agentId}",
    );
  const normalized: AccountUpdateInput = {
    ...(input.username !== undefined
      ? { username: input.username.trim() }
      : {}),
    ...(input.description !== undefined
      ? {
          description:
            input.description === null
              ? null
              : input.description.trim() || undefined,
        }
      : {}),
    ...(input.auditRetentionDays !== undefined
      ? { auditRetentionDays: input.auditRetentionDays }
      : {}),
  };
  if (Object.keys(normalized).length === 0) {
    throw new ClientError(
      "Request body must include username, description or auditRetentionDays",
    );
  }

  return normalized;
}

// Retention decides when ledger rows are deleted, so setting it also needs audit:write.
async function patchSelfResponse(
  ctx: ActionCtx,
  req: Request,
  auth: Extract<ConfigAuth, { kind: "account" | "member" | "role" }>,
  actor: AuditActor,
): Promise<Response> {
  const input = await parseJsonRequest(req);
  if (
    auth.kind !== "account" &&
    normalizeAccountUpdateInput(input).auditRetentionDays !== undefined
  ) {
    const denial =
      auth.kind === "role"
        ? roleDenial(rolePrincipal(auth.role), req.method, { type: "audit" })
        : memberDenial(auth.policies, req.method, { type: "audit" });
    if (denial) return jsonError(403, denial);
  }

  return await updateAccountResponse(ctx, auth.account._id, actor, input);
}

async function rotateAccountSecretResponse(
  ctx: ActionCtx,
  accountId: string,
  actor: AuditActor,
): Promise<Response> {
  const existing = await getAccountById(ctx, accountId);
  if (!existing) return jsonError(404, "Account not found");
  const secret = createAccountSecret();
  await ctx.runMutation(internal.account.accounts.update, {
    accountId: existing._id,
    secretHash: await sha256Hex(secret),
    secretHint: keyHint(ACCOUNT_KEY_PREFIX, secret),
  });
  const updated: Doc<"accounts"> | null = await ctx.runQuery(
    internal.account.accounts.getById,
    { accountId: existing._id },
  );
  if (updated) {
    await writeAudit(ctx, {
      accountId: existing._id,
      actor: actor,
      action: "secret-rotated",
      resource: { kind: "account", id: existing._id, name: updated.username },
      summary: "Account key rotated",
    });
  }

  return updated
    ? json({ account: toPublicAccount(updated), secret: secret })
    : jsonError(404, "Account not found");
}

function toPublicAccount(account: Doc<"accounts">): Record<string, unknown> {
  return {
    accountId: account._id,
    username: account.username,
    ...(account.description ? { description: account.description } : {}),
    status: account.status,
    ...(account.auditRetentionDays !== undefined
      ? { auditRetentionDays: account.auditRetentionDays }
      : {}),
    createdAt: new Date(account.createdAt).toISOString(),
    updatedAt: new Date(account.updatedAt).toISOString(),
  };
}

async function updateAccountResponse(
  ctx: ActionCtx,
  accountId: string,
  actor: AuditActor,
  input: unknown,
): Promise<Response> {
  const existing = await getAccountById(ctx, accountId);
  if (!existing) return jsonError(404, "Account not found");
  const patch = normalizeAccountUpdateInput(input);
  await ctx.runMutation(internal.account.accounts.update, {
    accountId: existing._id,
    ...(patch.username !== undefined ? { username: patch.username } : {}),
    ...(patch.description !== undefined
      ? { description: patch.description }
      : {}),
    ...(patch.auditRetentionDays !== undefined
      ? { auditRetentionDays: patch.auditRetentionDays }
      : {}),
  });
  const updated: Doc<"accounts"> | null = await ctx.runQuery(
    internal.account.accounts.getById,
    { accountId: existing._id },
  );
  if (updated) {
    await writeAudit(ctx, {
      accountId: existing._id,
      actor: actor,
      action: "updated",
      resource: { kind: "account", id: existing._id, name: updated.username },
      summary: "Account metadata updated",
      detailsJson: auditDetailsJson({
        changedFields: Object.keys(patch).sort(),
      }),
    });
  }

  return updated
    ? json({ account: toPublicAccount(updated) })
    : jsonError(404, "Account not found");
}
