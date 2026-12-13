import { notFound } from "next/navigation";
import { KeyForm } from "@/app/auth/key/KeyForm";
import { parseReturnTo } from "@/app/lib/authConfig";
import { selfHosted, ssoConfigured } from "@/app/lib/selfHostSession";

export default async function KeyPage({
  searchParams,
}: {
  searchParams: Promise<{
    error?: string | string[];
    returnTo?: string | string[];
    sso?: string | string[];
  }>;
}): Promise<React.JSX.Element> {
  // Await first: rendering per request keeps the build from baking in the runtime 404.
  const { error, returnTo, sso } = await searchParams;
  if (!selfHosted) notFound();

  return (
    <main className="flex h-dvh w-full items-center justify-center bg-background p-4">
      <KeyForm
        error={sso !== undefined ? "sso" : error !== undefined ? "key" : null}
        sso={ssoConfigured()}
        returnTo={
          parseReturnTo(typeof returnTo === "string" ? returnTo : null) ?? "/"
        }
      />
    </main>
  );
}
