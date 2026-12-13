// Title row above a full-width list: the toolbar and the table sit directly under it.
export function ListTitle({
  title,
  description,
}: {
  title: string;
  description: string;
}): React.JSX.Element {
  return (
    <div className="flex shrink-0 items-baseline gap-3 border-b border-border px-3 py-2.5">
      <h2 className="shrink-0 text-sm font-semibold">{title}</h2>
      <p className="truncate text-xs text-muted-foreground">{description}</p>
    </div>
  );
}
