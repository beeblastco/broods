// A leaf on purpose: the dashboard reads a machine's idle window without the meter's import graph.
import type { Doc } from "../_generated/dataModel";

// core's DEFAULT_IDLE_TIMEOUT_SECONDS: the provider bills an idle sandbox until then.
export const DEFAULT_SANDBOX_IDLE_MS = 15 * 60 * 1000;

export function sandboxIdleMs(
  instance: Pick<Doc<"sandboxInstances">, "idleTimeoutSeconds">,
): number {
  return instance.idleTimeoutSeconds === undefined
    ? DEFAULT_SANDBOX_IDLE_MS
    : instance.idleTimeoutSeconds * 1000;
}
