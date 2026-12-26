import { BroodsMark } from "@/app/components/BroodsMark";
import Image from "next/image";

const PAINTING = "Johannes Vermeer, The Geographer, 1669";

/** A sign-in page: words beside a painting in discs, which `whole` closes into one picture. */
export function PaintingPage({
  children,
  description,
  label,
  title,
  whole = false,
}: {
  children?: React.ReactNode;
  description?: React.ReactNode;
  label: string;
  title: string;
  whole?: boolean;
}): React.JSX.Element {
  return (
    <main className="group dark relative flex min-h-full w-full flex-col-reverse bg-background max-md:justify-center text-foreground md:grid md:grid-cols-2">
      <div className="flex flex-col justify-center gap-5 px-5 py-6 md:px-8 md:py-16 lg:px-12">
        <p className="flex items-center gap-2.5 font-mono text-mono">
          <BroodsMark className="size-6" />
          {label}
        </p>
        <h1 className="text-title font-semibold text-balance">{title}</h1>
        {description && (
          <p className="max-w-md text-lg text-balance">{description}</p>
        )}
        {children}
      </div>
      {/* A phone too short for both shows the form alone. */}
      <figure className="flex grow flex-col max-md:group-has-[form]:[@media(height<700px)]:hidden">
        <div data-whole={whole || undefined} className="painting min-h-40 grow">
          <div>
            <Image
              src="/assets/geographer.png"
              alt={PAINTING}
              width={240}
              height={290}
              unoptimized
              preload
            />
          </div>
        </div>
        <figcaption className="px-5 pt-2.5 text-xs text-muted-foreground md:absolute md:bottom-6 md:left-0 md:px-8 lg:px-12">
          {PAINTING}
        </figcaption>
      </figure>
    </main>
  );
}
