const FIRST_RETRY_MS = 500;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RETRY_MS = 15_000;

/**
 * A fresh Convex token, or null once the server says the session is over. Anything else, a
 * laptop waking up or a restarting server, is retried: Convex signs the tab out on null.
 *
 * A route, not authkit's hooks: those call server actions, whose ids change on every build, so
 * they fail in a tab older than the last deploy.
 */
export async function renewToken(): Promise<string | null> {
  for (let wait = FIRST_RETRY_MS; ; wait = Math.min(wait * 2, MAX_RETRY_MS)) {
    try {
      const response = await fetch("/auth/session", {
        cache: "no-store",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.ok) {
        const { token }: { token: string | null } = await response.json();

        return token;
      }
    } catch (error) {
      console.warn("Failed to renew the session token, retrying:", error);
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}
