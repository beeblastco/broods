"use client";

import {
  AuthKitProvider,
  useAuth as useAuthKit,
} from "@workos-inc/authkit-nextjs/components";
import type { ComponentProps, ReactNode } from "react";
import { createContext, useCallback, useContext, useMemo } from "react";
import { renewToken } from "@/app/lib/renewToken";

export interface SessionUser {
  email: string;
  firstName: string | null;
  id: string;
  lastName: string | null;
  profilePictureUrl: string | null;
}

// Shaped so `ConvexProviderWithAuth` takes `useSession` as its `useAuth` directly.
interface Session {
  fetchAccessToken: (options: {
    forceRefreshToken: boolean;
  }) => Promise<string | null>;
  isAuthenticated: boolean;
  isLoading: boolean;
  /** Signed in with an install's admin key, so there is no plan to show or upgrade. */
  selfHosted: boolean;
  signOut: () => void;
  user: SessionUser | null;
}

export type InitialSession =
  | {
      initialAuth: ComponentProps<typeof AuthKitProvider>["initialAuth"];
      kind: "workos";
    }
  | {
      kind: "selfHost";
      session: { token: string; user: SessionUser } | null;
    };

const SessionContext = createContext<Session | null>(null);

export function SessionProvider({
  children,
  initial,
}: {
  children: ReactNode;
  initial: InitialSession;
}): React.JSX.Element {
  if (initial.kind === "selfHost") {
    return (
      <SelfHostSession session={initial.session}>{children}</SelfHostSession>
    );
  }

  return (
    <AuthKitProvider
      initialAuth={initial.initialAuth}
      onSessionExpired={reloadIfSignedOut}
    >
      <WorkOSSession>{children}</WorkOSSession>
    </AuthKitProvider>
  );
}

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useSession needs a SessionProvider");

  return session;
}

// The layout's short-lived token lets Convex authenticate with no round trip.
function SelfHostSession({
  children,
  session,
}: {
  children: ReactNode;
  session: { token: string; user: SessionUser } | null;
}): React.JSX.Element {
  const value = useMemo(
    (): Session => ({
      fetchAccessToken: async ({
        forceRefreshToken,
      }): Promise<string | null> => {
        if (!session) return null;

        return forceRefreshToken ? await renewToken() : session.token;
      },
      isAuthenticated: session !== null,
      isLoading: false,
      selfHosted: true,
      signOut: (): void => void signOutSelfHost(),
      user: session?.user ?? null,
    }),
    [session],
  );

  return (
    <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
  );
}

// A full page load after the cookie is gone, so no signed-in state survives.
async function signOutSelfHost(): Promise<void> {
  await fetch("/auth/session", { method: "DELETE" });
  window.location.assign("/auth/key");
}

function WorkOSSession({
  children,
}: {
  children: ReactNode;
}): React.JSX.Element {
  const { loading, user } = useAuthKit();
  const fetchAccessToken = useCallback(
    async ({
      forceRefreshToken,
    }: {
      forceRefreshToken: boolean;
    }): Promise<string | null> => {
      if (!user) return null;

      return forceRefreshToken ? await renewToken() : takeEagerToken();
    },
    [user],
  );
  const value = useMemo(
    (): Session => ({
      fetchAccessToken: fetchAccessToken,
      isAuthenticated: !!user,
      isLoading: loading ?? false,
      selfHosted: false,
      signOut: (): void => window.location.assign("/auth/sign-out"),
      user: user,
    }),
    [fetchAccessToken, loading, user],
  );

  return (
    <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
  );
}

// The proxy's `eagerAuth` cookie, read once: it holds the token this document was served with.
function takeEagerToken(): string | null {
  const token = /(?:^|; )workos-access-token=([^;]+)/.exec(document.cookie);
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `workos-access-token=; SameSite=Lax; Max-Age=0${secure}`;

  return token ? token[1] : null;
}

// Authkit calls this when its check on tab focus gets no answer: signed out elsewhere, or only
// offline, where a reload would replace the page with the browser's error.
function reloadIfSignedOut(): void {
  void renewToken().then((token): void => {
    if (token === null) window.location.reload();
  });
}
