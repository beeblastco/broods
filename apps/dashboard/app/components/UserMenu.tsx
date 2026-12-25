"use client";

import { RevealValue } from "@/app/components/RevealValue";
import { Private } from "@/app/components/Private";
import { useSignedIn } from "@/app/hooks/useSignedIn";
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@/app/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/app/components/ui/dropdown-menu";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/app/components/ui/sidebar";
import { FULL_ROUTE_PREFETCH } from "@/app/lib/prefetch";
import { DEFAULT_PLAN, isMaxPlan, PLAN_CONFIGS } from "@/app/lib/pricing";
import { api } from "@broods/convex/_generated/api";
import { useSession } from "@/app/lib/session";
import { useConvexAuth, useQuery } from "convex/react";
import {
  ArrowUpRight,
  Building2,
  ChevronsUpDown,
  CircleHelp,
  FileText,
  LogOut,
  Monitor,
  Moon,
  ScrollText,
  Settings,
  Shield,
  Sparkles,
  Sun,
  type LucideIcon,
} from "lucide-react";
import { useTheme } from "next-themes";
import { useParams, useRouter } from "next/navigation";
import { analytics } from "@/app/lib/analytics";
import { useCallback } from "react";

const THEMES: ReadonlyArray<{
  value: "dark" | "light" | "system";
  icon: LucideIcon;
  label: string;
}> = [
  { value: "light", icon: Sun, label: "Light" },
  { value: "dark", icon: Moon, label: "Dark" },
  { value: "system", icon: Monitor, label: "System" },
];

const DOC_LINKS: ReadonlyArray<{
  href: string;
  icon: LucideIcon;
  label: string;
}> = [
  { href: "https://docs.broods.app/", icon: FileText, label: "Docs" },
  {
    href: "https://docs.broods.app/terms",
    icon: ScrollText,
    label: "Terms of service",
  },
  {
    href: "https://docs.broods.app/privacy",
    icon: Shield,
    label: "Privacy policy",
  },
  {
    href: "https://docs.broods.app/support",
    icon: CircleHelp,
    label: "Support",
  },
];

export function UserMenu(): React.JSX.Element | null {
  const { isLoading, isAuthenticated } = useConvexAuth();
  const { selfHosted, signOut, user } = useSession();
  const { theme, resolvedTheme, setTheme } = useTheme();
  const router = useRouter();
  const params = useParams<{ projectId?: string }>();
  const signedIn = useSignedIn();
  const activeOrg = useQuery(
    api.dashboardReads.activeOrg,
    signedIn ? {} : "skip",
  );
  const currentUser = useQuery(api.user.getCurrent, signedIn ? {} : "skip");
  const warmAccountRoutes = useCallback(
    (open: boolean) => {
      if (!open) return;

      router.prefetch("/settings/account", FULL_ROUTE_PREFETCH);
      router.prefetch("/settings/org", FULL_ROUTE_PREFETCH);
    },
    [router],
  );

  if (!isLoading && !isAuthenticated) {
    return null;
  }

  const firstName = user?.firstName ?? "";
  const lastName = user?.lastName ?? "";
  // Blank until the saved name loads, so the WorkOS name never swaps under the reader.
  const displayName =
    currentUser === undefined
      ? ""
      : currentUser?.name || `${firstName} ${lastName}`.trim() || "User";
  const email = user?.email ?? null;
  const name = displayName === email ? "User" : displayName;
  const picture = user?.profilePictureUrl ?? null;
  const initials = name
    .split(" ")
    .filter(Boolean)
    .map((s: string) => s[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();
  const plan = activeOrg?.plan ?? DEFAULT_PLAN;
  const ThemeIcon = resolvedTheme === "dark" ? Moon : Sun;
  const upgradeHref =
    params.projectId && !selfHosted && !isMaxPlan(plan)
      ? `/${params.projectId}/dashboard?tab=billing`
      : null;

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu onOpenChange={warmAccountRoutes}>
          <DropdownMenuTrigger
            disabled={isLoading}
            render={<SidebarMenuButton size="lg" />}
          >
            <Avatar data-private="">
              {picture && <AvatarImage src={picture} alt={name} />}
              <AvatarFallback>{isLoading ? "…" : initials}</AvatarFallback>
            </Avatar>
            <div className="grid flex-1 text-left text-sm leading-tight">
              <span className="truncate font-medium" data-private="">
                {/* Holds the line's height until the name loads. */}
                {name || "\u00a0"}
              </span>
              <span className="truncate text-sm text-muted-foreground">
                {selfHosted
                  ? "Self-hosted"
                  : `${PLAN_CONFIGS[plan].label} plan`}
              </span>
            </div>
            <ChevronsUpDown className="ml-auto size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side="top"
            align="start"
            sideOffset={4}
            className="w-(--anchor-width) min-w-56"
          >
            <DropdownMenuGroup>
              <DropdownMenuLabel className="font-normal">
                <div className="flex flex-col gap-1">
                  <p className="text-sm font-medium leading-none">
                    <Private>{name}</Private>
                  </p>
                  {email && (
                    <p className="text-sm leading-none text-muted-foreground">
                      <RevealValue
                        key={email}
                        label="email"
                        load={async (): Promise<string> => email}
                      />
                    </p>
                  )}
                </div>
              </DropdownMenuLabel>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            {upgradeHref && (
              <>
                <DropdownMenuItem
                  className="cursor-pointer"
                  onClick={() => router.push(upgradeHref)}
                >
                  <Sparkles />
                  Upgrade to Pro
                </DropdownMenuItem>
                <DropdownMenuSeparator />
              </>
            )}
            <DropdownMenuGroup>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <ThemeIcon />
                  Theme
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  <DropdownMenuRadioGroup value={theme}>
                    {THEMES.map((item) => (
                      <DropdownMenuRadioItem
                        key={item.value}
                        value={item.value}
                        onClick={() => setTheme(item.value)}
                      >
                        <item.icon />
                        {item.label}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuItem
                className="cursor-pointer"
                onClick={() => router.push("/settings/account")}
              >
                <Settings />
                Account settings
              </DropdownMenuItem>
              <DropdownMenuItem
                className="cursor-pointer"
                onClick={() => router.push("/settings/org")}
              >
                <Building2 />
                Organization
              </DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              {DOC_LINKS.map((link) => (
                <DropdownMenuItem
                  key={link.href}
                  className="cursor-pointer"
                  render={
                    <a
                      href={link.href}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <link.icon />
                      {link.label}
                      <ArrowUpRight className="ml-auto" />
                    </a>
                  }
                />
              ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              className="cursor-pointer"
              onClick={() => {
                void analytics.then((posthog): void => {
                  posthog.reset();
                });
                signOut();
              }}
            >
              <LogOut />
              Sign out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
