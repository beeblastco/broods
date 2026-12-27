"use client";

import { Button } from "@/app/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/app/components/ui/tooltip";
import { cn } from "@/app/lib/utils";
import { useReactFlow, useStore } from "@xyflow/react";
import { History } from "lucide-react";
import type { ReactNode } from "react";

// A bare `padding` is a fraction of the viewport; `maxZoom` stops a one-node stage blowing up.
export const FIT_VIEW_OPTIONS = { maxZoom: 1.5, padding: 0.1 } as const;

// Below React Flow's 0.5 floor: a wide architecture still fits a narrow window whole.
export const CANVAS_MIN_ZOOM = 0.2;

// Under this zoom a card's 12px lines are too small to read, so it shows its short face.
const FAR_ZOOM = 0.6;

const TIDY_ICON_CELLS = [
  { x: 1.5, y: 1.5 },
  { x: 8, y: 1.5 },
  { x: 1.5, y: 8 },
  { x: 8, y: 8 },
];

export function CanvasControls({
  onTidy,
}: {
  onTidy: () => void;
}): React.JSX.Element {
  const { zoomIn, zoomOut, fitView } = useReactFlow();

  return (
    <TooltipProvider>
      <div className="flex flex-col rounded-lg border border-border bg-card p-0.5">
        <ControlButton label="Zoom in" onClick={() => zoomIn()}>
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
            <path
              d="M7 2.5v9M2.5 7h9"
              stroke="currentColor"
              strokeWidth="1.25"
              strokeLinecap="round"
            />
          </svg>
        </ControlButton>
        <ControlButton label="Zoom out" onClick={() => zoomOut()}>
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
            <path
              d="M2.5 7h9"
              stroke="currentColor"
              strokeWidth="1.25"
              strokeLinecap="round"
            />
          </svg>
        </ControlButton>
        <div className="mx-1.5 my-0.5 border-t border-border" />
        <ControlButton
          label="Center the whole architecture"
          onClick={() => fitView(FIT_VIEW_OPTIONS)}
        >
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
            <path
              d="M1.5 5V2.5a1 1 0 011-1H5M9 1.5h2.5a1 1 0 011 1V5M12.5 9v2.5a1 1 0 01-1 1H9M5 12.5H2.5a1 1 0 01-1-1V9"
              stroke="currentColor"
              strokeWidth="1.25"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </ControlButton>
        <ControlButton
          label="Tidy up: re-lay out every node by its wiring"
          onClick={onTidy}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 14 14"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.25"
          >
            {TIDY_ICON_CELLS.map(({ x, y }) => (
              <rect
                key={`${x}-${y}`}
                x={x}
                y={y}
                width="4.5"
                height="4.5"
                rx="1"
              />
            ))}
          </svg>
        </ControlButton>
      </div>
    </TooltipProvider>
  );
}

/** Wraps the canvas and marks it `data-far` while zoomed far out; cards switch face in CSS, so
 * crossing the line redraws this element alone. */
export function FarZoomScope({
  children,
}: {
  children: ReactNode;
}): React.JSX.Element {
  const far = useStore((state) => state.transform[2] < FAR_ZOOM);

  return (
    <div data-far={far ? "" : undefined} className="group/canvas contents">
      {children}
    </div>
  );
}

/** Its own box under the controls; the dot says the list holds a deploy not seen yet. */
export function CanvasDeploysButton({
  active,
  news,
  onClick,
}: {
  active: boolean;
  news: "failed" | "new" | null;
  onClick: () => void;
}): React.JSX.Element {
  return (
    <TooltipProvider>
      <div
        data-active={active ? "" : undefined}
        className="relative flex flex-col rounded-lg border border-border bg-card p-0.5 data-active:border-foreground/40"
      >
        <ControlButton
          label={
            news === "failed"
              ? "Deploys: the last one failed"
              : news === "new"
                ? "Deploys: a new one"
                : "Deploys"
          }
          onClick={onClick}
        >
          <History className="size-3.5" />
        </ControlButton>
        {news && (
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute top-1 right-1 size-1.5 rounded-full",
              news === "failed" ? "bg-destructive" : "bg-success",
            )}
          />
        )}
      </div>
    </TooltipProvider>
  );
}

function ControlButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-7 cursor-pointer"
            aria-label={label}
            onClick={onClick}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}
