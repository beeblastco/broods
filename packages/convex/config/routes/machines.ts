import { z } from "zod/mini";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import { type ActionCtx } from "../../_generated/server";
import { sha256Hex } from "../../model/accountSecrets";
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
// A P-256 public key with its point uncompressed.
const P256_SPKI_BYTES = 91;
const REGISTER_INPUT = z.looseObject(
  { publicKey: z.string(), rotate: z.optional(z.boolean()) },
  { error: "Request body must be an object" },
);
const ALLOW_INPUT = z.looseObject(
  { allowedAgents: nonEmptyStrings },
  { error: "Request body must be an object" },
);

type MachineKey = {
  sandboxConfigId: Id<"sandboxConfigs">;
  name: string;
  keyId: string;
  allowedAgents: string[];
  createdAt: number;
  updatedAt: number;
};

/** `/v1/machines`: the public key and the agent allow list of each registered computer. */
export async function handleMachineRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  sandboxId?: string,
): Promise<Response> {
  if (!sandboxId) {
    if (req.method !== "GET") return methodNotAllowed(["GET"]);
    const tokens: MachineKey[] = await ctx.runQuery(
      internal.account.machineKeys.list,
      { accountId: accountId },
    );

    return json({ machines: tokens.map(machineResponse) });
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
    // A registered record an agent pulled into its stage still rotates.
    const staged = Boolean(sandbox.projectId || sandbox.stageId);
    const registered: boolean =
      staged &&
      (await ctx.runQuery(internal.account.machineKeys.registered, {
        sandboxId: sandbox._id,
      }));
    if (staged && !registered) {
      return jsonError(
        409,
        "A registered computer needs an account-level sandbox, one created with POST /v1/sandboxes",
      );
    }
    const config = await decryptSandboxConfig(
      await accountCipherForAction(ctx, accountId, "read"),
      sandbox,
    );
    if (config.provider !== "machine") {
      return jsonError(409, 'Sandbox provider must be "machine"');
    }
    const input = parseInput(REGISTER_INPUT, await parseJsonRequest(req), "");
    if (!(await isP256PublicKey(input.publicKey))) {
      return jsonError(
        400,
        "publicKey must be a P-256 public key, SPKI in base64",
      );
    }
    const issued: {
      outcome: "created" | "rotated" | "exists" | "taken" | "named";
      machine: MachineKey | null;
    } = await ctx.runMutation(internal.account.machineKeys.issue, {
      ...scope,
      publicKey: input.publicKey,
      keyHash: await sha256Hex(input.publicKey),
      rotate: input.rotate === true,
    });
    if (issued.outcome === "taken") {
      return jsonError(409, "This key is already registered to a computer");
    }
    if (issued.outcome === "named") {
      return jsonError(
        409,
        `Another sandbox of this account is named "${sandbox.name}". A registered computer needs a name of its own.`,
      );
    }
    if (issued.outcome === "exists") {
      return jsonError(
        409,
        "This computer is already registered. Send rotate: true with a new key to replace its key, which disconnects it.",
      );
    }
    if (!issued.machine) return jsonError(404, "Sandbox not found");
    const rotated = issued.outcome === "rotated";
    await writeAudit(ctx, {
      accountId: accountId,
      actor: actor,
      action: rotated ? "machine-key-rotated" : "machine-registered",
      resource: resource,
      summary: rotated ? "Machine key rotated" : "Machine registered",
      detailsJson: auditDetailsJson({ sandboxId: sandbox._id }),
    });

    return json(machineResponse(issued.machine), rotated ? 200 : 201);
  }

  if (req.method === "PATCH") {
    const input = parseInput(ALLOW_INPUT, await parseJsonRequest(req), "");
    if (input.allowedAgents.length > MAX_ALLOWED_AGENTS) {
      return jsonError(
        400,
        `allowedAgents holds at most ${MAX_ALLOWED_AGENTS} agents`,
      );
    }
    const updated: MachineKey | null = await ctx.runMutation(
      internal.account.machineKeys.setAllowedAgents,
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

    return json(machineResponse(updated));
  }

  if (req.method === "DELETE") {
    const revoked: boolean = await ctx.runMutation(
      internal.account.machineKeys.revoke,
      scope,
    );
    if (!revoked) return jsonError(404, "Machine is not registered");
    await writeAudit(ctx, {
      accountId: accountId,
      actor: actor,
      action: "machine-revoked",
      resource: resource,
      summary: "Machine registration revoked",
      detailsJson: auditDetailsJson({ sandboxId: sandbox._id }),
    });

    return json({ revoked: true });
  }

  return methodNotAllowed(["PUT", "PATCH", "DELETE"]);
}

// The same import core runs on every connect, so a key that registers can also connect.
async function isP256PublicKey(publicKey: string): Promise<boolean> {
  try {
    const bytes = Uint8Array.from(atob(publicKey), (char) =>
      char.charCodeAt(0),
    );
    await crypto.subtle.importKey(
      "spki",
      bytes,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );

    // One spelling per key: padding, whitespace or the compressed point would hash to a
    // second registration.
    return (
      bytes.length === P256_SPKI_BYTES &&
      btoa(String.fromCharCode(...bytes)) === publicKey
    );
  } catch {
    return false;
  }
}

function machineResponse(token: MachineKey): Record<string, unknown> {
  return {
    sandboxId: token.sandboxConfigId,
    name: token.name,
    keyId: token.keyId,
    allowedAgents: token.allowedAgents,
    createdAt: new Date(token.createdAt).toISOString(),
    updatedAt: new Date(token.updatedAt).toISOString(),
  };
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
