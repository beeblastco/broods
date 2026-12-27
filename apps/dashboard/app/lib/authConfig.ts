import { sameOriginPath } from "@/app/lib/navigation";

export const redirectUri =
  process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI ??
  "http://localhost:3000/auth/callback";

export const appOrigin = new URL(redirectUri).origin;

// `value` as an in-app path, or null when it is not one.
export function parseReturnTo(value: string | null): string | null {
  return value?.startsWith("/") ? sameOriginPath(value, appOrigin) : null;
}
