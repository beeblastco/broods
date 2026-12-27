"use client";

import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/app/components/ui/tooltip";
import { CopyButton } from "@/app/components/CopyButton";
import { Lock } from "lucide-react";
import { useRouteIntent } from "@/app/hooks/useRouteIntent";
import { useParams, useSearchParams } from "next/navigation";
import type { ReactNode } from "react";

export function EmptyState({
  title,
  detail,
  command,
  action,
  icon,
}: {
  title: string;
  detail?: ReactNode;
  command?: string;
  action?: ReactNode;
  icon?: ReactNode;
}): React.JSX.Element {
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
      {icon && <div className="text-muted-foreground">{icon}</div>}
      <p className="text-sm text-foreground">{title}</p>
      {detail && <p className="text-sm text-muted-foreground">{detail}</p>}
      {command && (
        <div className="flex items-center gap-1 text-sm">
          <code className="font-mono text-foreground">{command}</code>
          <CopyButton value={command} label="command" />
        </div>
      )}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export function NoPermission({
  permission,
  scope,
}: {
  permission: string;
  scope: string;
}): React.JSX.Element {
  return (
    <EmptyState
      icon={<Lock className="size-5" />}
      title="No permission"
      detail={`Ask an owner for ${permission} on ${scope}.`}
    />
  );
}

export function LockedValue({
  reason = "No permission",
  children,
}: {
  reason?: string;
  children?: ReactNode;
}): React.JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="cursor-default" />}>
        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
          <Lock className="size-3" aria-label={reason} />
          {children ?? "No permission"}
        </span>
      </TooltipTrigger>
      <TooltipContent>{reason}</TooltipContent>
    </Tooltip>
  );
}

export function PageLink({
  href,
  children,
}: {
  href: string;
  children: ReactNode;
}): React.JSX.Element {
  const { handlers } = useRouteIntent();
  const { projectId } = useParams<{ projectId?: string }>();
  const stage = useSearchParams().get("stage");
  // A project link keeps the open stage, or it lands on the default one.
  const target =
    stage && projectId && href.startsWith(`/${projectId}`)
      ? `${href}${href.includes("?") ? "&" : "?"}stage=${stage}`
      : href;

  return (
    <a
      href={target}
      className="cursor-pointer text-foreground underline underline-offset-2"
      {...handlers(target)}
    >
      {children}
    </a>
  );
}
