"use node";

import { request as httpsRequest } from "node:https";
import { v } from "convex/values";
import { internalAction } from "../_generated/server";
import { assertPublicHttpsUrl } from "../model/agentRules";
import { AUDIT_SIGNATURE_HEADER } from "../model/auditSinks";
import { publicHostLookup } from "../model/publicHost";

const EXPORT_TIMEOUT_MS = 10_000;

// Its own node action: the default runtime cannot see which address a sink's name resolves to.
export const post = internalAction({
  args: { url: v.string(), body: v.string(), signature: v.string() },
  returns: v.number(),
  handler: async (_ctx, args): Promise<number> => {
    // Node looks no IP literal up, so those are refused here.
    const url = assertPublicHttpsUrl(args.url, "url");

    // `https` follows no redirect: the signed body goes to the host the account named or nowhere.
    return await new Promise<number>((resolve, reject): void => {
      const request = httpsRequest(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [AUDIT_SIGNATURE_HEADER]: args.signature,
          },
          lookup: publicHostLookup,
          signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
        },
        (response): void => {
          resolve(response.statusCode ?? 0);
          response.destroy();
        },
      );
      request.on("error", reject);
      request.end(args.body);
    });
  },
});
