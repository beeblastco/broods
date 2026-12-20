import { type ActionCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { AccountLogin } from "../../cli/auth";
import {
  ACCOUNT_KEY_PREFIX,
  CLI_TOKEN_PREFIX,
  RUNTIME_KEY_PREFIX,
  sha256Hex,
} from "../../model/accountSecrets";
import { ADMIN_ONLY_REFUSAL } from "../../model/access";
import { ClientError } from "../../model/clientError";
import { auditDetailsJson, type AuditActor } from "../../model/auditEvents";
import { toPublicRoleResponse } from "../../model/responses";
import {
  createRoleSessionToken,
  normalizeAssumeRoleInput,
  normalizeCreateRoleInput,
  normalizeUpdateRoleInput,
} from "../../model/roleRules";
import {
  bearerToken,
  json,
  jsonError,
  methodNotAllowed,
  collectionPage,
  parseJsonRequest,
  unauthorizedResponse,
  writeAudit,
} from "./shared";

type AccountCaller = {
  accountId: Id<"accounts">;
  actor: AuditActor;
  deploymentScope?: { projectId: Id<"projects">; stageId: Id<"stages"> };
};

type CreatedRole = Omit<Doc<"accountRoles">, "_id" | "_creationTime">;

export async function handleAssumeRoleRoute(
  ctx: ActionCtx,
  req: Request,
): Promise<Response> {
  if (req.method !== "POST") return methodNotAllowed(["POST"]);
  const caller = await resolveAccountCaller(ctx, req);
  if (!caller) return await unauthorizedResponse(ctx, req);
  const input = normalizeAssumeRoleInput(await parseJsonRequest(req));

  const role: Doc<"accountRoles"> | null = await ctx.runQuery(
    internal.account.roles.getByRoleId,
    { accountId: caller.accountId, roleId: input.roleId },
  );
  if (!role) return jsonError(404, "Role not found");
  if (role.status !== "active") return jsonError(403, "Role is disabled");
  // A leaked runtime key must not widen past the stage it already controls.
  if (caller.deploymentScope) {
    if (
      role.projectId !== caller.deploymentScope.projectId ||
      role.stageId !== caller.deploymentScope.stageId
    ) {
      return jsonError(403, "Role is not scoped to this deployment's stage");
    }
  }

  const token = createRoleSessionToken();
  const expiresAt = Date.now() + input.ttlSeconds * 1000;
  const tokenHash = await sha256Hex(token);
  await Promise.all([
    ctx.runMutation(internal.account.roles.createSession, {
      accountId: caller.accountId,
      roleId: role.roleId,
      tokenHash: tokenHash,
      expiresAt: expiresAt,
    }),
    writeAudit(ctx, {
      accountId: caller.accountId,
      projectId: role.projectId,
      stageId: role.stageId,
      actor: caller.actor,
      action: "role-assumed",
      resource: { kind: "role", id: role.roleId, name: role.name },
      summary: "Role session created",
      detailsJson: auditDetailsJson({ ttlSeconds: input.ttlSeconds }),
    }),
  ]);

  return json({ token: token, expiresAt: new Date(expiresAt).toISOString() });
}

export async function handleRoleRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  roleId?: string,
): Promise<Response> {
  if (!roleId) {
    if (req.method === "GET") {
      return collectionPage("roles", req, {
        all: () =>
          ctx.runQuery(internal.account.roles.list, { accountId: accountId }),
        item: (record) => toPublicRoleResponse(record),
        page: (options) =>
          ctx.runQuery(internal.account.roles.listPage, {
            accountId: accountId,
            paginationOpts: options,
          }),
      });
    }
    if (req.method === "POST") {
      const input = normalizeCreateRoleInput(await parseJsonRequest(req));
      const created: CreatedRole = await ctx.runMutation(
        internal.account.roles.createInternal,
        {
          accountId: accountId,
          name: input.name,
          policy: input.policy,
          projectId: input.projectId,
          stageId: input.stageId,
        },
      );
      await writeAudit(ctx, {
        accountId: accountId,
        projectId: created.projectId,
        stageId: created.stageId,
        actor: actor,
        action: "created",
        resource: { kind: "role", id: created.roleId, name: created.name },
        summary: "Role created",
        detailsJson: auditDetailsJson({ roleId: created.roleId }),
      });

      return json(toPublicRoleResponse(created), 201);
    }

    return methodNotAllowed(["GET", "POST"]);
  }

  if (req.method === "GET") {
    const record: Doc<"accountRoles"> | null = await ctx.runQuery(
      internal.account.roles.getByRoleId,
      { accountId: accountId, roleId: roleId },
    );

    return record
      ? json(toPublicRoleResponse(record))
      : jsonError(404, "Role not found");
  }
  if (req.method === "PATCH") {
    const patch = normalizeUpdateRoleInput(await parseJsonRequest(req));
    const updated: Doc<"accountRoles"> | null = await ctx.runMutation(
      internal.account.roles.updateInternal,
      {
        accountId: accountId,
        roleId: roleId,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.policy !== undefined ? { policy: patch.policy } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
      },
    );
    if (!updated) return jsonError(404, "Role not found");
    await writeAudit(ctx, {
      accountId: accountId,
      projectId: updated.projectId,
      stageId: updated.stageId,
      actor: actor,
      action: "updated",
      resource: { kind: "role", id: updated.roleId, name: updated.name },
      summary: "Role updated",
      detailsJson: auditDetailsJson({
        roleId: updated.roleId,
        changedFields: Object.keys(patch).sort(),
      }),
    });

    return json(toPublicRoleResponse(updated));
  }
  if (req.method === "DELETE") {
    const removed: Doc<"accountRoles"> | null = await ctx.runMutation(
      internal.account.roles.removeInternal,
      { accountId: accountId, roleId: roleId },
    );
    if (!removed) return jsonError(404, "Role not found");
    await writeAudit(ctx, {
      accountId: accountId,
      projectId: removed.projectId,
      stageId: removed.stageId,
      actor: actor,
      action: "deleted",
      resource: { kind: "role", id: removed.roleId, name: removed.name },
      summary: "Role deleted",
      detailsJson: auditDetailsJson({ roleId: removed.roleId }),
    });

    return json({ deleted: true });
  }

  return methodNotAllowed(["GET", "PATCH", "DELETE"]);
}

