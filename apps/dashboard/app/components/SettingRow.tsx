import { CopyButton } from "@/app/components/CopyButton";
import { Label } from "@/app/components/ui/label";
import { cn } from "@/app/lib/utils";
import type { ReactNode } from "react";

// A settings form: one SettingRow per setting, divided by a line, in the page's centred column.
export function SettingRows({
  children,
}: {
  children: ReactNode;
}): React.JSX.Element {
  return <div className="divide-y divide-border">{children}</div>;
}

// The label on the left, its control in a fixed column on the right; they stack on a narrow screen.
export function SettingRow({
  label,
  htmlFor,
  note,
  top = false,
  children,
}: {
  label: string;
  htmlFor?: string;
  /** A short state under the label: saving, saved, or an error. */
  note?: ReactNode;
  /** A tall control: the label lines up with its first line. */
  top?: boolean;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <div
      className={cn(
        "flex flex-col gap-2 py-3 sm:flex-row sm:justify-between sm:gap-6",
        top ? "sm:items-start" : "sm:items-center",
      )}
    >
      <div className={cn("grid min-w-0 gap-0.5", top && "sm:pt-2")}>
        <Label htmlFor={htmlFor}>{label}</Label>
        {note}
      </div>
      <div className="min-w-0 shrink-0 text-sm sm:w-90">{children}</div>
    </div>
  );
}

// A read-only id or slug, with a button that copies it.
export function CopyValue({
  value,
  label,
}: {
  value: string;
  label: string;
}): React.JSX.Element {
  return (
    <div className="flex items-center justify-between gap-2 pl-3">
      <code className="truncate font-mono text-mono text-foreground">
        {value}
      </code>
      <CopyButton value={value} label={label} />
    </div>
  );
}
