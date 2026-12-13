// `POST /v1/traces/{traceId}/reveal`: the only place sealed trace content is opened.

import { z } from "zod";
import { resolveBearerAuth, type AuthContext } from "../shared/auth.ts";
import {
  errorResponse,
  jsonResponse,
  methodNotAllowed,
  parseJsonBody,
  type CoreRequest,
} from "../shared/http.ts";
import { logError } from "../shared/log.ts";
import { getStorage, type TraceRevealInput } from "../shared/storage.ts";
import type { TraceRevealResponse } from "../../../../packages/broods/src/observability-contracts.ts";
import { openTraceContent } from "./trace-content.ts";

const REVEAL_PATH = /^\/v1\/traces\/([0-9a-f]{32})\/reveal$/;
const MAX_FIELDS = 16;
const REVEAL_BODY = z.object({
  spanId: z.string().regex(/^[0-9a-f]{16}$/),
  sealed: z
    .record(z.string().regex(/^[a-z][a-z0-9_.]{0,127}$/), z.string())
    .refine(
      (sealed) => {
        const count = Object.keys(sealed).length;

        return count >= 1 && count <= MAX_FIELDS;
      },
      { message: `sealed holds 1 to ${MAX_FIELDS} fields` },
    ),
});

interface RevealScope {
  accountId: string;
  endpointId: string;
  project: string;
  stage: string;
  projectId?: string;
  stageId?: string;
  actor: TraceRevealInput["actor"];
  viewerAuthId?: string;
}

export function routesToTraceReveal(path: string): boolean {
  return REVEAL_PATH.test(path);
}

// One step per call, one audit row per call; a refusal is written too. Nothing is answered
// unlogged: core opens the fields first only to log which ones opened.
export async function handleTraceRevealRequest(
  request: CoreRequest,
): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed(["POST"]);
  const traceId = REVEAL_PATH.exec(request.path)?.[1] ?? "";
  const auth = await resolveBearerAuth(request.headers);
  if (!auth) return errorResponse(401, "Unauthorized");
  let parsed: ReturnType<typeof REVEAL_BODY.safeParse>;
  try {
    parsed = REVEAL_BODY.safeParse(parseJsonBody(request));
  } catch (error) {
    return errorResponse(400, String(error));
  }
  if (!parsed.success) {
    return errorResponse(
      400,
      parsed.error.issues[0]?.message ?? "Invalid body",
    );
  }
  const scope = revealScope(auth);
  if (!scope) return errorResponse(403, "This credential has no account");
  const { sealed, spanId } = parsed.data;
  const sealScope = {
    accountId: scope.accountId,
    endpointId: scope.endpointId,
    traceId: traceId,
    spanId: spanId,
  };
  const revealed = Object.fromEntries(
    Object.entries(sealed).map(([key, value]) => [
      key,
      openTraceContent(sealScope, key, value),
    ]),
  );
  let allowed: boolean;
  try {
    allowed = await getStorage().auditLedger.recordTraceReveal({
      accountId: scope.accountId,
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      ...(scope.stageId ? { stageId: scope.stageId } : {}),
      traceId: traceId,
      spanId: spanId,
      fields: Object.keys(sealed),
      opened: Object.keys(revealed).filter((key) => revealed[key] !== null),
      actor: scope.actor,
      ...(scope.viewerAuthId ? { viewerAuthId: scope.viewerAuthId } : {}),
    });
  } catch (error) {
    logError("Trace reveal could not be audited", {
      traceId: traceId,
      error: error instanceof Error ? error.message : String(error),
    });

    return errorResponse(
      503,
      "The audit log could not record this reveal, so nothing was revealed",
    );
  }
  if (!allowed) {
    return errorResponse(
      403,
      `You can't see sensitive trace content in project ${scope.project || "?"} (stage ${scope.stage || "?"}). Ask an owner or admin for "See sensitive trace content".`,
      { code: "trace_reveal_forbidden" },
    );
  }
  const body: TraceRevealResponse = {
    traceId: traceId,
    spanId: spanId,
    revealed: revealed,
  };

  return jsonResponse(200, body);
}

// Only a signed-in person's ticket can be allowed; any other account credential is refused and
// logged. The operator admin key belongs to no account, so it is refused with no audit row.
function revealScope(auth: AuthContext): RevealScope | null {
  switch (auth.kind) {
    case "admin":
      return null;
    case "deployment": {
      const viewer = auth.stageTicket?.viewer;

      return {
        accountId: auth.account.accountId,
        endpointId: auth.endpointId,
        project: auth.projectSlug,
        stage: auth.stageSlug,
        ...(auth.stageTicket
          ? {
              projectId: auth.stageTicket.projectId,
              stageId: auth.stageTicket.stageId,
            }
          : {}),
        actor: viewer
          ? { kind: viewer.kind, id: viewer.authId }
          : { kind: "deployKey", id: auth.endpointId },
        ...(viewer ? { viewerAuthId: viewer.authId } : {}),
      };
    }
    case "role":
      return {
        accountId: auth.account.accountId,
        endpointId: "",
        project: "",
        stage: "",
        ...(auth.role.projectId ? { projectId: auth.role.projectId } : {}),
        ...(auth.role.stageId ? { stageId: auth.role.stageId } : {}),
        actor: { kind: "role", id: auth.role.roleId },
      };
    case "account":
      return {
        accountId: auth.account.accountId,
        endpointId: "",
        project: "",
        stage: "",
        actor: { kind: "apiAccountSecret" },
      };
    case "agent":
      return {
        accountId: auth.account.accountId,
        endpointId: "",
        project: "",
        stage: "",
        actor: { kind: "agent", id: auth.agentId },
      };
  }
}
