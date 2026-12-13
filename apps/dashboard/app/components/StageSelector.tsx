"use client";

import { Button } from "@/app/components/ui/button";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/app/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/app/components/ui/dropdown-menu";
import { FieldError } from "@/app/components/ui/field";
import { Input } from "@/app/components/ui/input";
import { Label } from "@/app/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/app/components/ui/select";
import { Skeleton } from "@/app/components/ui/skeleton";
import { useStage } from "@/app/hooks/useStage";
import { toErrorMessage } from "@/app/lib/errors";
import { cn } from "@/app/lib/utils";
import { api } from "@broods/convex/_generated/api";
import type { Doc, Id } from "@broods/convex/_generated/dataModel";
import {
  LIVE_DEPLOYMENT_REGIONS,
  type DeploymentRegion,
} from "@broods/convex/cli/types";
import { useMutation, useQuery } from "convex/react";
import { ChevronDown, Copy, Plus } from "lucide-react";
import { useParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";

const regionEntries: Array<{
  value: DeploymentRegion;
  label: string;
  flag: string;
}> = [
  { value: "eu-west-1", label: "Europe (Ireland)", flag: "🇮🇪" },
  { value: "ap-southeast-1", label: "Asia Pacific (Singapore)", flag: "🇸🇬" },
  { value: "us-east-1", label: "US East (N. Virginia)", flag: "🇺🇸" },
];

const regionOptions = regionEntries.map((option) => ({
  ...option,
  enabled: LIVE_DEPLOYMENT_REGIONS.includes(option.value),
}));

export function StageSelector(): React.JSX.Element | null {
  const { canWrite } = useOrgRole();
  const params = useParams<{ projectId?: string }>();
  const projectId = params.projectId as Id<"projects"> | undefined;
  const { stageId, setStageId } = useStage();

  const stages = useQuery(
    api.dashboardReads.stages,
    projectId ? { projectId: projectId } : "skip",
  ) as Doc<"stages">[] | undefined;
  const ensureDefault = useMutation(api.stage.ensureDefault);
  const createStage = useMutation(api.stage.create);
  const initializeProduction = useMutation(api.stage.initializeProduction);

  const [createOpen, setCreateOpen] = useState(false);
  const [productionOpen, setProductionOpen] = useState(false);
  const [productionRegion, setProductionRegion] =
    useState<DeploymentRegion>("eu-west-1");
  const [newName, setNewName] = useState("");
  const nameInput = useRef<HTMLInputElement>(null);
  const [createMode, setCreateMode] = useState<"empty" | "duplicate">("empty");
  const [duplicateFromId, setDuplicateFromId] = useState<Id<"stages"> | null>(
    null,
  );
  const [isCreating, setIsCreating] = useState(false);
  const [isInitializingProduction, setIsInitializingProduction] =
    useState(false);
  const [error, setError] = useState<string | null>(null);

  const developmentStage = stages?.find(
    (stage) => stage.kind === "development",
  );
  const productionStage = stages?.find((stage) => stage.kind === "production");
  // Close for good once Production exists, so deleting it later never reopens this.
  if (productionOpen && productionStage) setProductionOpen(false);

  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- Convex: create the default stage
  useEffect(() => {
    if (!projectId || stages === undefined) return;
    const defaultStage = stages.find((stage) => stage.isDefault);
    const hasDevelopmentDefault =
      defaultStage && defaultStage.kind === "development";
    if (stages.length === 0 || !developmentStage || !hasDevelopmentDefault) {
      ensureDefault({ projectId: projectId }).catch(console.error);
    }
  }, [projectId, stages, developmentStage, ensureDefault]);

  if (!projectId) {
    return null;
  }

  // Hold the slot: the header divider beside this is already painted.
  if (stages === undefined) {
    return <Skeleton className="h-4 w-20 bg-muted" />;
  }

  if (stages.length === 0) {
    return null;
  }

  const selectedStage = stages.find((e: Doc<"stages">) => e._id === stageId);

  async function handleCreate(): Promise<void> {
    if (!newName.trim() || !projectId) return;
    setIsCreating(true);
    setError(null);
    try {
      const newId = await createStage({
        projectId: projectId,
        name: newName.trim(),
        duplicateFromId:
          createMode === "duplicate" && duplicateFromId
            ? duplicateFromId
            : undefined,
      });
      setStageId(newId);
      setCreateOpen(false);
      setNewName("");
      setCreateMode("empty");
      setDuplicateFromId(null);
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      setIsCreating(false);
    }
  }

  async function handleInitializeProduction(): Promise<void> {
    if (!projectId) return;
    const sourceStageId = developmentStage?._id;
    if (!sourceStageId) return;
    setIsInitializingProduction(true);
    setError(null);
    try {
      const productionId = await initializeProduction({
        projectId: projectId,
        sourceStageId: sourceStageId,
        deploymentRegion: productionRegion,
      });
      setStageId(productionId);
      setProductionOpen(false);
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      setIsInitializingProduction(false);
    }
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="nav"
              size="sm"
              className="h-7 select-none cursor-pointer"
            />
          }
        >
          {selectedStage && <StageDot kind={selectedStage.kind} />}
          {selectedStage?.name ?? "Stage"}
          <ChevronDown className="size-3.5 text-muted-foreground" />
        </DropdownMenuTrigger>

        <DropdownMenuContent
          align="start"
          sideOffset={8}
          className="flex max-h-[min(24rem,var(--available-height))] w-56 flex-col overflow-hidden"
        >
          <DropdownMenuGroup className="flex min-h-0 flex-1 flex-col">
            <DropdownMenuLabel variant="muted">Stages</DropdownMenuLabel>

            <div className="min-h-0 flex-1 fade-block overflow-y-auto">
              {stages.map((stage: Doc<"stages">) => (
                <DropdownMenuItem
                  key={stage._id}
                  inset
                  data-active={stage._id === stageId}
                  className="cursor-pointer"
                  onClick={() => setStageId(stage._id)}
                >
                  <StageDot kind={stage.kind} />
                  {stage.name}
                </DropdownMenuItem>
              ))}

              {!productionStage && canWrite && (
                <DropdownMenuItem
                  inset
                  className="cursor-pointer"
                  onClick={() => {
                    setError(null);
                    setProductionOpen(true);
                  }}
                >
                  Production
                </DropdownMenuItem>
              )}
            </div>
          </DropdownMenuGroup>

          {canWrite && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="cursor-pointer"
                onClick={() => {
                  setDuplicateFromId(stageId);
                  setError(null);
                  setCreateOpen(true);
                }}
              >
                <Plus />
                New stage
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-sm" initialFocus={nameInput}>
          <DialogHeader>
            <DialogTitle>New stage</DialogTitle>
            <DialogDescription>
              Name your stage and choose how to initialize it.
            </DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              void handleCreate();
            }}
          >
            <div className="grid gap-3 py-2">
              <div className="grid gap-1">
                <Label htmlFor="stage-name" variant="muted">
                  Stage name
                </Label>
                <Input
                  ref={nameInput}
                  id="stage-name"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="staging"
                />
              </div>

              <div className="grid gap-1">
                <Label variant="muted">Initialize from</Label>
                <div className="grid gap-2">
                  <button
                    type="button"
                    onClick={() => setCreateMode("empty")}
                    className={cn(
                      "flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-left transition-colors",
                      createMode === "empty"
                        ? "border-stage-custom bg-stage-custom/10"
                        : "border-border hover:bg-accent/50",
                    )}
                  >
                    <Plus className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <div>
                      <p className="text-xs font-medium">Empty stage</p>
                      <p className="text-xs text-muted-foreground">
                        Start fresh with no services or config
                      </p>
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setCreateMode("duplicate")}
                    className={cn(
                      "flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-left transition-colors",
                      createMode === "duplicate"
                        ? "border-stage-custom bg-stage-custom/10"
                        : "border-border hover:bg-accent/50",
                    )}
                  >
                    <Copy className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <div>
                      <p className="text-xs font-medium">Duplicate existing</p>
                      <p className="text-xs text-muted-foreground">
                        Copy all services and config from a stage
                      </p>
                    </div>
                  </button>
                </div>
              </div>

              {createMode === "duplicate" && (
                <div className="grid gap-1">
                  <Label htmlFor="dup-source" variant="muted">
                    Copy from
                  </Label>
                  <Select
                    items={stages.map((stage: Doc<"stages">) => ({
                      label: stage.name,
                      value: stage._id,
                    }))}
                    value={duplicateFromId ?? ""}
                    onValueChange={(val) =>
                      setDuplicateFromId((val || null) as Id<"stages"> | null)
                    }
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue placeholder="Select stage…" />
                    </SelectTrigger>
                    <SelectContent>
                      {stages.map((stage: Doc<"stages">) => (
                        <SelectItem key={stage._id} value={stage._id}>
                          {stage.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
              <FieldError>{error}</FieldError>
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setCreateOpen(false)}
                className="cursor-pointer"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                className="cursor-pointer"
                disabled={
                  !newName.trim() ||
                  isCreating ||
                  (createMode === "duplicate" && !duplicateFromId)
                }
              >
                {isCreating ? "Creating…" : "Create"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={productionOpen} onOpenChange={setProductionOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Initialize production</DialogTitle>
            <DialogDescription>
              Copy the current Development configuration into a deployable
              Production stage.
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-3 py-2">
            <Label variant="muted">Deployment region</Label>
            <div className="grid gap-2">
              {regionOptions.map((region) => (
                <button
                  key={region.value}
                  type="button"
                  disabled={!region.enabled}
                  onClick={() => setProductionRegion(region.value)}
                  className={cn(
                    "flex items-center justify-between rounded-md border px-3 py-2 text-left transition-colors",
                    region.enabled
                      ? "cursor-pointer"
                      : "cursor-not-allowed opacity-50",
                    productionRegion === region.value
                      ? "border-stage-production bg-stage-production/10"
                      : "border-border",
                    region.enabled &&
                      productionRegion !== region.value &&
                      "hover:bg-accent/50",
                  )}
                >
                  <span className="flex items-center gap-2">
                    <span className="text-lg">{region.flag}</span>
                    <span className="text-xs font-medium">{region.label}</span>
                  </span>
                  {!region.enabled && (
                    <span className="rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground">
                      Soon
                    </span>
                  )}
                </button>
              ))}
            </div>
            <FieldError>{error}</FieldError>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              className="cursor-pointer"
              onClick={() => setProductionOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              className="cursor-pointer"
              disabled={!developmentStage || isInitializingProduction}
              onClick={handleInitializeProduction}
            >
              {isInitializingProduction
                ? "Initializing…"
                : "Initialize production"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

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
