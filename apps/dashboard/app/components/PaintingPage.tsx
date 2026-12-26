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
    <main className="dark flex min-h-full w-full flex-col-reverse bg-background text-foreground md:grid md:grid-cols-2">
      <div className="flex flex-col justify-center gap-5 px-5 py-8 md:px-8 lg:px-12">
        <p className="font-mono text-mono">{label}</p>
        <h1 className="text-title font-semibold text-balance">{title}</h1>
        {description && (
          <p className="max-w-md text-lg text-pretty">{description}</p>
        )}
        {children}
      </div>
      <figure className="flex grow flex-col">
        <div data-whole={whole || undefined} className="painting min-h-40 grow">
          <div>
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
        </div>
        <figcaption className="px-5 pt-2.5 text-xs text-muted-foreground md:pb-2.5 md:text-right">
          {PAINTING}
        </figcaption>
      </figure>
    </main>
  );
}
