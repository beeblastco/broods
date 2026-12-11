import { ArrowUpRight } from "lucide-react";
import type { ReactNode } from "react";

/** An external docs link that opens in a new tab. */
export function DocsLink({
  href,
  children,
}: {
  href: string;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="inline-flex cursor-pointer items-center gap-0.5 text-xs font-medium text-foreground underline decoration-muted-foreground/60 underline-offset-4 transition-colors hover:decoration-foreground"
    >
      {children}
      <ArrowUpRight className="size-3" />
    </a>
  );
}
