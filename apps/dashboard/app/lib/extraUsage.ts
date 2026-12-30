import type { api } from "@broods/convex/_generated/api";
import { EXTRA_USAGE_MIN_CHARGE_CENTS } from "@broods/convex/model/extraUsage";
import type { FunctionReturnType } from "convex/server";
import { type BudgetUsage, formatDay, formatPercent } from "./allowance";

const THINGS: Record<Resource, string> = {
  sandboxHours: "sandbox time",
  hostedMcpHours: "hosted MCP time",
  storageGb: "storage",
  egressGb: "egress",
};

const PRICE_UNITS: Record<Resource, string> = {
  sandboxHours: "/h",
  hostedMcpHours: "/h",
  storageGb: "/GB/mo",
  egressGb: "/GB",
};

const CHARGED: ReadonlySet<string> = new Set(["pending", "invoiced", "paid"]);

export type ExtraUsage = NonNullable<
  FunctionReturnType<typeof api.account.budget.extraUsageForActiveOrg>
>;

type Resource = keyof ExtraUsage["cents"];

export interface ExtraNotice {
  tone: "warning" | "destructive" | "info";
  text: string;
  /** Grey text at the notice's right end. */
  detail?: string;
  payInvoice?: true;
}

export interface ExtraRow {
  label: string;
  /** Grey text after the label: when it is charged, or why it is not. */
  note: string;
  amount: string;
}

interface Viewer {
  isOwner: boolean;
  ownerName: string;
}

/** Money as the Billing statement writes it: whole cents, always two decimals. */
export function euros(cents: number): string {
  return `€${(cents / 100).toFixed(2)}`;
}

/** Percent used while extra usage is on or paused, where it can pass 1,000. The comma is
 * fixed: a Dutch or German browser would print "2.207%", which reads like two percent. */
export function extraPercent(percent: number): string {
  return `${Math.round(percent).toLocaleString("en-US")}%`;
}

/** One metered resource's extra cost this month, or a dash when it has none. */
export function extraCost(resource: Resource, extra: ExtraUsage): string {
  return extra.cents[resource] > 0 ? euros(extra.cents[resource]) : "–";
}

/** The price of one unit past the included amount, as the plan and usage tables show it. */
export function extraPrice(
  resource: Resource,
  ratesEur: ExtraUsage["ratesEur"],
): string {
  return `${euros(ratesEur[resource] * 100)}${PRICE_UNITS[resource]}`;
}

/** The Billing notice while extra usage is on or paused; null leaves today's notices. */
export function extraUsageNotice(
  extra: ExtraUsage,
  budget: Pick<BudgetUsage, "level" | "usedPercent" | "shares">,
  viewer: Viewer,
): ExtraNotice | null {
  if (extra.state === "off") return null;
  if (extra.state === "paused") {
    const [oldest] = extra.unpaid;

    return viewer.isOwner
      ? {
          tone: "destructive",
          text: `Extra usage payment${oldest ? ` for ${monthName(oldest.month)}` : ""} failed. Runs past the included amounts are stopped until the open invoice is paid.`,
          payInvoice: true,
        }
      : {
          tone: "destructive",
          text: `Extra usage payment failed. Runs past the included amounts are stopped until ${viewer.ownerName} pays the open invoice.`,
        };
  }
  if (budget.level === "warning") {
    return {
      tone: "warning",
      text: `${formatPercent(budget.usedPercent ?? 0)} of included usage used.`,
      detail: extra.charged
        ? "Past 100%, extra usage is charged"
        : `Past 100%, extra usage is free until ${firstDay(extra)}`,
    };
  }
  if (budget.level !== "exhausted") return null;
  const over = (Object.keys(THINGS) as Resource[]).filter(
    (resource): boolean => budget.shares[resource] >= 100,
  );
  const [only] = over;
  const text = `Over the included ${over.length === 1 && only ? THINGS[only] : "usage"}. Agents keep running.`;
  if (!viewer.isOwner) return { tone: "info", text: text };
  if (!extra.charged) {
    return {
      tone: "info",
      text: text,
      detail: `Free until ${firstDay(extra)}`,
    };
  }
  const { charged, unbilled } = amounts(extra);
  const [first] = charged;
  const rest = `${euros(unbilled)} extra`;

  return {
    tone: "info",
    text: text,
    detail:
      charged.length === 0 || !first
        ? `${rest} · ${restNote(extra, unbilled)}`
        : charged.length === 1
          ? `${rest} · ${euros(first.cents)} charged ${day(first.day)}`
          : `${rest} · ${euros(sum(charged))} charged so far`,
  };
}

