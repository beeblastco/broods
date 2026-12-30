import { type ActionCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import { auditDetailsJson, type AuditActor } from "../../model/auditEvents";
import type { AccountCipher, EncryptedBlob } from "../../model/envelope";
import { toPublicSandboxConfigResponse } from "../../model/responses";
import {
  DEFAULT_SANDBOX_PROVIDER,
  normalizeCreateSandboxConfigInput,
  normalizeUpdateSandboxConfigInput,
  sandboxScope,
  type SandboxConfig,
} from "../../model/sandboxRules";
import {
  accountCipherForAction,
  json,
  jsonError,
  methodNotAllowed,
  collectionPage,
  resolveStageScope,
  terminateReservedInstances,
  writeAudit,
} from "./shared";

export async function handleSandboxConfigRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  sandboxId?: string,
): Promise<Response> {
  if (!sandboxId) {
    if (req.method === "GET") return await listSandboxes(ctx, req, accountId);
    if (req.method === "POST") {
      const input = normalizeCreateSandboxConfigInput(await req.json());
      // API-created sandboxes are account-scoped and boot only account-scoped snapshots.
      await ctx.runQuery(internal.sandbox.snapshots.assertInScope, {
        accountId: accountId,
        scope: "account",
        snapshot: input.config.snapshot,
      });
      const cipher = await accountCipherForAction(ctx, accountId, "write");
      const encrypted = await encryptSandboxConfig(cipher, input.config);
      const createdId: Id<"sandboxConfigs"> = await ctx.runMutation(
        internal.sandbox.configs.create,
        {
          accountId: accountId,
          name: input.name,
          description: input.description,
          encryptedConfig: encrypted.ciphertext,
          encryptionIv: encrypted.iv,
          encryptionTag: encrypted.tag,
        },
      );
      const created: Doc<"sandboxConfigs"> | null = await ctx.runQuery(
        internal.runtimeLookups.sandboxConfigById,
        {
          accountId: accountId,
          sandboxId: createdId,
        },
      );
      if (!created) throw new Error("Failed to fetch created sandbox config");
      await writeAudit(ctx, {
        accountId: accountId,
        projectId: created.projectId,
        stageId: created.stageId,
        actor: actor,
        action: "created",
        resource: { kind: "sandbox", id: created._id, name: created.name },
        summary: "Sandbox config created",
        detailsJson: auditDetailsJson({ sandboxId: created._id }),
      });

      return json(
        toPublicSandboxConfigResponse(
          created,
          await decryptSandboxConfig(cipher, created),
        ),
        201,
      );
    }

    return methodNotAllowed(["GET", "POST"]);
  }

  if (req.method === "GET") {
    const record: Doc<"sandboxConfigs"> | null = await ctx.runQuery(
      internal.runtimeLookups.sandboxConfigById,
      {
        accountId: accountId,
        sandboxId: sandboxId,
      },
    );

    return record
      ? json(
          toPublicSandboxConfigResponse(
            record,
            await decryptSandboxConfig(
              await accountCipherForAction(ctx, accountId, "read"),
              record,
            ),
          ),
        )
      : jsonError(404, "Sandbox not found");
  }
  if (req.method === "PATCH") {
    const existing: Doc<"sandboxConfigs"> | null = await ctx.runQuery(
      internal.runtimeLookups.sandboxConfigById,
      {
        accountId: accountId,
        sandboxId: sandboxId,
      },
    );
    if (!existing) return jsonError(404, "Sandbox not found");
    const cipher = await accountCipherForAction(ctx, accountId, "write");
    const existingConfig = await decryptSandboxConfig(cipher, existing);
    const patch = normalizeUpdateSandboxConfigInput(
      existingConfig,
      await req.json(),
    );
    // Any sandboxes:write caller reaches here; only the account key may end a registration.
    if (
      existingConfig.provider === "machine" &&
      patch.config.provider !== "machine" &&
      (await ctx.runQuery(internal.account.machineKeys.registered, {
        sandboxId: existing._id,
      }))
    ) {
      return jsonError(
        409,
        "This sandbox is a registered computer. Revoke it with DELETE /v1/machines/{sandboxId} first.",
      );
    }
    // A snapshot copies another sandbox's disk: one from another scope is refused for anyone.
    if (patch.config.snapshot !== existingConfig.snapshot) {
      await ctx.runQuery(internal.sandbox.snapshots.assertInScope, {
        accountId: accountId,
        scope: sandboxScope(existing),
        snapshot: patch.config.snapshot,
      });
    }
    const encrypted = await encryptSandboxConfig(cipher, patch.config);
    await ctx.runMutation(internal.sandbox.configs.update, {
      accountId: accountId,
      sandboxId: sandboxId,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined
        ? { description: patch.description ?? "" }
        : {}),
      encryptedConfig: encrypted.ciphertext,
      encryptionIv: encrypted.iv,
      encryptionTag: encrypted.tag,
    });
    const updated: Doc<"sandboxConfigs"> | null = await ctx.runQuery(
      internal.runtimeLookups.sandboxConfigById,
      {
        accountId: accountId,
        sandboxId: sandboxId,
      },
    );
    if (updated) {
      await writeAudit(ctx, {
        accountId: accountId,
        projectId: updated.projectId,
        stageId: updated.stageId,
        actor: actor,
        action: "updated",
        resource: { kind: "sandbox", id: updated._id, name: updated.name },
        summary: "Sandbox config updated",
        detailsJson: auditDetailsJson({ sandboxId: updated._id }),
      });
    }

    return updated
      ? json(
          toPublicSandboxConfigResponse(
            updated,
            await decryptSandboxConfig(cipher, updated),
          ),
        )
      : jsonError(404, "Sandbox not found");
  }
  if (req.method === "DELETE") {
    const existing: Doc<"sandboxConfigs"> | null = await ctx.runQuery(
      internal.runtimeLookups.sandboxConfigById,
      {
        accountId: accountId,
        sandboxId: sandboxId,
      },
    );
    if (!existing) return jsonError(404, "Sandbox not found");
    await terminateReservedInstances(
      ctx,
      accountId,
      (instance) => instance.sandboxConfigId === existing._id,
    ).catch(() => undefined);
    await ctx.runMutation(internal.sandbox.configs.remove, {
      accountId: accountId,
      sandboxId: sandboxId,
    });
    await writeAudit(ctx, {
      accountId: accountId,
      projectId: existing.projectId,
      stageId: existing.stageId,
      actor: actor,
      action: "deleted",
      resource: { kind: "sandbox", id: existing._id, name: existing.name },
      summary: "Sandbox config deleted",
      detailsJson: auditDetailsJson({
        sandboxId: existing._id,
        managedBy: existing.managedBy,
      }),
    });

    return json({ deleted: true });
  }

  return methodNotAllowed(["GET", "PATCH", "DELETE"]);
}