// A bsts_ role session resolves to null here: it never mints sessions or reads connections.
export async function resolveAccountCaller(
  ctx: ActionCtx,
  req: Request,
): Promise<AccountCaller | null> {
  const token = bearerToken(req);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);

  if (token.startsWith(CLI_TOKEN_PREFIX)) {
    const login: AccountLogin | null = await ctx.runMutation(
      internal.cli.auth.resolveAccountLogin,
      { tokenHash: tokenHash },
    );
    if (!login) return null;
    // Connections and assume-role have no policy action: owners and admins only.
    if (login.memberPolicies) {
      throw new ClientError(ADMIN_ONLY_REFUSAL, "forbidden");
    }

    return {
      accountId: login.account._id,
      actor: { kind: "cli", id: login.authId },
    };
  }

  if (token.startsWith(RUNTIME_KEY_PREFIX)) {
    const deployment: {
      accountId: Id<"accounts">;
      projectId: Id<"projects">;
      stageId: Id<"stages">;
    } | null = await ctx.runQuery(
      internal.runtimeLookups.deploymentByApiKeyHash,
      {
        apiKeyHash: tokenHash,
      },
    );
    if (!deployment) return null;

    return {
      accountId: deployment.accountId,
      actor: { kind: "deployKey" },
      deploymentScope: {
        projectId: deployment.projectId,
        stageId: deployment.stageId,
      },
    };
  }

  if (!token.startsWith(ACCOUNT_KEY_PREFIX)) return null;

  const account: Doc<"accounts"> | null = await ctx.runQuery(
    internal.runtimeLookups.accountBySecretHash,
    { secretHash: tokenHash },
  );
  if (!account || account.status !== "active") return null;

  return {
    accountId: account._id,
    actor: { kind: "apiAccountSecret", id: account._id },
  };
}
