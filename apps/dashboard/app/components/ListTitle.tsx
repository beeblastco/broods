// Title row above a full-width list: the toolbar and the table sit directly under it.
export function ListTitle({
  title,
  description,
  page = false,
}: {
  title: string;
  description: React.ReactNode;
  /** The list is the whole page, so its title is the page heading. */
  page?: boolean;
}): React.JSX.Element {
  const Heading = page ? "h1" : "h2";

  return (
    <div className="flex shrink-0 items-baseline gap-3 border-b border-border px-3 py-2.5">
      <Heading className="shrink-0 text-base font-semibold">{title}</Heading>
      <p className="truncate text-sm text-muted-foreground">{description}</p>
    </div>
  );
}
