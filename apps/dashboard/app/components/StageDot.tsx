import { cn } from "@/app/lib/utils";
import type { Doc } from "@broods/convex/_generated/dataModel";

// Stage colour cue: production must never read like development.
export function StageDot({
  kind,
}: {
  kind: Doc<"stages">["kind"];
}): React.JSX.Element {
  return (
    <span
      aria-hidden
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        kind === "production" && "bg-stage-production",
        kind === "development" && "bg-stage-development",
        kind !== "production" && kind !== "development" && "bg-stage-custom",
      )}
    />
  );
}
