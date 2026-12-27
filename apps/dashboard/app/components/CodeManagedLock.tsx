import { cn } from "@/app/lib/utils";
import { Lock } from "lucide-react";

const CODE_MANAGED_REASON: Record<CodeManagedOwner, string> = {
  api: "Set through the account API. Change it there; delete is locked.",
  cli: "Set in broods/ code. Edit it there and deploy; delete is locked.",
};

export type CodeManagedOwner = "api" | "cli";

/** The muted lock beside a code-managed node's name: on its card, chip and panel title. */
export function CodeManagedLock({
  className,
  owner,
}: {
  className?: string;
  owner: CodeManagedOwner;
}): React.JSX.Element {
  const reason = CODE_MANAGED_REASON[owner];

  return (
    <span
      data-slot="code-managed-lock"
      title={reason}
      className={cn(
        "inline-flex shrink-0 cursor-help text-muted-foreground",
        className,
      )}
    >
      <Lock aria-hidden className="size-3" />
      <span className="sr-only">{reason}</span>
    </span>
  );
}
