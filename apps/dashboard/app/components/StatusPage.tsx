import { cn } from "@/app/lib/utils";

// Convex relays errors to a production client with no detail but this id in the message.
const CONVEX_REQUEST_ID = /\[Request ID: ([0-9a-f]+)\]/;

export function StatusPage({
  children,
  description,
  error,
  label,
  title,
}: {
  children: React.ReactNode;
  description?: React.ReactNode;
  error?: unknown;
  label?: string;
  title: string;
}): React.JSX.Element {
  const isError = error !== undefined;
  // Users see only the ref, which matches a server log line: the message may carry internals.
  const ref =
    error instanceof Error
      ? "digest" in error && typeof error.digest === "string"
        ? error.digest
        : (CONVEX_REQUEST_ID.exec(error.message)?.[1] ?? null)
      : null;

  return (
    <main className="flex h-full w-full flex-col items-center justify-center-safe gap-2 bg-background p-4 text-center">
      <p
        className={cn(
          "font-mono text-mono",
          isError ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {isError ? "error" : (label ?? "404")}
      </p>
      <h1 className="text-base font-semibold text-foreground">{title}</h1>
      {(description || ref) && (
        <p className="max-w-xs text-sm text-balance text-muted-foreground">
          {description ?? (
            <>
              Ref <code className="font-mono">{ref}</code>
            </>
          )}
        </p>
      )}
      <div className="flex items-center gap-2 pt-2">{children}</div>
    </main>
  );
}

/** What an approval page hands over, as label and value rows. A missing value drops its row. */
export function StatusFacts({
  facts,
}: {
  facts: [string, React.ReactNode][];
}): React.JSX.Element {
  return (
    <dl className="grid w-full grid-cols-[auto_1fr] gap-x-4 gap-y-1 border-y py-2 text-left text-sm">
      {facts
        .filter(([, value]): boolean => Boolean(value))
        .map(([label, value]): React.JSX.Element => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 wrap-anywhere text-foreground">{value}</dd>
          </div>
        ))}
    </dl>
  );
}