/** The usage table's closing rows: unpaid months first, then this month. */
export function extraUsageRows(extra: ExtraUsage, month: string): ExtraRow[] {
  if (extra.state === "off") return [];
  const failed = extra.unpaid.map((unpaid) => ({
    label: `Extra usage in ${monthName(unpaid.month)}`,
    note: "payment failed",
    amount: euros(unpaid.cents),
  }));
  const label = `Extra usage so far in ${monthName(month)}`;
  if (!extra.charged) {
    return Object.values(extra.quantities).some((amount): boolean => amount > 0)
      ? [
          ...failed,
          {
            label: label,
            note: `free until ${firstDay(extra)}`,
            amount: "€0.00",
          },
        ]
      : failed;
  }
  const { charged, total, unbilled } = amounts(extra);
  const [first] = charged;
  if (charged.length === 0 || !first) {
    // With every cent so far either failed or nothing, the failed rows say it all.
    return unbilled === 0 && (total === 0 || extra.charges.length > 0)
      ? failed
      : [
          ...failed,
          {
            label: label,
            note: restNote(extra, unbilled),
            amount: euros(unbilled),
          },
        ];
  }
  const paid =
    charged.length === 1
      ? `${euros(first.cents)} charged ${day(first.day)}`
      : `${euros(sum(charged))} charged`;

  const rest =
    unbilled === 0
      ? ""
      : unbilled >= extra.earlyChargeCents
        ? ", the rest within the hour"
        : unbilled >= EXTRA_USAGE_MIN_CHARGE_CENTS
          ? `, the rest on ${day(extra.closesOn)}`
          : `, the rest ${restNote(extra, unbilled)}`;

  return [
    ...failed,
    {
      label: label,
      note: `${paid}${rest}`,
      amount: euros(sum(charged) + unbilled),
    },
  ];
}

/** The month's long name, for a `2027-01` month key. */
export function monthName(month: string): string {
  return new Date(`${month}-01`).toLocaleDateString([], {
    month: "long",
    timeZone: "UTC",
  });
}

// A void or failed charge is not charged, and its amount is never billed again either.
function amounts(extra: ExtraUsage): {
  charged: ExtraUsage["charges"];
  total: number;
  unbilled: number;
} {
  const total = sum(
    Object.values(extra.cents).map((cents) => ({ cents: cents })),
  );

  return {
    charged: extra.charges.filter((charge): boolean =>
      CHARGED.has(charge.status),
    ),
    total: total,
    unbilled: Math.max(0, total - sum(extra.charges)),
  };
}

function day(isoDay: string): string {
  return formatDay(Date.parse(isoDay));
}

function firstDay(extra: ExtraUsage): string {
  return extra.firstMonth ? day(`${extra.firstMonth}-01`) : "it starts";
}

// From the early charge amount on, the hourly check charges it before the month closes.
function restNote(extra: ExtraUsage, unbilled: number): string {
  if (unbilled >= extra.earlyChargeCents) return "charged within the hour";

  return unbilled >= EXTRA_USAGE_MIN_CHARGE_CENTS
    ? `charged ${day(extra.closesOn)}`
    : `under ${euros(EXTRA_USAGE_MIN_CHARGE_CENTS)} is not charged`;
}

function sum(charges: ReadonlyArray<{ cents: number }>): number {
  return charges.reduce((total, charge) => total + charge.cents, 0);
}
