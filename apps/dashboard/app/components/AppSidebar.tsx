"use client";

import { useShortcut } from "@/app/components/ShortcutProvider";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useSidebar,
} from "@/app/components/ui/sidebar";
import { UserMenu } from "@/app/components/UserMenu";
import { useHydrated } from "@/app/hooks/useHydrated";
import { useRouteIntent } from "@/app/hooks/useRouteIntent";
import {
  ACCOUNT_NAV_ITEMS,
  activeNavItem,
  NAV_ITEMS,
  type NavItem,
  navHref,
  pickTab,
  stepNavItem,
  tabHref,
} from "@/app/lib/navigation";
import { cn } from "@/app/lib/utils";
import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { useParams, usePathname, useSearchParams } from "next/navigation";
import { useEffect } from "react";

export function AppSidebar(): React.JSX.Element {
  const params = useParams<{ projectId?: string }>();
  const pathname = usePathname();
  const { handlers, navigate } = useRouteIntent();
  const searchParams = useSearchParams();
  const { setOpenMobile, toggleSidebar } = useSidebar();
  const hydrated = useHydrated();
  const projectId = params.projectId;
  const items = projectId ? NAV_ITEMS : ACCOUNT_NAV_ITEMS;
  const base = projectId ? `/${projectId}` : "";
  const active = activeNavItem(items, pathname, base);
  const activeTab =
    active.tabs.length > 0
      ? pickTab(active.tabs, searchParams.get("tab"))
      : null;
  const stageParam = searchParams.get("stage");

  // The URL's own `?stage=`, not the derived default, so hrefs are stable from first render.
  const itemHref = (item: NavItem): string =>
    projectId ? navHref(projectId, item.segment, stageParam) : item.segment;

  useShortcut("nav.prev", () =>
    navigate(itemHref(stepNavItem(items, active, -1))),
  );
  useShortcut("nav.next", () =>
    navigate(itemHref(stepNavItem(items, active, 1))),
  );
  useShortcut("sidebar.toggle", toggleSidebar);

  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- router: close the phone sheet
  useEffect(() => {
    setOpenMobile(false);
  }, [pathname, searchParams, setOpenMobile]);

  return (
    <Sidebar
      variant="inset"
      collapsible="icon"
      className="top-(--header-height) h-auto"
      data-hydrated={hydrated ? "true" : undefined}
    >
      <SidebarContent>
        <nav aria-label="Pages">
          <SidebarGroup>
            <SidebarMenu>
              {items.map((item) => {
                const isActive = item === active;

                return (
                  <SidebarMenuItem key={item.segment}>
                    <SidebarMenuButton
                      isActive={isActive && item.tabs.length === 0}
                      // Prefetch on intent: viewport prefetch loaded every route after a cold load.
                      render={
                        <Link
                          href={itemHref(item)}
                          aria-current={
                            isActive
                              ? item.tabs.length > 0
                                ? "true"
                                : "page"
                              : undefined
                          }
                          prefetch={false}
                          {...handlers(itemHref(item), isActive)}
                          draggable={false}
                        />
                      }
                    >
                      <item.icon />
                      <span>{item.label}</span>
                      {item.tabs.length > 0 && (
                        <ChevronRight
                          className={cn(
                            "ml-auto transition-transform",
                            isActive && "rotate-90",
                          )}
                        />
                      )}
                    </SidebarMenuButton>
                    {isActive && activeTab && (
                      <SidebarMenuSub>
                        {item.tabs.map((tab) => {
                          const href = tabHref(
                            `${base}${item.segment}`,
                            tab.id,
                            searchParams.toString(),
                          );

                          return (
                            <SidebarMenuSubItem key={tab.id}>
                              <SidebarMenuSubButton
                                isActive={tab.id === activeTab.id}
                                variant={tab.danger ? "destructive" : "default"}
                                render={
                                  <Link
                                    href={href}
                                    aria-current={
                                      tab.id === activeTab.id
                                        ? "page"
                                        : undefined
                                    }
                                    prefetch={false}
                                    {...handlers(href, tab.id === activeTab.id)}
                                    draggable={false}
                                  />
                                }
                              >
                                <span>{tab.label}</span>
                              </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                          );
                        })}
                      </SidebarMenuSub>
                    )}
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarGroup>
        </nav>
      </SidebarContent>
      <SidebarFooter>
        <UserMenu />
      </SidebarFooter>
    </Sidebar>
  );
}
