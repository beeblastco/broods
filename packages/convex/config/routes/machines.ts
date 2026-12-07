import { z } from "zod/mini";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import { type ActionCtx } from "../../_generated/server";
import {
  keyHint,
  MACHINE_TOKEN_PREFIX,
  randomToken,
  sha256Hex,
} from "../../model/accountSecrets";
import { auditDetailsJson, type AuditActor } from "../../model/auditEvents";
import { nonEmptyStrings, parseInput } from "../../model/inputSchema";
import { decryptSandboxConfig } from "./sandboxes";
import {
  accountCipherForAction,
  json,
  jsonError,
  methodNotAllowed,
  parseJsonRequest,
  writeAudit,
} from "./shared";

const MAX_ALLOWED_AGENTS = 200;
const ALLOW_INPUT = z.looseObject(
  { allowedAgents: nonEmptyStrings },
  { error: "Request body must be an object" },
);

type MachineToken = {
  sandboxConfigId: Id<"sandboxConfigs">;
  tokenHint: string;
  allowedAgents: string[];
  createdAt: number;
  updatedAt: number;
};

/** `/v1/machines`: the token and the agent allow list of each registered computer. */
export async function handleMachineRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  createdByAuthId: string | undefined,
  sandboxId?: string,
): Promise<Response> {
  if (!sandboxId) {
    if (req.method !== "GET") return methodNotAllowed(["GET"]);
    const tokens: MachineToken[] = await ctx.runQuery(
      internal.account.machineTokens.list,
      { accountId: accountId },
    );
    const machines = await Promise.all(
      tokens.map(async (token): Promise<Record<string, unknown> | null> => {
        const sandbox = await sandboxRecord(
          ctx,
          accountId,
          token.sandboxConfigId,
        );

        return sandbox ? machineResponse(sandbox, token) : null;
      }),
    );

    return json({ machines: machines.filter((machine) => machine !== null) });
  }

  const sandbox = await sandboxRecord(ctx, accountId, sandboxId);
  if (!sandbox) return jsonError(404, "Sandbox not found");
  const scope = { accountId: accountId, sandboxConfigId: sandbox._id };
  const resource = {
    kind: "sandbox" as const,
    id: sandbox._id,
    name: sandbox.name,
  };

  if (req.method === "PUT") {
    if (sandbox.projectId || sandbox.stageId) {
      return jsonError(
        409,
        "A machine token needs an account-level sandbox, one created with POST /v1/sandboxes",
      );
    }
    const config = await decryptSandboxConfig(
      await accountCipherForAction(ctx, accountId, "read"),
      sandbox,
    );
    if (config.provider !== "machine") {
      return jsonError(409, 'Sandbox provider must be "machine"');
    }
    const token = randomToken(MACHINE_TOKEN_PREFIX);
    const issued: { rotated: boolean } = await ctx.runMutation(
      internal.account.machineTokens.issue,
      {
        ...scope,
        tokenHash: await sha256Hex(token),
        tokenHint: keyHint(MACHINE_TOKEN_PREFIX, token),
        createdByAuthId: createdByAuthId,
      },
    );
    await writeAudit(ctx, {
      accountId: accountId,
      actor: actor,
      action: issued.rotated ? "machine-token-rotated" : "machine-token-issued",
      resource: resource,
      summary: issued.rotated
        ? "Machine token rotated"
        : "Machine token issued",
      detailsJson: auditDetailsJson({ sandboxId: sandbox._id }),
    });
    const current = await machineToken(ctx, scope);

    // The token is shown once: only its SHA-256 hash is stored.
    return json(
      { ...(current ? machineResponse(sandbox, current) : {}), token: token },
      issued.rotated ? 200 : 201,
    );
  }

  if (req.method === "PATCH") {
    const input = parseInput(ALLOW_INPUT, await parseJsonRequest(req), "");
    if (input.allowedAgents.length > MAX_ALLOWED_AGENTS) {
      return jsonError(
        400,
        `allowedAgents holds at most ${MAX_ALLOWED_AGENTS} agents`,
      );
    }
    const updated: boolean = await ctx.runMutation(
      internal.account.machineTokens.setAllowedAgents,
      { ...scope, allowedAgents: input.allowedAgents },
    );
    if (!updated) return jsonError(404, "Machine is not registered");
    await writeAudit(ctx, {
      accountId: accountId,
      actor: actor,
      action: "machine-agents-updated",
      resource: resource,
      summary: "Machine allow list updated",
      detailsJson: auditDetailsJson({
        sandboxId: sandbox._id,
        allowedAgents: input.allowedAgents,
      }),
    });
    const current = await machineToken(ctx, scope);

    return current
      ? json(machineResponse(sandbox, current))
      : jsonError(404, "Machine is not registered");
  }

  if (req.method === "DELETE") {
    const revoked: boolean = await ctx.runMutation(
      internal.account.machineTokens.revoke,
      scope,
    );
    if (!revoked) return jsonError(404, "Machine is not registered");
    await writeAudit(ctx, {
      accountId: accountId,
      actor: actor,
      action: "machine-token-revoked",
      resource: resource,
      summary: "Machine token revoked",
      detailsJson: auditDetailsJson({ sandboxId: sandbox._id }),
    });

    return json({ revoked: true });
  }

  return methodNotAllowed(["PUT", "PATCH", "DELETE"]);
}

function machineResponse(
  sandbox: Doc<"sandboxConfigs">,
  token: MachineToken,
): Record<string, unknown> {
  return {
    sandboxId: sandbox._id,
    name: sandbox.name,
    tokenHint: token.tokenHint,
    allowedAgents: token.allowedAgents,
    createdAt: new Date(token.createdAt).toISOString(),
    updatedAt: new Date(token.updatedAt).toISOString(),
  };
}

async function machineToken(
  ctx: ActionCtx,
  scope: { accountId: Id<"accounts">; sandboxConfigId: Id<"sandboxConfigs"> },
): Promise<MachineToken | undefined> {
  const tokens: MachineToken[] = await ctx.runQuery(
    internal.account.machineTokens.list,
    { accountId: scope.accountId },
  );

  return tokens.find(
    (token) => token.sandboxConfigId === scope.sandboxConfigId,
  );
}

function sandboxRecord(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  sandboxId: string,
): Promise<Doc<"sandboxConfigs"> | null> {
  return ctx.runQuery(internal.runtimeLookups.sandboxConfigById, {
    accountId: accountId,
    sandboxId: sandboxId,
  });
}
