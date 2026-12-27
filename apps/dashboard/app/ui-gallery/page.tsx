import { ShortcutProvider } from "@/app/components/ShortcutProvider";
import { notFound } from "next/navigation";
import { Suspense } from "react";

export default async function UiGalleryPage(): Promise<React.JSX.Element> {
  // Turbopack still bundles the fixtures if the import follows an early notFound() call.
  const { UiGallery } =
    process.env.NODE_ENV === "development"
      ? await import("./UiGallery")
      : notFound();

  // UiGallery reads ?tab=, and a search-param read needs its own Suspense boundary.
  return (
    <ShortcutProvider>
      <Suspense>
        <UiGallery />
      </Suspense>
    </ShortcutProvider>
  );
}
