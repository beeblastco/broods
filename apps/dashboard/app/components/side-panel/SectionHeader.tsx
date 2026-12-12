import { CodeSetLock } from "@/app/components/side-panel/ConfigControls";

/** `locked`: the section is set in code, so the header ends with the code-set lock. */
export function SectionHeader({
  children,
  locked = false,
}: {
  children: React.ReactNode;
  locked?: boolean;
}): React.JSX.Element {
  if (!locked) {
    return (
      <span className="text-2xs uppercase tracking-wider text-muted-foreground">
        {children}
      </span>
    );
  }

  return (
    <span className="flex items-center gap-1 text-2xs uppercase tracking-wider text-muted-foreground">
      {children}
      <CodeSetLock />
    </span>
  );
}
