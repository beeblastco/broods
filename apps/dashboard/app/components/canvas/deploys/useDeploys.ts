"use client";

import {
  deployNews,
  type DeployResource,
  type StageDeploy,
} from "@/app/lib/deploys";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { useQuery } from "convex/react";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";

export type DeploysState = {
  deploys: readonly StageDeploy[];
  filter: DeployResource | null;
  news: "failed" | "new" | null;
  open: boolean;
  picked: StageDeploy | null;
  close: () => void;
  pick: (deploy: StageDeploy | null) => void;
  show: (filter?: DeployResource) => void;
};

const EMPTY: readonly StageDeploy[] = [];

/** A stage's deploy list and what the canvas shows of it: open, filtered, one picked. */
export function useDeploys(stageId: Id<"stages"> | null): DeploysState {
  const deploys =
    useQuery(api.stageDeploys.list, stageId ? { stageId: stageId } : "skip") ??
    EMPTY;
  const seenKey = `deploys-seen:${stageId ?? ""}`;
  const wanted = useSearchParams().get("deploys") === "1";
  const [open, setOpen] = useState(wanted);
  const [filter, setFilter] = useState<DeployResource | null>(null);
  const [pickedId, setPickedId] = useState<StageDeploy["id"] | null>(null);
  const [seen, setSeen] = useState<number>(() => readSeen(seenKey));
  const newest = deploys[0]?.number ?? 0;
  // Seen while the list is open: adjusted in render, the dot never flashes on an open list.
  if (open && newest > seen) setSeen(newest);
  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- localStorage is outside React
  useEffect(() => {
    try {
      window.localStorage.setItem(seenKey, String(seen));
    } catch {
      // Private mode or a full store: the dot then shows again after a reload.
    }
  }, [seenKey, seen]);

  const close = useCallback((): void => {
    setOpen(false);
    setFilter(null);
    setPickedId(null);
  }, []);
  const pick = useCallback((deploy: StageDeploy | null): void => {
    setPickedId(deploy?.id ?? null);
  }, []);
  const show = useCallback((next?: DeployResource): void => {
    setOpen(true);
    setFilter(next ?? null);
    setPickedId(null);
  }, []);

  return useMemo(
    () => ({
      deploys: deploys,
      filter: filter,
      news: deployNews(deploys, seen),
      open: open,
      picked: deploys.find((deploy) => deploy.id === pickedId) ?? null,
      close: close,
      pick: pick,
      show: show,
    }),
    [deploys, filter, seen, open, pickedId, close, pick, show],
  );
}

function readSeen(key: string): number {
  try {
    return Number(window.localStorage.getItem(key)) || 0;
  } catch {
    return 0;
  }
}
