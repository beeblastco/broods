import { logError } from "../log.ts";
import type { Storage } from "../storage.ts";
import { adminMutation, internal } from "./client.ts";

export const auditLedger: Storage["auditLedger"] = {
  append: async function (input): Promise<void> {
    try {
      // Queued, not skipQueue: denials and finished runs advance the same account audit head.
      await adminMutation(internal.audit.ledger.record, {
        accountId: input.accountId,
        traceId: input.traceId,
        actor:
          input.action === "tool.denied"
            ? { kind: "agent", agentId: input.agentId, chain: input.chain }
            : { kind: "service" },
        action: input.action,
        resource: input.resource,
        summary: input.summary,
        detailsJson:
          input.details === undefined
            ? undefined
            : JSON.stringify(input.details),
      });
    } catch (err) {
      logError("Audit ledger write failed (convex)", {
        action: input.action,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },
  recordTraceReveal: async function (input): Promise<boolean> {
    return await adminMutation(internal.audit.ledger.recordTraceReveal, input);
  },
};