export async function decryptSandboxConfig(
  cipher: AccountCipher,
  doc: Doc<"sandboxConfigs">,
): Promise<SandboxConfig> {
  if (!doc.encryptedConfig || !doc.encryptionIv || !doc.encryptionTag) {
    return { provider: DEFAULT_SANDBOX_PROVIDER, permissionMode: "ask" };
  }
  const decrypted = await cipher.decrypt("sandboxConfigs:encryptedConfig", {
    ciphertext: doc.encryptedConfig,
    iv: doc.encryptionIv,
    tag: doc.encryptionTag,
  });

  return decrypted
    ? (decrypted as unknown as SandboxConfig)
    : { provider: DEFAULT_SANDBOX_PROVIDER, permissionMode: "ask" };
}

async function encryptSandboxConfig(
  cipher: AccountCipher,
  config: SandboxConfig,
): Promise<EncryptedBlob> {
  return await cipher.encrypt(
    "sandboxConfigs:encryptedConfig",
    config as unknown as Record<string, unknown>,
  );
}

async function listSandboxInstances(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
): Promise<Response> {
  const scope = await resolveStageScope(
    ctx,
    req,
    accountId,
    "Sandbox instances",
  );
  if (scope instanceof Response) return scope;
  const rows = await ctx.runQuery(internal.sandbox.instances.listForStage, {
    accountId: accountId,
    ...scope,
  });

  return json({
    instances: rows.map((row) => ({
      instanceId: row._id,
      name: row.name,
      provider: row.provider,
      status: row.status,
      createdAt: row.createdAt,
      lastUsedAt: row.lastUsedAt,
      ephemeral: row.ephemeral === true,
      ...(row.sandboxConfigId && !row.ephemeral
        ? {
            sandboxId: row.sandboxConfigId,
            reservationKey: row.reservationKey,
          }
        : {}),
    })),
  });
}

async function listSandboxes(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
): Promise<Response> {
  if (new URL(req.url).searchParams.get("view") === "instances")
    return await listSandboxInstances(ctx, req, accountId);
  const cipher = await accountCipherForAction(ctx, accountId, "read");

  return collectionPage("sandboxes", req, {
    all: () =>
      ctx.runQuery(internal.sandbox.configs.list, {
        accountId: accountId,
      }),
    item: async (record) =>
      toPublicSandboxConfigResponse(
        record,
        await decryptSandboxConfig(cipher, record),
      ),
    page: (options) =>
      ctx.runQuery(internal.sandbox.configs.listPage, {
        accountId: accountId,
        paginationOpts: options,
      }),
  });
}
