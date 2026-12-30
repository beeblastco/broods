"use client";

import { ConfirmDialog } from "@/app/components/ConfirmDialog";
import { Section } from "@/app/components/Section";
import { Badge } from "@/app/components/ui/badge";
import { Button } from "@/app/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/app/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/app/components/ui/table";
import { type OrgSeats, useOrgSeats } from "@/app/hooks/useOrgSeats";
import { useSubmit } from "@/app/hooks/useSubmit";
import {
  ALLOWANCE_ROWS,
  type AllowanceRow,
  BUDGET_LEVEL_TEXT,
  billingReset,
  type BudgetUsage,
  formatAmount,
  formatDay,
  formatPercent,
  poolNote,
} from "@/app/lib/allowance";
import { toErrorMessage } from "@/app/lib/errors";
import {
  type ExtraRow,
  type ExtraUsage,
  extraCost,
  extraPercent,
  extraPrice,
  extraUsageNotice,
  extraUsageRows,
  euros,
  monthName,
} from "@/app/lib/extraUsage";
import { tabHref } from "@/app/lib/navigation";
import type { PlanTier } from "@/app/lib/pricing";
import {
  DEFAULT_PLAN,
  isMaxPlan,
  perMonth,
  PLAN_CONFIGS,
  PLANS,
  seatCount,
} from "@/app/lib/pricing";
import { cn } from "@/app/lib/utils";
import { api } from "@broods/convex/_generated/api";
import { clientErrorData } from "@broods/convex/model/clientError";
import {
  PRO_INCLUDED_DEVELOPER_SEATS,
  proQuantity,
  UNIT_PRICE_EUR,
} from "@broods/convex/model/orgBilling";
import {
  BUDGET_WARNING_RATIO,
  capsReached,
  PLAN_LIMITS,
} from "@broods/convex/model/planLimits";
import { useAction, useQuery } from "convex/react";
import { ArrowRight, ArrowUpRight, Plus } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { ResourceLabel, SplitBar } from "./AllowanceUsage";

const PAYMENT_DUE_STATUSES: ReadonlySet<string | null> = new Set([
  "past_due",
  "unpaid",
  "incomplete",
]);

// The resources a plan caps: every allowance row but ingress, which is free.
const METERED_ROWS: MeteredRow[] = ALLOWANCE_ROWS.flatMap((row) =>
  row.share === null ? [] : [{ ...row, share: row.share }],
);

const LIMIT_ROWS: LimitRow[] = [
  ...METERED_ROWS.map(({ key, label, unit, share, color, help }) => ({
    key: key,
    label: label,
    color: color,
    help: help,
    extra: share,
    limit: (plan: PlanTier) => PLAN_LIMITS[plan].caps[share],
    format: (limit: number) => formatAmount(limit, unit),
  })),
  {
    key: "runsPerMinute",
    label: "Runs per minute",
    limit: (plan) => PLAN_LIMITS[plan].runsPerMinute,
  },
  {
    key: "maxScheduledJobs",
    label: "Scheduled jobs",
    help: "Per organization. Paused jobs count too.",
    limit: (plan) => PLAN_LIMITS[plan].maxScheduledJobs,
    format: (limit) =>
      Number.isFinite(limit) ? limit.toLocaleString() : "No limit",
  },
  {
    key: "maxOwnedOrgs",
    label: "Organizations you own",
    limit: (plan) => PLAN_LIMITS[plan].maxOwnedOrgs,
  },
  {
    key: "developerSeats",
    label: "Developer seats",
    help: `Shared across every organization you own. Extra seats are ${perMonth(1)} each.`,
    limit: (plan) => (isMaxPlan(plan) ? PRO_INCLUDED_DEVELOPER_SEATS : 0),
    format: (limit) => (limit === 0 ? "None" : `${limit} included`),
  },
];

interface LimitRow extends Pick<AllowanceRow, "label" | "help"> {
  key: string;
  color?: string;
  // The metered resource whose use past the limit is charged on Pro.
  extra?: keyof ExtraUsage["ratesEur"];
  limit: (plan: PlanTier) => number;
  format?: (limit: number) => string;
}

interface MeteredRow extends AllowanceRow {
  share: keyof ExtraUsage["ratesEur"];
}

interface Notice {
  tone: "warning" | "destructive" | "info";
  text: string;
  // Grey text at the right end.
  detail?: string;
  action?: "upgrade" | "portal" | "invoice";
  actionLabel?: string;
}

interface Props {
  // The page that hosts the billing and usage tabs, e.g. /settings/org.
  basePath: string;
}

