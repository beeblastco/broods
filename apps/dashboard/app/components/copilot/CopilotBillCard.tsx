"use client";

import { ALLOWANCE_ROWS, formatAmount, formatDay } from "@/app/lib/allowance";
import type { CopilotMessage } from "./CopilotProvider";
import type { DockTracePart } from "@/app/lib/dockTrace";
import { formatUsd } from "@/app/lib/modelCost";
import { COST_FOCUS, tabHref } from "@/app/lib/navigation";
import { PLAN_CONFIGS } from "@/app/lib/pricing";
import { dayLabel, monthDays } from "@/app/lib/resourceUsage";
import { cn } from "@/app/lib/utils";
import { ArrowUpRight } from "lucide-react";
import { useRouteIntent } from "@/app/hooks/useRouteIntent";
import { useMemo } from "react";
import * as z from "zod/mini";

const billTarget = z.object({ project: z.string(), stage: z.string() });
const BILL_TOOL = "read-bill";
const BILL_PATH = /^GET \/v1\/usage\?.*\bview=bill\b/;

// `GET /v1/usage?view=bill`, as the `read-bill` MCP tool and the account API answer it.
const billSchema = z.object({
  month: z.string(),
  enforced: z.boolean(),
  plan: z.enum(["free", "pro"]),
  planEur: z.number(),
  modelCost: z.object({
    soFarUsd: z.number(),
    forecastUsd: z.number(),
    unpricedModels: z.array(z.string()),
  }),
  limits: z.array(
    z.object({
      resource: z.string(),
      used: z.nullable(z.number()),
      cap: z.nullable(z.number()),
      runsOut: z.nullable(z.string()),
    }),
  ),
});

type DockBill = z.infer<typeof billSchema>;

interface BillRow {
  label: string;
  value: string;
  className?: string;
}

/** The last bill a dock answer read, whether through the MCP tool or the account API. */
export function traceBill(
  trace: readonly DockTracePart[],
  scope?: CopilotMessage["billScope"],
): (DockBill & { href: string | null }) | null {
  for (let index = trace.length - 1; index >= 0; index -= 1) {
    const part = trace[index];
    if (part.kind !== "tool" || typeof part.output !== "string") continue;
    const named =
      part.name === BILL_TOOL || part.name.endsWith(`__${BILL_TOOL}`);
    if (!named && !BILL_PATH.test(part.title)) continue;
    // The account API tool puts the status on the first line, then the body.
    const body = part.output.replace(/^\d{3}\n/, "");
    try {
      const parsed = billSchema.safeParse(JSON.parse(body));
      if (!parsed.success) continue;
      const params = named
        ? null
        : new URLSearchParams(part.title.split("?")[1]);
      const target = billTarget.safeParse(
        params
          ? { project: params.get("project"), stage: params.get("stage") }
          : part.input,
      );
      const matches =
        target.success &&
        scope?.projectSlug === target.data.project &&
        scope.stage?.toLowerCase() === target.data.stage.toLowerCase();
      const href =
        matches && scope?.projectId && scope.stageId
          ? tabHref(`/${scope.projectId}/dashboard`, "usage", "", {
              focus: COST_FOCUS,
              stage: scope.stageId,
            })
          : null;

      return { ...parsed.data, href: href };
    } catch {}
  }

  return null;
}

// The dock's answer to a price question; pressing it opens the Usage tab's cost section.
export function CopilotBillCard({
  scope,
  trace,
}: {
  scope: CopilotMessage["billScope"];
  trace: readonly DockTracePart[];
}): React.JSX.Element | null {
  const bill = useMemo(() => traceBill(trace, scope), [trace, scope]);

  const { handlers } = useRouteIntent();
  if (!bill) return null;
  const { href } = bill;
  const card = (
    <>
      <span className="flex items-center justify-between border-b border-border px-3 py-2 font-medium">
        This month
        {href && <ArrowUpRight className="size-3.5 text-muted-foreground" />}
      </span>
      <dl className="divide-y divide-border">
        {billRows(bill).map((row) => (
          <div
            key={row.label}
            className={cn(
              "flex justify-between gap-4 px-3 py-1.5",
              row.className,
            )}
          >
            <dt>{row.label}</dt>
            <dd className="whitespace-nowrap tabular-nums">{row.value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
  const className =
    "my-2 block overflow-hidden rounded-lg border border-border bg-card text-xs text-foreground";

  return href ? (
    <a
      href={href}
      {...handlers(href)}
      className={`${className} cursor-pointer transition-colors hover:bg-accent`}
    >
      {card}
    </a>
  ) : (
    <div className={className}>{card}</div>
  );
}

function billRows(bill: DockBill): BillRow[] {
  const { modelCost } = bill;
  const plus = modelCost.unpricedModels.length > 0 ? "+" : "";
  const lastDay = dayLabel(bill.month, monthDays(bill.month).dayCount - 1);
  const plan: BillRow[] = bill.enforced
    ? [
        {
          label: `Broods, ${PLAN_CONFIGS[bill.plan].label} plan`,
          value: `€${bill.planEur}`,
          className: "text-muted-foreground",
        },
      ]
    : [];
  const runningOut = bill.limits.flatMap((limit): BillRow[] => {
    const row = ALLOWANCE_ROWS.find((entry) => entry.key === limit.resource);
    if (!row || !limit.runsOut || limit.used === null || limit.cap === null)
      return [];

    return [
      {
        label: `${row.label}, ${formatAmount(limit.used, row.unit)} of ${formatAmount(limit.cap, row.unit)}`,
        value: `Out ${formatDay(Date.parse(limit.runsOut))}`,
        className: "text-warning",
      },
    ];
  });

  return [
    ...plan,
    {
      label: "Model tokens so far",
      value: `${formatUsd(modelCost.soFarUsd, 2)}${plus}`,
      className: "text-muted-foreground",
    },
    {
      label: `Forecast, ${lastDay}`,
      value: `${formatUsd(modelCost.forecastUsd, 2)}${plus}`,
      className: "font-semibold",
    },
    ...runningOut,
  ];
}
