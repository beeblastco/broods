import type { Doc } from "../_generated/dataModel";

// Sandboxes Broods runs for itself. Their rows carry the stage they work for,
// but the stage's config never declared them.

/** The dashboard Apply's compile sandbox, as `harness/apply-runs.ts` in core names its row. */
export const APPLY_SANDBOX_NAME = "apply";

/** Whether a row belongs on the project's Sandboxes list: true unless Broods made it for itself. */
export function isProjectSandboxInstance(
  instance: Pick<Doc<"sandboxInstances">, "name" | "sandboxConfigId">,
): boolean {
  return (
    instance.sandboxConfigId !== undefined ||
    instance.name !== APPLY_SANDBOX_NAME
  );
}
