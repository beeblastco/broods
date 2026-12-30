"use client";

import { Button } from "@/app/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/app/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/app/components/ui/dropdown-menu";
import { useTimeoutFlag } from "@/app/hooks/useTimeoutFlag";
import type { SortDir } from "@/app/lib/tableState";
import { fadeBelow } from "@/app/lib/fadeBelow";
import { cn } from "@/app/lib/utils";
import { ArrowDown, ArrowUp, Copy } from "lucide-react";
import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

const COPY_NOTICE_MS = 2500;
const COPY_REFUSED = "The browser refused the copy";

type CopyOutcome = "copied" | "failed";

const CopyNoticeContext = createContext<
  ((outcome: CopyOutcome) => void) | null
>(null);

interface FilterValue {
  value: string;
  label: ReactNode;
}

export interface HeadSort {
  dir: SortDir | null;
  onSort: (dir: SortDir) => void;
  words?: [string, string];
}

export interface HeadFilter {
  field: string;
  values: FilterValue[];
  active: string[];
  onToggle: (value: string) => void;
  onClear: () => void;
}

export function DataTable({
  className,
  ...props
}: ComponentProps<"table">): React.JSX.Element {
  return (
    <table
      className={cn(
        "w-full border-separate border-spacing-0 text-sm whitespace-nowrap",
        className,
      )}
      {...props}
    />
  );
}

export function DataTableHead({
  align = "left",
  sort,
  filter,
  className,
  children,
  ...props
}: ComponentProps<"th"> & {
  align?: "left" | "right";
  sort?: HeadSort;
  filter?: HeadFilter;
}): React.JSX.Element {
  const button = sort !== undefined || filter !== undefined;
  const dir = sort?.dir ?? null;

  return (
    <th
      scope="col"
      aria-sort={
        dir === "asc" ? "ascending" : dir === "desc" ? "descending" : undefined
      }
      className={cn(
        "h-9 font-medium",
        button ? "px-1 py-0" : "px-3 py-0",
        align === "right" ? "text-right" : "text-left",
        className,
      )}
      {...props}
    >
      {filter ? (
        <HeadMenu sort={sort} filter={filter} align={align}>
          {children}
        </HeadMenu>
      ) : sort ? (
        <SortButton sort={sort}>{children}</SortButton>
      ) : (
        children
      )}
    </th>
  );
}

function SortButton({
  sort,
  children,
}: {
  sort: HeadSort;
  children: ReactNode;
}): React.JSX.Element {
  const sorted = sort.dir ?? null;

  return (
    <Button
      variant="ghost"
      size="xs"
      tone={sorted !== null ? "default" : "muted"}
      className="cursor-pointer font-medium"
      onClick={() => sort.onSort(sorted === "asc" ? "desc" : "asc")}
    >
      {children}
      <span className="contents">
        {sorted === "asc" && <ArrowUp className="size-3" />}
        {sorted === "desc" && <ArrowDown className="size-3" />}
      </span>
    </Button>
  );
}

