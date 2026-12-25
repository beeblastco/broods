import { cn } from "@/app/lib/utils";
import { ArrowUpRight } from "lucide-react";
import type { ReactNode } from "react";

/** Opens another site in a new tab. `inline` takes the size and color of the text around it. */
export function ExternalLink({
  href,
  children,
  inline = false,
}: {
  href: string;
  children: ReactNode;
  inline?: boolean;
}): React.JSX.Element {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={cn(
        "group/link inline-flex cursor-pointer items-center gap-0.5 underline underline-offset-2 hover:text-foreground hover:decoration-2",
        !inline && "text-sm font-medium text-foreground",
      )}
    >
      <span>{children}</span>
      <ArrowUpRight className="size-[1em] shrink-0 opacity-70 group-hover/link:opacity-100" />
    </a>
  );
}
