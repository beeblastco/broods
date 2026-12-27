import type { LiveOwner } from "../../src/harness/ingress.ts";

/** The lease of a run that only fills the pod: two accounts take turns, as one may not fill it. */
export function fillerLease(index: number): LiveOwner {
  return {
    conversationKey: `acct:filler_${index % 2}:agent:a:api:${index}`,
    ownerEventId: `filler-${index}`,
    ownerGeneration: 1,
  };
}
