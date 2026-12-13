"use client";

import { ALLOWANCE_ROWS, formatAmount, formatDay } from "@/app/lib/allowance";
import type { DockTracePart } from "@/app/lib/dockTrace";
import { formatUsd } from "@/app/lib/modelCost";
import { COST_FOCUS, tabHref } from "@/app/lib/navigation";
import { ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import * as z from "zod/mini";

const BILL_TOOL = "read-bill";
const BILL_PATH = /^GET \/v1\/usage\?.*\bview=bill\b/;

// `GET /v1/usage?view=bill`, as the `read-bill` MCP tool and the account API answer it.
const billSchema = z.object({
  enforced: z.boolean(),
  plan: z.enum(["free", "pro"]),
  planEur: z.number(),
  modelCost: z.object({
    month: z.string(),
    soFarUsd: z.number(),
    forecastUsd: z.number(),
    unpricedModels: z.array(z.string()),
  }),
  limits: z.array(
    z.object({
      resource: z.enum([
        "sandboxHours",
        "hostedMcpHours",
        "storageGb",
        "egressGb",
      ]),
      used: z.nullable(z.number()),
      cap: z.nullable(z.number()),
      runsOut: z.nullable(z.string()),
    }),
  ),
});

export type DockBill = z.infer<typeof billSchema>;

/** The last bill a dock answer read, whether through the MCP tool or the account API. */
export function traceBill(trace: readonly DockTracePart[]): DockBill | null {
  for (const part of [...trace].reverse()) {
    if (part.kind !== "tool" || typeof part.output !== "string") continue;
    const named =
      part.name === BILL_TOOL || part.name.endsWith(`__${BILL_TOOL}`);
    if (!named && !BILL_PATH.test(part.title)) continue;
    // The account API tool puts the status on the first line, then the body.
    const body = part.output.replace(/^\d{3}\n/, "");
    try {
      const parsed = billSchema.safeParse(JSON.parse(body));
      if (parsed.success) return parsed.data;
    } catch {
      continue;
    }
  }

  return null;
}

// The dock's answer to a price question; pressing it opens the Usage tab's cost section.
export function CopilotBillCard({
  trace,
}: {
  trace: readonly DockTracePart[];
}): React.JSX.Element | null {
  const { projectId } = useParams<{ projectId?: string }>();
  const search = useSearchParams();
  const bill = traceBill(trace);
  if (!bill) return null;
  const { modelCost } = bill;
  const plus = modelCost.unpricedModels.length > 0 ? "+" : "";
  const [year, month] = modelCost.month.split("-").map(Number);
  const lastDay = formatDay(Date.UTC(year, month, 0));
  const rows = [
    ...(bill.enforced
      ? [
          {
            label: `Broods, ${bill.plan === "pro" ? "Pro" : "Hobby"} plan`,
            value: `€${bill.planEur}`,
          },
        ]
      : []),
    {
      label: "Model tokens so far",
      value: `${formatUsd(modelCost.soFarUsd, 2)}${plus}`,
    },
  ];
  const runningOut = bill.limits.flatMap((limit) => {
    const row = ALLOWANCE_ROWS.find((entry) => entry.key === limit.resource);
    if (!row || !limit.runsOut || limit.used === null || limit.cap === null)
      return [];

    return [
      {
        key: limit.resource,
        label: `${row.label}, ${formatAmount(limit.used, row.unit)} of ${formatAmount(limit.cap, row.unit)}`,
        value: `Out ${formatDay(Date.parse(limit.runsOut))}`,
      },
    ];
  });
  const card = (
    <>
      <span className="flex items-center justify-between border-b border-border px-3 py-2 font-medium">
        This month
        <ArrowUpRight className="size-3.5 text-muted-foreground" />
      </span>
      <dl className="divide-y divide-border">
        {rows.map((row) => (
          <div
            key={row.label}
            className="flex justify-between gap-4 px-3 py-1.5"
          >
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd className="tabular-nums">{row.value}</dd>
          </div>
        ))}
        <div className="flex justify-between gap-4 px-3 py-1.5">
          <dt>Forecast, {lastDay}</dt>
          <dd className="font-semibold tabular-nums">
            {formatUsd(modelCost.forecastUsd, 2)}
            {plus}
          </dd>
        </div>
        {runningOut.map((row) => (
          <div
            key={row.key}
            className="flex justify-between gap-4 px-3 py-1.5 text-warning"
          >
            <dt>{row.label}</dt>
            <dd className="whitespace-nowrap">{row.value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
  const className =
    "my-2 block overflow-hidden rounded-lg border border-border bg-card text-xs text-foreground";

  return projectId ? (
    <Link
      href={tabHref(`/${projectId}/dashboard`, "usage", search.toString(), {
        focus: COST_FOCUS,
      })}
      className={`${className} cursor-pointer transition-colors hover:bg-accent`}
    >
      {card}
    </Link>
  ) : (
    <div className={className}>{card}</div>
  );
}
