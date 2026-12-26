import { cn } from "@/app/lib/utils";
import Image from "next/image";

/** A sign-in page: words beside a painting in discs, which `whole` closes into one picture. */
export function PaintingPage({
  children,
  description,
  isError = false,
  label,
  title,
  whole = false,
}: {
  children?: React.ReactNode;
  description?: string;
  isError?: boolean;
  label: string;
  title: string;
  whole?: boolean;
}): React.JSX.Element {
  return (
    <main className="flex min-h-full w-full flex-col-reverse justify-end bg-background md:grid md:grid-cols-2">
      <div className="flex flex-col justify-center gap-5 px-5 py-8 md:px-12">
        <p
          className={cn(
            "font-mono text-mono",
            isError ? "text-destructive" : "text-foreground",
          )}
        >
          {label}
        </p>
        <h1 className="text-title font-semibold text-balance text-foreground">
          {title}
        </h1>
        {description && (
          <p className="max-w-md text-sm text-pretty text-foreground">
            {description}
          </p>
        )}
        {children}
      </div>
      <div
        data-whole={whole || undefined}
        className="painting h-72 overflow-hidden md:h-auto"
      >
        <Image
          src="/assets/geographer.png"
          alt="Johannes Vermeer, The Geographer, 1669"
          width={240}
          height={290}
          unoptimized
          preload
        />
      </div>
    </main>
  );
}
