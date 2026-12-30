"use client";

import {
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableRow,
  DataTableSub,
} from "@/app/components/DataTable";
import { IconTooltip } from "@/app/components/IconTooltip";
import { useShortcut } from "@/app/components/ShortcutProvider";
import { StatusDot, type StatusTone } from "@/app/components/StatusDot";
import { Button } from "@/app/components/ui/button";
import { useNow } from "@/app/hooks/useNow";
import {
  DEPLOY_FROM,
  deploysOf,
  deployTitle,
  type StageDeploy,
} from "@/app/lib/deploys";
import { relativeTime } from "@/app/(main)/[projectId]/sandbox/components/sandboxFormat";
import { ExternalLink } from "@/app/components/ExternalLink";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { useQuery } from "convex/react";
import { X } from "lucide-react";
import type { DeploysState } from "./useDeploys";

const TONE: Record<StageDeploy["status"], StatusTone> = {
  failed: "error",
  live: "ok",
  replaced: "ended",
};

/** The stage's deploys, newest first; a picked row shows what it changed or why it failed. */
export function DeploysPanel({
  closing,
  projectId,
  stageId,
  state,
}: {
  closing: boolean;
  projectId: Id<"projects">;
  stageId: Id<"stages">;
  state: DeploysState;
}): React.JSX.Element {
  const now = useNow();
  const hand = useQuery(api.stageDeploys.handChanges, { stageId: stageId });
  const git = useQuery(
    api.github.status,
    state.picked?.commitSha ? { projectId: projectId } : "skip",
  );
  const repoUrl = git?.repo
    ? `${git.webUrl ?? "https://github.com"}/${git.repo.fullName}`
    : null;
  const rows = deploysOf(state.deploys, state.filter);

  useShortcut("panel.toggle", closing ? null : state.close);

  return (
    <div className="flex h-full w-full flex-col border-l border-border bg-card">
      <div className="flex items-center justify-between px-4 py-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          Deploys
          {state.filter && (
            <button
              type="button"
              aria-label={`Show every deploy, not only ${state.filter.name}`}
              className="flex cursor-pointer items-center gap-1 text-xs font-normal text-muted-foreground hover:text-foreground"
              onClick={() => state.show()}
            >
              {state.filter.name}
              <X className="size-3" />
            </button>
          )}
        </h2>
        <IconTooltip label="Close panel">
          <Button
            size="icon-sm"
            variant="ghost"
            className="cursor-pointer"
            aria-label="Close panel"
            onClick={state.close}
          >
            <X className="size-4" />
          </Button>
        </IconTooltip>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <DataTable>
          <DataTableBody>
            {!state.filter && hand && hand.changes.length > 0 && (
              <DataTableRow>
                <DataTableCell className="whitespace-normal">
                  <span className="flex items-center gap-2 font-medium text-warning">
                    <StatusDot tone="warn" label="changed by hand" />
                    {hand.changes.length === 1
                      ? "1 change by hand since the last deploy"
                      : `${hand.changes.length} changes by hand since the last deploy`}
                  </span>
                  <DataTableSub className="pl-4 whitespace-normal">
                    {hand.changes
                      .map(
                        (entry) =>
                          `${entry.change} ${entry.kind} ${entry.name} by ${entry.by}`,
                      )
                      .join(" · ")}
                  </DataTableSub>
                </DataTableCell>
                <DataTableCell muted align="right" className="tabular-nums">
                  {relativeTime(hand.changes.at(-1)?.at, now)}
                </DataTableCell>
              </DataTableRow>
            )}
            {!state.filter && hand?.unchecked && (
              <DataTableRow>
                <DataTableCell className="whitespace-normal" colSpan={2}>
                  <span className="flex items-center gap-2 font-medium text-warning">
                    <StatusDot tone="warn" label="not checked" />
                    Changes by hand since the last deploy could not be checked
                  </span>
                  <DataTableSub className="pl-4 whitespace-normal">
                    {hand.unchecked === "old"
                      ? "The last deploy is older than the audit log keeps records."
                      : "Too much has happened in this account since the last deploy."}
                  </DataTableSub>
                </DataTableCell>
              </DataTableRow>
            )}
            {rows.map((deploy) => (
              <DeployRow
                key={deploy.id}
                deploy={deploy}
                now={now}
                picked={state.picked?.id === deploy.id}
                repoUrl={repoUrl}
                onPick={() =>
                  state.pick(state.picked?.id === deploy.id ? null : deploy)
                }
              />
            ))}
          </DataTableBody>
        </DataTable>
        {rows.length === 0 && (
          <p className="px-4 py-6 text-xs text-muted-foreground">
            {state.filter
              ? `No deploy has changed ${state.filter.name} yet.`
              : "No deploys yet. Run broods deploy, or Apply a change."}
          </p>
        )}
      </div>
    </div>
  );
}

function DeployRow({
  deploy,
  now,
  picked,
  repoUrl,
  onPick,
}: {
  deploy: StageDeploy;
  now: number;
  picked: boolean;
  repoUrl: string | null;
  onPick: () => void;
}): React.JSX.Element {
  return (
    <>
      <DataTableRow selected={picked} onClick={onPick}>
        <DataTableCell className="max-w-0 w-full">
          <span className="flex items-center gap-2 font-medium">
            <StatusDot tone={TONE[deploy.status]} label={deploy.status} />
            <span className="truncate">{deployTitle(deploy)}</span>
          </span>
          <DataTableSub className="pl-4">
            {deploy.status} · {deploy.by} · {DEPLOY_FROM[deploy.origin]}
            {deploy.branch ? ` · ${deploy.branch}` : ""}
            {deploy.commitSha
              ? ` · ${deploy.commitSha.slice(0, 7)}${deploy.dirty ? "+" : ""}`
              : ""}
          </DataTableSub>
        </DataTableCell>
        <DataTableCell muted align="right" className="tabular-nums">
          {relativeTime(deploy.createdAt, now)}
        </DataTableCell>
      </DataTableRow>
      {picked && (
        <tr className="bg-accent/30">
          <td
            colSpan={2}
            className="border-b border-border/40 px-4 pt-0 pb-3 pl-8 text-xs"
          >
            {deploy.error && (
              <p className="font-mono whitespace-pre-wrap text-destructive">
                {deploy.error}
              </p>
            )}
            {deploy.changes.map((entry) => (
              <p
                key={`${entry.kind}:${entry.name}`}
                className="text-foreground"
              >
                <span className="text-muted-foreground">
                  {entry.change} {entry.kind}
                </span>{" "}
                {entry.name}
                {entry.fields && entry.fields.length > 0 && (
                  <span className="text-muted-foreground">
                    : {entry.fields.join(", ")}
                  </span>
                )}
              </p>
            ))}
            {!deploy.error && deploy.changes.length === 0 && (
              <p className="text-muted-foreground">
                Nothing differed from the stage.
              </p>
            )}
            {deploy.commitSha && repoUrl && (
              <p className="text-muted-foreground">
                <ExternalLink
                  inline
                  href={`${repoUrl}/commit/${deploy.commitSha}`}
                >
                  Commit {deploy.commitSha.slice(0, 7)} on GitHub
                </ExternalLink>
              </p>
            )}
            {deploy.dirty && (
              <p className="text-muted-foreground">
                Deployed with uncommitted changes.
              </p>
            )}
          </td>
        </tr>
      )}
    </>
  );
}
