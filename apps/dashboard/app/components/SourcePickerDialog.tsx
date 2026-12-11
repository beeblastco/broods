"use client";

import { Button } from "@/app/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/app/components/ui/dialog";
import {
  Code,
  FileUp,
  FolderOpen,
  GitBranch,
  Globe,
  Sparkles,
  type LucideIcon,
} from "lucide-react";

const MCP_SOURCES: readonly SourceOption<McpSource>[] = [
  { key: "hosted", label: "Write code", icon: Code },
  { key: "upload", label: "Upload a file", icon: FileUp },
  { key: "http", label: "External URL", icon: Globe },
];

const SKILL_SOURCES: readonly SourceOption<SkillSource>[] = [
  { key: "files", label: "Upload files", icon: FolderOpen },
  { key: "github", label: "GitHub repository", icon: GitBranch },
  { key: "json", label: "Quick create", icon: Sparkles },
];

/** `hosted` and `http` are the transports; `upload` is hosted, starting from a file. */
export type McpSource = "hosted" | "upload" | "http";

export type SkillSource = "files" | "github" | "json";

type PickerProps<K extends string> = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (source: K) => void;
};

type SourceOption<K extends string> = {
  key: K;
  label: string;
  icon: LucideIcon;
};

/** Opened by the canvas when an MCP node is added, before the node exists. */
export function McpSourcePickerDialog(
  props: PickerProps<McpSource>,
): React.JSX.Element {
  return (
    <SourcePickerDialog
      {...props}
      title="Add MCP"
      description="Select how to provide this server"
      options={MCP_SOURCES}
    />
  );
}

/** Opened by the canvas when a skill node is added, before the node exists. */
export function SkillSourcePickerDialog(
  props: PickerProps<SkillSource>,
): React.JSX.Element {
  return (
    <SourcePickerDialog
      {...props}
      title="Add skill"
      description="Select how to provide this skill"
      options={SKILL_SOURCES}
    />
  );
}

function SourcePickerDialog<K extends string>({
  open,
  onOpenChange,
  onSelect,
  title,
  description,
  options,
}: PickerProps<K> & {
  title: string;
  description: string;
  options: readonly SourceOption<K>[];
}): React.JSX.Element {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xs gap-0 p-1">
        <DialogHeader className="px-3 pb-1 pt-3">
          <DialogTitle className="text-sm font-medium">{title}</DialogTitle>
          <DialogDescription className="text-xs">
            {description}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col">
          {options.map(({ key, label, icon: Icon }) => (
            <Button
              key={key}
              variant="ghost"
              tone="muted"
              onClick={() => {
                onOpenChange(false);
                onSelect(key);
              }}
              className="h-10 justify-start"
            >
              <Icon className="size-4 shrink-0 text-muted-foreground" />
              {label}
            </Button>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