// Checkout returns with success=true before Stripe's webhook updates the plan.
const ACTIVATING_NOTICE: Notice = {
  tone: "info",
  text: "Payment received. Activating Pro…",
};

export function BillingPanel({ basePath }: Props): React.JSX.Element {
  const [checkoutLoading, setCheckoutLoading] = useState(false);
  const [portalLoading, setPortalLoading] = useState(false);
  const [invoiceLoading, setInvoiceLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const searchParams = useSearchParams();

  const seats = useOrgSeats();
  const budget = useQuery(api.account.budget.getForActiveOrg, {});
  const extra = useQuery(api.account.budget.extraUsageForActiveOrg, {});
  const extraUsageInvoiceUrl = useAction(api.stripe.extraUsageInvoiceUrl);
  const createCheckoutSession = useAction(api.stripe.createCheckoutSession);
  const createPortalSession = useAction(api.stripe.createPortalSession);

  // Which layout shows, and how wide, hangs on all three: one paint, so nothing moves after it.
  if (seats === undefined || budget === undefined || extra === undefined) {
    return <p className="text-sm text-muted-foreground">Loading…</p>;
  }

  const plan: PlanTier = budget?.plan ?? DEFAULT_PLAN;
  // A subscription waiting on a payment is still Pro, held back until paid.
  const shown: PlanTier = seats.status ? "pro" : plan;
  const isOwner = seats.isOwner;
  // Checkout refuses a live subscription, even past_due.
  const showUpgrade =
    seats.status === null && !isMaxPlan(plan) && budget?.enforced === true;
  const canUpgrade = showUpgrade && isOwner;
  const ownerOnly = showUpgrade ? ownerOnlyNote(seats) : null;
  const proBudget = isOwner ? enforcedProBudget(budget) : null;
  const notice = pickNotice(
    budget,
    seats,
    canUpgrade,
    ownerOnly,
    plan,
    searchParams.get("success") === "true",
    extra,
    proBudget !== null,
  );
  const noticeActions = {
    upgrade: handleUpgrade,
    portal: handlePortal,
    invoice: handlePayInvoice,
  };

  async function handleUpgrade(): Promise<void> {
    setCheckoutLoading(true);
    setActionError(null);
    try {
      const origin = window.location.origin;
      const returnPath = `${basePath}?tab=billing`;
      const { url } = await createCheckoutSession({
        successUrl: `${origin}${returnPath}&success=true`,
        cancelUrl: `${origin}${returnPath}`,
      });
      window.location.href = url;
    } catch (err) {
      const forbidden = clientErrorData(err)?.code === "forbidden";
      setActionError((forbidden && ownerOnly) || toErrorMessage(err));
      setCheckoutLoading(false);
    }
  }

  async function handlePortal(): Promise<void> {
    setPortalLoading(true);
    setActionError(null);
    try {
      const origin = window.location.origin;
      const { url } = await createPortalSession({
        returnUrl: `${origin}${basePath}?tab=billing`,
      });
      window.location.href = url;
    } catch (err) {
      setActionError(toErrorMessage(err));
      setPortalLoading(false);
    }
  }

  async function handlePayInvoice(): Promise<void> {
    setInvoiceLoading(true);
    setActionError(null);
    try {
      const { url } = await extraUsageInvoiceUrl({});
      window.location.href = url;
    } catch (err) {
      setActionError(toErrorMessage(err));
      setInvoiceLoading(false);
    }
  }

  const usageHref = tabHref(basePath, "usage", searchParams.toString());
  const summary = planSummary(budget, seats, shown);
  const actions = (
    <PlanActions
      seats={seats}
      showUpgrade={showUpgrade}
      checkoutLoading={checkoutLoading}
      portalLoading={portalLoading}
      onUpgrade={handleUpgrade}
      onPortal={handlePortal}
    />
  );
  const error = actionError && (
    <p role="alert" className="text-sm text-destructive">
      {actionError}
    </p>
  );

  return (
    <div className={cn("grid w-full gap-8", !proBudget && "mx-auto max-w-156")}>
      {proBudget ? (
        <ProPlan
          budget={proBudget}
          extra={extra}
          seats={seats}
          summary={summary}
          usageHref={usageHref}
          actions={actions}
        >
          {error}
        </ProPlan>
      ) : (
        <Section
          title={seats.isOwner ? "Your plan" : `Plan for ${seats.org.name}`}
          description={summary}
        >
          <PlanCard
            budget={budget}
            extra={extra}
            current={shown}
            status={seats.status}
            usageHref={usageHref}
            actions={actions}
          />
          {error}
        </Section>
      )}

      {notice && (
        <NoticeBar
          notice={notice}
          actionable={notice.action === "upgrade" ? canUpgrade : isOwner}
          disabled={checkoutLoading || portalLoading || invoiceLoading}
          onAction={noticeActions[notice.action ?? "portal"]}
        />
      )}

      <SeatsSection seats={seats} bill={!proBudget} />
    </div>
  );
}

// A Pro owner's plan as one statement: what is charged each month, then the month's usage.
function ProPlan({
  budget,
  extra,
  seats,
  summary,
  usageHref,
  actions,
  children,
}: {
  budget: BudgetUsage;
  extra: ExtraUsage | null;
  seats: OrgSeats;
  summary: string;
  usageHref: string;
  actions: React.ReactNode;
  children: React.ReactNode;
}): React.JSX.Element {
  const [comparing, setComparing] = useState(false);

  return (
    <section className="grid grid-cols-1 gap-4">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">
              {PLAN_CONFIGS.pro.label}
            </h2>
            {statusBadge(seats.status)}
          </div>
          <p className="mt-0.5 text-sm text-muted-foreground">{summary}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            className="cursor-pointer"
            onClick={() => setComparing(true)}
          >
            Compare plans
          </Button>
          {actions}
        </div>
      </div>
      <Statement budget={budget} extra={extra} seats={seats} />
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <p className="text-sm text-muted-foreground">{alsoInPro()}</p>
        <ViewUsage href={usageHref} />
      </div>
      {children}
      <Dialog open={comparing} onOpenChange={setComparing}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Compare plans</DialogTitle>
          </DialogHeader>
          <div className="overflow-hidden rounded-2xl border border-border bg-card">
            <PlanTable
              current="pro"
              status={seats.status}
              ratesEur={extra?.firstMonth ? extra.ratesEur : null}
            />
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}

// Each total closes the rows right above it: the subscription is charged apart from extra
// usage, so the two are never added up. Prices past the included amounts and their cost show
// only while extra usage is on or paused.
function Statement({
  budget,
  extra,
  seats,
}: {
  budget: BudgetUsage;
  extra: ExtraUsage | null;
  seats: OrgSeats;
}): React.JSX.Element {
  const priced = extra && extra.state !== "off" ? extra : null;
  const closing = priced ? extraUsageRows(priced, budget.month) : [];
  const charges: ExtraRow[] = seats.paid
    ? [
        {
          label: "Pro plan",
          note: `includes ${PRO_INCLUDED_DEVELOPER_SEATS} developer seats`,
          amount: euros(UNIT_PRICE_EUR * 100),
        },
        ...(seats.extraSeats > 0
          ? [
              {
                label: "Extra seats",
                note: `${seats.extraSeats} × €${UNIT_PRICE_EUR}`,
                amount: euros(seats.extraSeats * UNIT_PRICE_EUR * 100),
              },
            ]
          : []),
      ]
    : [];
  const eachMonth = euros((1 + seats.extraSeats) * UNIT_PRICE_EUR * 100);
  const money = priced !== null || seats.paid;
  const lines = (priced ? withStorageNote(METERED_ROWS) : METERED_ROWS).map(
    (row) => {
      const used = budget.counted[row.key];
      const share = budget.shares[row.share];

      return {
        row: row,
        used: (
          <span className="tabular-nums">
            {formatAmount(used, row.unit)}
            <span className="text-muted-foreground">
              {budget.caps
                ? ` of ${formatAmount(budget.caps[row.share], row.unit)}`
                : ", no limit"}
            </span>
          </span>
        ),
        bar: (
          <SplitBar
            share={share}
            forecastShare={null}
            total={used}
            parts={[
              {
                key: row.key,
                amount: used,
                color:
                  priced?.state === "on" && share >= 100
                    ? "var(--color-info)"
                    : "var(--color-foreground)",
              },
            ]}
          />
        ),
        price: priced ? extraPrice(row.share, priced.ratesEur) : null,
        cost: priced ? extraCost(row.share, priced) : null,
        costs: priced !== null && priced.cents[row.share] > 0,
      };
    },
  );
  const span = priced ? 4 : 3;

  return (
    <div className="@container overflow-hidden rounded-2xl border border-border bg-card">
      <div className="hidden @3xl:block">
        <Table regionLabel="Statement" className="table-fixed">
          <TableHeader>
            <TableRow>
              <TableHead className="w-57.5">
                {monthName(budget.month)}
              </TableHead>
              <TableHead />
              <TableHead className="w-37.5 text-right">Used</TableHead>
              {priced && (
                <TableHead className="w-37.5 text-right">
                  Past included
                </TableHead>
              )}
              {money && (
                <TableHead className="w-32.5 text-right">Cost</TableHead>
              )}
            </TableRow>
          </TableHeader>
          <TableBody>
            {charges.map((row) => (
              <TableRow key={row.label}>
                <TableCell>{row.label}</TableCell>
                <TableCell colSpan={span - 1}>
                  <span className="text-muted-foreground">{row.note}</span>
                </TableCell>
                <TableCell className="text-right">
                  <span className="tabular-nums">{row.amount}</span>
                </TableCell>
              </TableRow>
            ))}
            {seats.paid && (
              <TableRow>
                <TableCell colSpan={span}>
                  <TotalLabel label="Each month" />
                </TableCell>
                <TableCell className="text-right">
                  <TotalAmount amount={eachMonth} />
                </TableCell>
              </TableRow>
            )}
            {lines.map(({ row, used, bar, price, cost, costs }) => (
              <TableRow key={row.key}>
                <TableCell>
                  <ResourceLabel row={row} />
                </TableCell>
                <TableCell>{bar}</TableCell>
                <TableCell className="text-right">{used}</TableCell>
                {priced && (
                  <TableCell className="text-right">
                    <span className="tabular-nums text-muted-foreground">
                      {price}
                    </span>
                  </TableCell>
                )}
                {money && (
                  <TableCell className="text-right">
                    <span
                      className={cn(
                        "tabular-nums",
                        !costs && "text-muted-foreground",
                      )}
                    >
                      {cost}
                    </span>
                  </TableCell>
                )}
              </TableRow>
            ))}
            {closing.map((row) => (
              <TableRow key={row.label}>
                <TableCell colSpan={span} className="whitespace-normal">
                  <TotalLabel label={row.label} note={row.note} />
                </TableCell>
                <TableCell className="text-right">
                  <TotalAmount amount={row.amount} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <ul className="grid divide-y divide-border text-sm @3xl:hidden">
        <li className="px-3 py-2 font-medium text-muted-foreground">
          {monthName(budget.month)}
        </li>
        {charges.map((row) => (
          <li
            key={row.label}
            className="flex items-start justify-between gap-4 px-3 py-2.5"
          >
            <span>
              {row.label}
              <span className="block text-muted-foreground">{row.note}</span>
            </span>
            <span className="tabular-nums">{row.amount}</span>
          </li>
        ))}
        {seats.paid && (
          <li className="flex items-baseline justify-between gap-4 px-3 py-2">
            <TotalLabel label="Each month" />
            <TotalAmount amount={eachMonth} />
          </li>
        )}
        {lines.map(({ row, used, bar, price, cost, costs }) => (
          <li key={row.key} className="grid gap-2 px-3 py-2.5">
            <div className="flex items-center justify-between gap-4">
              <ResourceLabel row={row} />
              {used}
            </div>
            {bar}
            {priced && (
              <div className="flex items-center justify-between gap-4 tabular-nums text-muted-foreground">
                <span>Past included {price}</span>
                <span className={cn(costs && "text-foreground")}>{cost}</span>
              </div>
            )}
          </li>
        ))}
        {closing.map((row) => (
          <li
            key={row.label}
            className="flex items-baseline justify-between gap-4 px-3 py-2"
          >
            <TotalLabel label={row.label} note={row.note} />
            <TotalAmount amount={row.amount} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function TotalAmount({ amount }: { amount: string }): React.JSX.Element {
  return (
    <span className="my-1 inline-block text-base font-semibold tabular-nums">
      {amount}
    </span>
  );
}

function TotalLabel({
  label,
  note,
}: {
  label: string;
  note?: string;
}): React.JSX.Element {
  return (
    <span className="my-1 block">
      <span className="text-base font-semibold">{label}</span>
      {note && (
        <span className="block text-sm text-muted-foreground @3xl:inline">
          <span className="hidden @3xl:inline"> · </span>
          {note}
        </span>
      )}
    </span>
  );
}

function PlanCard({
  budget,
  extra,
  current,
  status,
  usageHref,
  actions,
}: {
  budget: BudgetUsage | null;
  extra: ExtraUsage | null;
  current: PlanTier;
  status: string | null;
  usageHref: string;
  actions: React.ReactNode;
}): React.JSX.Element | null {
  if (budget?.enforced === false) return null;

  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-card">
      <PlanTable
        current={current}
        status={status}
        ratesEur={extra?.firstMonth ? extra.ratesEur : null}
      />
      <div className="flex flex-wrap items-center justify-between gap-4 border-t border-border px-3 py-2.5">
        <ClosestCap
          budget={budget}
          usageHref={usageHref}
          extraState={extra?.state ?? "off"}
        />
        {actions}
      </div>
    </div>
  );
}

// `ratesEur` is null while extra usage is switched off: the table then looks as before.
function PlanTable({
  current,
  status,
  ratesEur,
}: {
  current: PlanTier;
  status: string | null;
  ratesEur: ExtraUsage["ratesEur"] | null;
}): React.JSX.Element {
  const rows = ratesEur ? withStorageNote(LIMIT_ROWS) : LIMIT_ROWS;

  return (
    <>
      <div className="hidden sm:block">
        <Table regionLabel="Plan limits">
          <TableHeader>
            <TableRow>
              <TableHead>Limit</TableHead>
              {PLANS.map((plan) => (
                <TableHead key={plan} className="text-right">
                  <PlanName plan={plan} current={current} status={status} />
                </TableHead>
              ))}
              {ratesEur && (
                <TableHead className="text-right">Extra on Pro</TableHead>
              )}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.key}>
                <TableCell>
                  <ResourceLabel row={row} />
                </TableCell>
                {PLANS.map((plan) => (
                  <TableCell key={plan} className="text-right">
                    <LimitValue row={row} plan={plan} current={current} />
                  </TableCell>
                ))}
                {ratesEur && (
                  <TableCell className="text-right">
                    {row.extra && (
                      <span className="tabular-nums text-muted-foreground">
                        {extraPrice(row.extra, ratesEur)}
                      </span>
                    )}
                  </TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <div className="grid divide-y divide-border text-sm sm:hidden">
        {PLANS.map((plan) => (
          <div key={plan}>
            <h3 className="px-2 py-2.5 font-medium">
              <PlanName plan={plan} current={current} status={status} />
            </h3>
            <dl>
              {rows.map((row) => (
                <div
                  key={row.key}
                  className="flex items-center justify-between gap-4 border-t border-border px-2 py-2"
                >
                  <dt>
                    <ResourceLabel row={row} />
                  </dt>
                  <dd>
                    <LimitValue row={row} plan={plan} current={current} />
                    {ratesEur && row.extra && isMaxPlan(plan) && (
                      <span className="tabular-nums text-muted-foreground">
                        , then {extraPrice(row.extra, ratesEur)}
                      </span>
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        ))}
      </div>
    </>
  );
}

function PlanActions({
  seats,
  showUpgrade,
  checkoutLoading,
  portalLoading,
  onUpgrade,
  onPortal,
}: {
  seats: OrgSeats;
  showUpgrade: boolean;
  checkoutLoading: boolean;
  portalLoading: boolean;
  onUpgrade: () => Promise<void>;
  onPortal: () => Promise<void>;
}): React.JSX.Element {
  const owner = seats.isOwner;

  return (
    <div className="flex shrink-0 items-center gap-2">
      {owner && seats.billing && (
        <Button
          size="sm"
          variant="outline"
          className="cursor-pointer"
          onClick={onPortal}
          disabled={portalLoading}
        >
          {portalLoading ? "Loading…" : "Manage subscription"}
          <ArrowUpRight />
        </Button>
      )}
      {showUpgrade && (
        <Button
          size="sm"
          className={owner ? "cursor-pointer" : "cursor-not-allowed"}
          onClick={onUpgrade}
          disabled={checkoutLoading || !owner}
        >
          {checkoutLoading ? "Loading…" : "Upgrade to Pro"}
          <ArrowUpRight />
        </Button>
      )}
    </div>
  );
}

function AddSeatButton({ seats }: { seats: OrgSeats }): React.JSX.Element {
  const { seatsToAdd } = seats;
  const [confirming, setConfirming] = useState(false);
  const { pending, error, run } = useSubmit();
  const addSeat = useAction(api.stripe.addSeat);

  async function confirm(): Promise<void> {
    if (await run(() => addSeat({}))) setConfirming(false);
  }

  return (
    <>
      <Button
        size="sm"
        className="cursor-pointer"
        onClick={() => setConfirming(true)}
      >
        <Plus className="size-3.5" />
        Add seat for {perMonth(1)}
      </Button>
      {confirming && (
        <ConfirmDialog
          title="Add a developer seat"
          description={`Add ${seatCount(seatsToAdd)} for ${perMonth(seatsToAdd)}, to use in any of your organizations. You are charged now for the rest of this period.`}
          verb="Add seat"
          variant="default"
          pending={pending}
          error={error}
          onConfirm={() => void confirm()}
          onClose={() => setConfirming(false)}
        />
      )}
    </>
  );
}

// `bill` is off where the statement above already holds what is paid each month.
function SeatsSection({
  seats,
  bill,
}: {
  seats: OrgSeats;
  bill: boolean;
}): React.JSX.Element | null {
  const owner = seats.enforced && seats.isOwner;
  const holders = useQuery(api.stripe.listSeatHolders, owner ? {} : "skip");
  if (!seats.enforced) return null;
  if (!seats.isOwner) return <YourSeat seats={seats} />;
  // The list sets this section's height, so it and the bill below show once it is known.
  if (holders === undefined) return null;
  const { billing, developers, extraSeats, paid } = seats;
  if (!billing && developers === 0) return null;
  const canAdd = paid && seats.seatsToAdd > 0;

  return (
    <>
      <Section title="Developer seats" description={seatsDescription(seats)}>
        {(holders.length > 0 || canAdd) && (
          <div className="overflow-hidden rounded-2xl border border-border bg-card">
            {holders.length > 0 && (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Developer</TableHead>
                    <TableHead>Organizations</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {holders.map((holder) => (
                    <TableRow key={holder.id}>
                      <TableCell>{holder.name}</TableCell>
                      <TableCell>
                        <span className="text-muted-foreground">
                          {holder.orgs.join(", ")}
                        </span>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
            {canAdd && (
              <div className="flex justify-end border-t border-border px-3 py-2.5">
                <AddSeatButton seats={seats} />
              </div>
            )}
          </div>
        )}
      </Section>
      {bill && paid && <MonthlyBill extraSeats={extraSeats} />}
    </>
  );
}

function YourSeat({ seats }: { seats: OrgSeats }): React.JSX.Element {
  const own =
    seats.userPlan === "free"
      ? "Your own Hobby plan stays free and separate."
      : "Your own Pro plan is billed separately.";
  const paidBy = seats.paid
    ? `A developer seat from ${seats.ownerName}'s Pro plan.`
    : `A seat in ${seats.ownerName}'s organization.`;

  return (
    <Section title="Your seat">
      <div className="grid gap-0.5 rounded-2xl border border-border bg-card px-4 py-3">
        <span className="text-base font-semibold text-foreground">
          Developer seat in {seats.org.name}
        </span>
        <p className="text-sm text-muted-foreground">
          {paidBy} {own}
        </p>
      </div>
    </Section>
  );
}

function MonthlyBill({
  extraSeats,
}: {
  extraSeats: number;
}): React.JSX.Element {
  return (
    <Section title="What you pay each month">
      <div className="overflow-hidden rounded-2xl border border-border bg-card">
        <Table>
          <TableBody>
            <TableRow>
              <TableCell>
                <span className="text-muted-foreground">
                  Pro plan (includes {PRO_INCLUDED_DEVELOPER_SEATS} developer
                  seats)
                </span>
              </TableCell>
              <TableCell className="text-right">
                <span className="tabular-nums">{perMonth(1)}</span>
              </TableCell>
            </TableRow>
            <TableRow>
              <TableCell>
                <span className="text-muted-foreground">
                  Extra seats ({extraSeats} × {perMonth(1)})
                </span>
              </TableCell>
              <TableCell className="text-right">
                <span className="tabular-nums">{perMonth(extraSeats)}</span>
              </TableCell>
            </TableRow>
            <TableRow>
              <TableCell>
                <span className="font-semibold">Total</span>
              </TableCell>
              <TableCell className="text-right">
                <span className="font-semibold tabular-nums">
                  {perMonth(1 + extraSeats)}
                </span>
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </div>
    </Section>
  );
}

// While extra usage is on, passing 100% stops nothing and is not shown as alarm.
function ClosestCap({
  budget,
  usageHref,
  extraState,
}: {
  budget: BudgetUsage | null;
  usageHref: string;
  extraState: ExtraUsage["state"];
}): React.JSX.Element {
  const used = budget?.usedPercent;

  return (
    <div className="flex items-center gap-3">
      {budget && used != null && (
        <span
          className={cn(
            "text-sm tabular-nums",
            extraState === "on"
              ? BUDGET_LEVEL_TEXT.ok
              : BUDGET_LEVEL_TEXT[budget.level],
          )}
        >
          {extraState === "off" ? formatPercent(used) : extraPercent(used)} used
        </span>
      )}
      <ViewUsage href={usageHref} />
    </div>
  );
}

function ViewUsage({ href }: { href: string }): React.JSX.Element {
  return (
    <Button
      nativeButton={false}
      render={<Link href={href} />}
      size="xs"
      variant="ghost"
      className="cursor-pointer"
    >
      View usage
      <ArrowRight data-icon="inline-end" />
    </Button>
  );
}

function LimitValue({
  row,
  plan,
  current,
}: {
  row: LimitRow;
  plan: PlanTier;
  current: PlanTier;
}): React.JSX.Element {
  const limit = row.limit(plan);

  return (
    <span
      className={cn(
        "tabular-nums",
        plan !== current && "text-muted-foreground",
      )}
    >
      {row.format?.(limit) ?? limit.toLocaleString()}
    </span>
  );
}

function NoticeBar({
  notice,
  actionable,
  disabled,
  onAction,
}: {
  notice: Notice;
  actionable: boolean;
  disabled: boolean;
  onAction: () => Promise<void>;
}): React.JSX.Element {
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-4 rounded-2xl border px-4 py-2.5",
        notice.tone === "warning" && "border-warning/40 bg-warning/5",
        notice.tone === "destructive" &&
          "border-destructive/40 bg-destructive/5",
        notice.tone === "info" && "border-info/40 bg-info/5",
      )}
    >
      <p className="text-sm text-foreground">{notice.text}</p>
      {notice.detail && (
        <span className="text-sm tabular-nums text-muted-foreground">
          {notice.detail}
        </span>
      )}
      {notice.action && actionable && (
        <Button
          size="sm"
          className="cursor-pointer"
          onClick={onAction}
          disabled={disabled}
        >
          {notice.actionLabel}
        </Button>
      )}
    </div>
  );
}

function PlanName({
  plan,
  current,
  status,
}: {
  plan: PlanTier;
  current: PlanTier;
  status: string | null;
}): React.JSX.Element {
  return (
    <span className="inline-flex items-center gap-2">
      {PLAN_CONFIGS[plan].label}
      <span className="font-normal text-muted-foreground">
        {PLAN_CONFIGS[plan].price}
      </span>
      {plan === current &&
        (statusBadge(status) ?? <Badge variant="secondary">Current</Badge>)}
    </span>
  );
}

// The plan's own badge while it is a trial or waits on a payment; null once it simply runs.
function statusBadge(status: string | null): React.JSX.Element | null {
  if (status === "trialing") return <Badge variant="info">Trial</Badge>;
  if (PAYMENT_DUE_STATUSES.has(status)) {
    return <Badge variant="destructive">Payment due</Badge>;
  }

  return null;
}

// Most urgent first. A payment due outranks checkoutReturned: the URL keeps
// success=true after the subscription later fails. `costInTable` is the Pro owner's
// usage table, which already says what being over the included amounts costs.
function pickNotice(
  budget: BudgetUsage | null,
  seats: OrgSeats,
  canUpgrade: boolean,
  ownerOnly: string | null,
  plan: PlanTier,
  checkoutReturned: boolean,
  extra: ExtraUsage | null,
  costInTable: boolean,
): Notice | null {
  const { status, billing } = seats;
  if (PAYMENT_DUE_STATUSES.has(status)) {
    return {
      tone: "destructive",
      text: "Payment failed. Update your card to keep Pro.",
      action: "portal",
      actionLabel: "Update card",
    };
  }
  if (checkoutReturned && plan === DEFAULT_PLAN) return ACTIVATING_NOTICE;
  if (!budget) return null;
  const trial: Notice | null =
    billing?.status === "trialing"
      ? {
          tone: "info",
          text: `Pro trial ends ${formatDay(billing.currentPeriodEnd * 1000)}. Keep a card on file to stay on Pro.`,
          action: "portal",
          actionLabel: "Add card",
        }
      : null;
  const overage = extra ? extraUsageNotice(extra, budget, seats) : null;
  if (overage?.tone === "info" && costInTable) return trial;
  if (overage) {
    return {
      tone: overage.tone,
      text: overage.text,
      ...(overage.detail ? { detail: overage.detail } : {}),
      ...(overage.payInvoice
        ? { action: "invoice", actionLabel: "Pay invoice" }
        : {}),
    };
  }
  const reset = billingReset(budget.month);
  // Storage is a size: a new month does not free it, deleting files does.
  const storage = capsReached(
    budget.shares,
    budget.level === "exhausted" ? 100 : BUDGET_WARNING_RATIO * 100,
  );
  if (budget.level !== "ok" && storage.storage) {
    return storageNotice(
      budget,
      canUpgrade,
      ownerOnly,
      storage.monthly ? reset : null,
    );
  }
  if (budget.level === "exhausted") {
    return {
      tone: "destructive",
      text: canUpgrade
        ? `Allowance used up. Runs are stopped and each channel got a notice. Upgrade to resume, or wait for ${reset}.`
        : `Allowance used up. Runs are stopped and each channel got a notice. They resume on ${reset}.${ownerOnly ? ` ${ownerOnly}` : ""}`,
      ...(canUpgrade ? { action: "upgrade", actionLabel: "Upgrade" } : {}),
    };
  }
  if (budget.level === "warning") {
    return {
      tone: "warning",
      text: `${formatPercent(budget.usedPercent ?? 0)} of this month's allowance used. ${ownerOnly ?? `Runs stop at 100% until ${reset}.`}`,
      ...(canUpgrade ? { action: "upgrade", actionLabel: "Upgrade" } : {}),
    };
  }

  return trial;
}

function storageNotice(
  budget: BudgetUsage,
  canUpgrade: boolean,
  ownerOnly: string | null,
  monthlyReset: string | null,
): Notice {
  const fix = canUpgrade ? "delete files or upgrade" : "delete files";
  const monthly =
    monthlyReset === null
      ? ""
      : ` A monthly cap is used up too, until ${monthlyReset}.`;
  const owner = ownerOnly ? ` ${ownerOnly}` : "";

  return {
    tone: budget.level === "exhausted" ? "destructive" : "warning",
    text:
      budget.level === "exhausted"
        ? `Storage limit reached. Runs are stopped and each channel got a notice. To resume, ${fix}; storage is measured once a day.${monthly}${owner}`
        : `${formatPercent(budget.shares.storageGb)} of your storage limit used. Runs stop at 100% until you ${fix}.${owner}`,
    ...(canUpgrade ? { action: "upgrade", actionLabel: "Upgrade" } : {}),
  };
}

function alsoInPro(): string {
  const { runsPerMinute, maxScheduledJobs, maxOwnedOrgs } = PLAN_LIMITS.pro;
  const jobs = Number.isFinite(maxScheduledJobs)
    ? `${maxScheduledJobs.toLocaleString()} scheduled jobs`
    : "no limit on scheduled jobs";

  return `Also in Pro: ${runsPerMinute.toLocaleString()} runs per minute, ${jobs}, ${maxOwnedOrgs} organizations.`;
}

// A Pro plan's owner sees usage and cost in one table; everyone else the plan comparison.
function enforcedProBudget(budget: BudgetUsage | null): BudgetUsage | null {
  return budget?.enforced && isMaxPlan(budget.plan) ? budget : null;
}

function ownerOnlyNote(seats: OrgSeats): string | null {
  if (seats.isOwner) return null;

  return `Only ${seats.ownerName}, the owner, can upgrade ${seats.org.name}. You are not charged.`;
}

function planDetail(
  budget: BudgetUsage | null,
  seats: OrgSeats,
  plan: PlanTier,
): string | null {
  if (!seats.isOwner) {
    return `This organization runs on ${seats.ownerName}'s ${PLAN_CONFIGS[plan].label} plan. You are not charged.`;
  }
  const billing = seats.billing;
  if (billing) {
    if (!seats.paid) return "On hold until Stripe has the payment.";
    const day = formatDay(billing.currentPeriodEnd * 1000);
    const when =
      billing.status === "trialing"
        ? "Trial ends"
        : billing.cancelAtPeriodEnd
          ? "Cancels"
          : "Renews";

    return `${when} ${day}.`;
  }
  if (!budget) return null;
  const who = seats.members === 1 ? "Just you" : `${seats.members} members`;

  return `Resets ${billingReset(budget.month)}. ${who} in this organization.`;
}

function planSummary(
  budget: BudgetUsage | null,
  seats: OrgSeats,
  plan: PlanTier,
): string {
  if (budget?.enforced === false) {
    return "Your own install. Every feature, no limits.";
  }
  const note =
    (budget ? poolNote(budget) : null) ??
    (seats.isOwner && seats.billing
      ? "Covers every organization you own."
      : null);

  return [planDetail(budget, seats, plan), note]
    .filter((part) => part !== null)
    .join(" ");
}

function seatsDescription(seats: OrgSeats): string {
  const { billing, developers, extraSeats, paid } = seats;
  if (paid) {
    const extra = extraSeats > 0 ? ` and ${extraSeats} extra` : "";

    return `${developers} of ${seats.seats} developer seats used across your organizations. ${PRO_INCLUDED_DEVELOPER_SEATS} included with Pro${extra}.`;
  }
  if (billing) {
    return "Seats on hold until Stripe has the payment.";
  }
  const who = developers === 1 ? "developer" : "developers";

  return `${developers} ${who} kept from before seats counted. Upgrading charges ${perMonth(proQuantity(developers))} for all of them; no new invites until then.`;
}

// Storage's extra is priced on an average, which its help says only while extra usage is on.
function withStorageNote<Row extends { key: string; help?: string }>(
  rows: Row[],
): Row[] {
  return rows.map((row) =>
    row.key === "storageGb"
      ? {
          ...row,
          help: `${row.help} Extra is charged on the month's average size above the included amount.`,
        }
      : row,
  );
}
