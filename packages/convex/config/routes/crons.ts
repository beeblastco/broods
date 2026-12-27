import { serviceEnv, serviceHeaders } from "../../model/serviceBridge";
import { type ActionCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import { auditDetailsJson, type AuditActor } from "../../model/auditEvents";
import type { RolePrincipal } from "../../model/apiAuthorization";
import { isOneTimeSchedule } from "../../model/cronRules";
import { toCronResponse, toCronRunResponse } from "../../model/responses";
import {
  json,
  jsonError,
  methodNotAllowed,
  collectionPage,
  writeAudit,
} from "./shared";

export async function handleCronRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  cronId: string | undefined,
  runs: boolean,
  role: RolePrincipal | undefined,
): Promise<Response> {
  if (runs && cronId && req.method === "POST") {
    const job = await ctx.runQuery(internal.agent.crons.getById, {
      accountId: accountId,
      cronId: cronId,
    });
    if (!job) return jsonError(404, "Cron job not found");
    if (isOneTimeSchedule(job.scheduleExpression))
      return jsonError(400, "Only recurring jobs can run on demand");
    const service = serviceEnv();
    const response = await fetch(service.url + "/v1/cron-runs", {
      method: "POST",
      headers: serviceHeaders(accountId, service.secret),
      body: JSON.stringify({
        kind: "cron",
        accountId: accountId,
        cronId: job._id,
        manual: true,
      }),
    });
    // Core's body already carries the API error shape, e.g. 403 invocation_denied.
    if (!response.ok)
      return new Response(await response.text(), {
        status: response.status,
        headers: refusalHeaders(response.headers),
      });
    await writeAudit(ctx, {
      accountId: accountId,
      actor: actor,
      action: "run",
      resource: { kind: "cron", id: job._id, name: job.name },
      summary: "Cron job run on demand",
      detailsJson: auditDetailsJson({ cronId: job._id }),
    });

    return json({ accepted: true });
  }
  if (runs && cronId)
    return await handleCronRunsRoute(ctx, req, accountId, cronId);
  if (!cronId)
    return await handleCronCollectionRoute(ctx, req, accountId, actor);

  if (req.method === "GET") {
    const record = await ctx.runQuery(internal.agent.crons.getById, {
      accountId: accountId,
      cronId: cronId,
    });

    return record
      ? json(toCronResponse(record))
      : jsonError(404, "Cron job not found");
  }
  if (req.method === "PATCH") {
    return await patchCronRoute(ctx, req, accountId, actor, cronId, role);
  }
  if (req.method === "DELETE") {
    const existing = await ctx.runQuery(internal.agent.crons.getById, {
      accountId: accountId,
      cronId: cronId,
    });
    const deleted = await ctx.runMutation(internal.agent.crons.remove, {
      accountId: accountId,
      cronId: cronId,
    });
    if (deleted) {
      await writeAudit(ctx, {
        accountId: accountId,
        actor: actor,
        action: "deleted",
        resource: {
          kind: "cron",
          id: existing?._id ?? cronId,
          name: existing?.name,
        },
        summary: "Cron job deleted",
        detailsJson: auditDetailsJson({ cronId: cronId }),
      });
    }

    return deleted
      ? json({ deleted: true })
      : jsonError(404, "Cron job not found");
  }

  return methodNotAllowed(["GET", "PATCH", "DELETE"]);
}

async function handleCronCollectionRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
): Promise<Response> {
  if (req.method === "GET") {
    return collectionPage("crons", req, {
      all: () =>
        ctx.runQuery(internal.agent.crons.list, { accountId: accountId }),
      item: (record) => toCronResponse(record),
      page: (options) =>
        ctx.runQuery(internal.agent.crons.listPage, {
          accountId: accountId,
          paginationOpts: options,
        }),
    });
  }
  if (req.method === "POST") {
    const cron = await ctx.runMutation(internal.agent.crons.create, {
      accountId: accountId,
      input: await req.json(),
    });
    await writeAudit(ctx, {
      accountId: accountId,
      actor: actor,
      action: "created",
      resource: { kind: "cron", id: cron.cronId, name: cron.name },
      summary: "Cron job created",
      detailsJson: auditDetailsJson({ cronId: cron.cronId }),
    });

    return json(cron, 201);
  }

  return methodNotAllowed(["GET", "POST"]);
}

async function handleCronRunsRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  cronId: string,
): Promise<Response> {
  if (req.method !== "GET") return methodNotAllowed(["GET", "POST"]);
  const ownedCronId = cronId as Id<"crons">;

  // A cron id that is not a real id reads as an empty list, not a 500.
  return collectionPage("runs", req, {
    all: () =>
      ctx
        .runQuery(internal.agent.crons.listRuns, {
          accountId: accountId,
          cronId: ownedCronId,
        })
        .catch(() => []),
    item: (record) => toCronRunResponse(record),
    page: (options) =>
      ctx
        .runQuery(internal.agent.crons.listRunsPage, {
          accountId: accountId,
          cronId: ownedCronId,
          paginationOpts: options,
        })
        .catch(() => ({ page: [], isDone: true, continueCursor: "" })),
  });
}

async function patchCronRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  cronId: string,
  role: RolePrincipal | undefined,
): Promise<Response> {
  const cron = await ctx.runMutation(internal.agent.crons.update, {
    accountId: accountId,
    cronId: cronId,
    patch: await req.json(),
    // A stage-pinned role may only move the job onto an agent of its stage.
    ...(role?.projectId && role.stageId
      ? { pin: { projectId: role.projectId, stageId: role.stageId } }
      : {}),
  });
  if (cron) {
    await writeAudit(ctx, {
      accountId: accountId,
      actor: actor,
      action: "updated",
      resource: { kind: "cron", id: cron.cronId, name: cron.name },
      summary: "Cron job updated",
      detailsJson: auditDetailsJson({ cronId: cronId }),
    });
  }

  return cron ? json(cron) : jsonError(404, "Cron job not found");
}

// A plan refusal's wait headers tell the client when to retry.
function refusalHeaders(source: Headers): Headers {
  const headers = new Headers({ "content-type": "application/json" });
  for (const [name, value] of source)
    if (name === "retry-after" || name.startsWith("ratelimit"))
      headers.set(name, value);

  return headers;
}