function HeadMenu({
  sort,
  filter,
  align,
  children,
}: {
  sort?: HeadSort;
  filter?: HeadFilter;
  align: "left" | "right";
  children: ReactNode;
}): React.JSX.Element {
  const sorted = sort?.dir ?? null;
  const emphasized = sorted !== null || (filter?.active.length ?? 0) > 0;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="xs"
            tone={emphasized ? "default" : "muted"}
            className="cursor-pointer font-medium"
          />
        }
      >
        {children}
        {sorted === "asc" && <ArrowUp className="size-3" />}
        {sorted === "desc" && <ArrowDown className="size-3" />}
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align === "right" ? "end" : "start"}>
        {sort && (
          <>
            <DropdownMenuItem
              data-active={sorted === "asc"}
              onClick={() => sort.onSort("asc")}
            >
              <ArrowUp />
              {sort.words?.[0] ?? "Sort A to Z"}
            </DropdownMenuItem>
            <DropdownMenuItem
              data-active={sorted === "desc"}
              onClick={() => sort.onSort("desc")}
            >
              <ArrowDown />
              {sort.words?.[1] ?? "Sort Z to A"}
            </DropdownMenuItem>
          </>
        )}
        {sort && filter && <DropdownMenuSeparator />}
        {filter && (
          <FilterItems filter={filter} label={`Filter by ${filter.field}`} />
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function DataTableHeader({
  className,
  ...props
}: ComponentProps<"thead">): React.JSX.Element {
  return (
    <thead
      ref={fadeBelow}
      className={cn(
        "sticky top-0 z-10 bg-card/95 text-muted-foreground [&_th]:border-b [&_th]:border-border",
        className,
      )}
      {...props}
    />
  );
}

export function DataTableBody({
  className,
  ...props
}: ComponentProps<"tbody">): React.JSX.Element {
  return (
    <tbody
      className={cn("[&_tr:last-child>td]:border-0", className)}
      {...props}
    />
  );
}

// A row with `onClick` opens its detail: the first cell gets a row-wide button for the keyboard,
// named by that cell. Pointer clicks pass through it to the row and the controls in other cells.
export function DataTableRow({
  selected = false,
  className,
  onClick,
  menu,
  children,
  ...props
}: ComponentProps<"tr"> & {
  selected?: boolean;
  menu?: ReactNode;
}): React.JSX.Element {
  const fallbackId = useId();
  const [first, ...rest] = Children.toArray(children);
  const hasFirstCell = isValidElement<ComponentProps<"td">>(first);
  const pickable = onClick !== undefined && hasFirstCell;
  const menuOnly = !pickable && menu !== undefined && hasFirstCell;
  const nameId =
    pickable || menuOnly ? (first.props.id ?? fallbackId) : fallbackId;
  const row = (
    <tr
      onClick={onClick}
      className={cn(
        "transition-colors [&>td]:border-b [&>td]:border-border/40",
        (onClick || menuOnly) && "relative",
        onClick && "cursor-pointer",
        menu && "data-popup-open:bg-accent/20",
        selected ? "bg-accent/30" : onClick && "hover:bg-accent/20",
        className,
      )}
      {...props}
    >
      {pickable ? (
        <>
          {cloneElement(first, {
            id: nameId,
            children: (
              <>
                <button
                  type="button"
                  aria-labelledby={nameId}
                  aria-expanded={selected}
                  onKeyDown={menu ? handleContextMenuKey : undefined}
                  className="pointer-events-none absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                />
                {first.props.children}
              </>
            ),
          })}
          {rest}
        </>
      ) : menuOnly ? (
        <>
          {cloneElement(first, {
            id: nameId,
            children: (
              <>
                <button
                  type="button"
                  aria-labelledby={nameId}
                  aria-haspopup="menu"
                  onClick={(event) => openRowContextMenu(event.currentTarget)}
                  onKeyDown={handleContextMenuKey}
                  className="pointer-events-none absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                />
                {first.props.children}
              </>
            ),
          })}
          {rest}
        </>
      ) : (
        children
      )}
    </tr>
  );

  if (!menu) return row;

  return <RowContextMenu row={row} menu={menu} />;
}

export function RowContextMenu({
  row,
  menu,
}: {
  row: ReactElement;
  menu: ReactNode;
}): React.JSX.Element {
  const rowRef = useRef<HTMLTableRowElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const [noticeWrite, setNoticeWrite] = useState<{
    outcome: CopyOutcome;
    top: number;
    right: number;
  } | null>(null);
  const notice = useTimeoutFlag(noticeWrite, COPY_NOTICE_MS);
  const reportCopy = (outcome: CopyOutcome): void => {
    const rect = rowRef.current?.getBoundingClientRect();
    const top = rect
      ? Math.max(
          8,
          Math.min(window.innerHeight - 40, rect.top + rect.height / 2),
        )
      : window.innerHeight - 32;
    const right = rect ? Math.max(12, window.innerWidth - rect.right + 12) : 16;
    setNoticeWrite({ outcome: outcome, top: top, right: right });
  };

  return (
    <CopyNoticeContext.Provider value={reportCopy}>
      <ContextMenu
        onOpenChange={(open) => {
          if (open) {
            const active = document.activeElement;
            openerRef.current =
              active instanceof HTMLElement && active !== document.body
                ? active
                : null;
          }
        }}
      >
        <ContextMenuTrigger ref={rowRef} render={row} />
        <ContextMenuContent
          ref={popupRef}
          className="min-w-44"
          finalFocus={() => {
            const active = document.activeElement;
            const stayedInMenu =
              !active ||
              active === document.body ||
              popupRef.current?.contains(active);
            if (!stayedInMenu) return false;

            return openerRef.current?.isConnected ? openerRef.current : false;
          }}
        >
          {menu}
        </ContextMenuContent>
      </ContextMenu>
      {notice?.outcome === "copied" &&
        createPortal(
          <output className="sr-only">Copied</output>,
          document.body,
        )}
      {notice?.outcome === "failed" &&
        createPortal(
          <p
            role="alert"
            style={{
              "--notice-top": `${notice.top}px`,
              "--notice-right": `${notice.right}px`,
            }}
            className="fixed top-(--notice-top) right-(--notice-right) z-50 -translate-y-1/2 rounded-md border border-border bg-popover px-3 py-1.5 text-sm text-destructive shadow-md"
          >
            {COPY_REFUSED}
          </p>,
          document.body,
        )}
    </CopyNoticeContext.Provider>
  );
}

export function DataTableCopyItem({
  value,
  label,
}: {
  value: string;
  label: string;
}): React.JSX.Element {
  const reportCopy = useContext(CopyNoticeContext);

  return (
    <ContextMenuItem
      className="cursor-pointer"
      onClick={() => {
        if (!window.isSecureContext || !navigator.clipboard) {
          reportCopy?.("failed");

          return;
        }
        void navigator.clipboard.writeText(value).then(
          () => reportCopy?.("copied"),
          () => reportCopy?.("failed"),
        );
      }}
    >
      <Copy />
      {label}
    </ContextMenuItem>
  );
}

function handleContextMenuKey(event: KeyboardEvent<HTMLButtonElement>): void {
  if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) {
    return;
  }
  event.preventDefault();
  openRowContextMenu(event.currentTarget);
}

function openRowContextMenu(target: HTMLElement): void {
  const row = target.closest("tr") ?? target;
  const rect = row.getBoundingClientRect();
  row.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: rect.left + 24,
      clientY: rect.top + rect.height / 2,
    }),
  );
}

export function DataTableCell({
  align = "left",
  muted = false,
  className,
  ...props
}: ComponentProps<"td"> & {
  align?: "left" | "right";
  muted?: boolean;
}): React.JSX.Element {
  return (
    <td
      className={cn(
        "px-3 py-2 align-middle",
        align === "right" && "text-right",
        muted && "text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function DataTableSub({
  className,
  ...props
}: ComponentProps<"div">): React.JSX.Element {
  return (
    <div
      className={cn("truncate text-xs text-muted-foreground", className)}
      {...props}
    />
  );
}

export function FilterItems({
  filter,
  label,
}: {
  filter: HeadFilter;
  label: string;
}): React.JSX.Element {
  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuLabel variant="muted">{label}</DropdownMenuLabel>
        {filter.values.map((entry) => (
          <DropdownMenuCheckboxItem
            key={entry.value}
            checked={filter.active.includes(entry.value)}
            onCheckedChange={() => filter.onToggle(entry.value)}
            closeOnClick={false}
          >
            {entry.label}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuGroup>
      {filter.active.length > 0 && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={filter.onClear}>
            Clear filter
          </DropdownMenuItem>
        </>
      )}
    </>
  );
}
