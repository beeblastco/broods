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
  projectId: string;
  stageId: string;
  actor: TraceRevealInput["actor"];
  viewerAuthId: string;
}

export function routesToTraceReveal(path: string): boolean {
  return REVEAL_PATH.test(path);
}

// One step per call, one audit row per call for a signed-in person, refusals included. Nothing
// is answered unlogged: core opens the fields first only to log which ones opened.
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
    logError("trace reveal request body parse failed", { error: error });
    return errorResponse(400, "Invalid body");
  }
  if (!parsed.success) {
    return errorResponse(
      400,
      parsed.error.issues[0]?.message ?? "Invalid body",
    );
  }
  const scope = revealScope(auth);
  if (!scope) {
    return errorResponse(
      403,
      "Only a person signed in to the dashboard or `broods login` can reveal trace content",
    );
  }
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
      projectId: scope.projectId,
      stageId: scope.stageId,
      traceId: traceId,
      spanId: spanId,
      fields: Object.keys(sealed),
      opened: Object.keys(revealed).filter((key) => revealed[key] !== null),
      actor: scope.actor,
      viewerAuthId: scope.viewerAuthId,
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

// Only a signed-in person's ticket reaches the audit log. Any other credential is refused
// first, so a looping deploy key or agent token cannot fill the log with refusals.
function revealScope(auth: AuthContext): RevealScope | null {
  if (auth.kind !== "deployment") return null;
  const ticket = auth.stageTicket;
  const viewer = ticket?.viewer;
  if (!ticket || !viewer) return null;

  return {
    accountId: auth.account.accountId,
    endpointId: auth.endpointId,
    project: auth.projectSlug,
    stage: auth.stageSlug,
    projectId: ticket.projectId,
    stageId: ticket.stageId,
    actor: { kind: viewer.kind, id: viewer.authId },
    viewerAuthId: viewer.authId,
  };
}
