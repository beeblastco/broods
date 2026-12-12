import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealTraceContent } from "../../../apps/core/src/harness/trace-content.ts";
import { BroodsAccountClient } from "../../../packages/broods/src/account.ts";
import type { ObservabilitySpanRow } from "../../../packages/broods/src/observability-contracts.ts";
import {
  revealObservabilityTrace,
  TraceRevealRefusedError,
} from "../../../packages/broods/src/observability-client.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import {
  base64UrlToBytes,
  sealStageSessionTicket,
  type StageSessionTicket,
} from "../../../packages/convex/model/stageSessionTicket.ts";
import {
  adminRun,
  assertStep,
  cliLogin,
  convexOutputJson,
  convexResult,
  SELF_HOST_IDENTITY,
  type VerifyContext,
} from "../harness.ts";

const SECRET_TEXT = "balance 4242.17";
const REFUSAL = `Ask an owner or admin for "See sensitive trace content".`;

// No NATS or Tempo here, so the step is one core sealed the way a run does; the run's own
// spans are proven in apps/core/tests/sensitive-trace.test.ts.
export async function traceReveal(context: VerifyContext): Promise<void> {
  const asAdmin = (fn: string, args: Record<string, unknown>): unknown =>
    convexResult(
      context,
      fn,
      args,
      `${fn} answers the admin`,
      SELF_HOST_IDENTITY,
    );
  asAdmin("user:ensureSynced", {});
  const previous = asAdmin("dashboardReads:activeOrg", {}) as {
    _id: string;
  } | null;
  const orgId = String(
    asAdmin("org/orgs:create", { name: `reveal-${context.runId}` }),
  );
  const dir = mkdtempSync(join(tmpdir(), "broods-trace-reveal-"));
  try {
    asAdmin("org/orgs:setActive", { orgId: orgId });
    context.convex(adminRun("org/lifecycle:provision", { orgId: orgId }));
    const project = `reveal-${context.runId}`;
    asAdmin("project:create", { name: project });
    const login = await cliLogin(context);
    const sync = new BroodsSyncClient({
      baseUrl: context.edgeUrl,
      token: login,
    });
    const synced = await sync.putManifest(
      {
        version: 1,
        project: project,
        stage: "development",
        resources: [
          {
            kind: "mcp",
            name: "ledger",
            config: {
              transport: "http",
              url: "https://example.com/ledger/mcp",
              sensitive: "hash-only",
            },
          },
        ],
      },
      true,
    );
    const account = new BroodsAccountClient({
      baseUrl: context.edgeUrl,
      sessionToken: login,
    });
    const ledger = await account.getMcp(synced.ids.mcp.ledger ?? "");
    assertStep(
      'a server keeps sensitive: "hash-only" through a sync',
      ledger?.sensitive === "hash-only",
      JSON.stringify(ledger),
    );

    // The CLI's own ticket: minted by Convex for this owner's `broods login`.
    const ownerTicket = await sync.mintStageSession(project, "development");
    const payload = JSON.parse(
      new TextDecoder().decode(
        base64UrlToBytes(ownerTicket.token.slice(5).split(".")[0] ?? ""),
      ),
    ) as StageSessionTicket;
    assertStep(
      "a login's stage ticket names who it is for",
      payload.viewer?.kind === "cli",
      JSON.stringify(payload.viewer),
    );
    const memberAuthId = seedMember(context, dir, orgId);
    const { viewer: _cliViewer, ...unnamed } = payload;
    const ticket = (viewer?: StageSessionTicket["viewer"]): Promise<string> =>
      sealStageSessionTicket(
        { ...unnamed, ...(viewer ? { viewer: viewer } : {}) },
        context.stageTicketSecret,
      );

    process.env.STAGE_TICKET_SECRET ??= context.stageTicketSecret;
    const traceId = crypto.randomUUID().replaceAll("-", "");
    const spanId = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    const scope = {
      accountId: payload.accountId,
      endpointId: payload.endpointId,
      traceId: traceId,
      spanId: spanId,
    };
    const step: ObservabilitySpanRow = {
      traceId: traceId,
      spanId: spanId,
      name: "tool.call",
      kind: "tool.call",
      startTimeMs: Date.now(),
      endTimeMs: Date.now(),
      durationMs: 0,
      status: "ok",
      attributes: {
        "tool.name": "bank__get_balance",
        "tool.output": "hmac-sha256:00",
        "tool.output.sealed": sealTraceContent(
          scope,
          "tool.output",
          SECRET_TEXT,
        ),
        "tool.input": "hmac-sha256:01",
        // Sealed for another step: it must not open here.
        "tool.input.sealed": sealTraceContent(
          { ...scope, spanId: "f".repeat(16) },
          "tool.input",
          SECRET_TEXT,
        ),
      },
    };
    const reveal = async (token: string): Promise<string> =>
      await revealObservabilityTrace(
        {
          baseUrl: context.edgeUrl,
          credential: async (): Promise<string> => token,
        },
        traceId,
        [step],
      ).then(
        ({ spans }): string => JSON.stringify(spans[0]?.attributes),
        (error: unknown): string =>
          error instanceof TraceRevealRefusedError
            ? `refused: ${error.message}`
            : `failed: ${String(error)}`,
      );

    const owner = await context.measure("reveal a step as the owner", () =>
      reveal(ownerTicket.token),
    );
    const opened = JSON.parse(owner.startsWith("{") ? owner : "{}") as Record<
      string,
      unknown
    >;
    assertStep(
      "the owner's reveal opens the step and nothing sealed for another",
      opened["tool.output"] === SECRET_TEXT &&
        opened["tool.input"] === "hmac-sha256:01" &&
        !Object.keys(opened).some((key) => key.endsWith(".sealed")),
      owner,
    );
    const member = await reveal(
      await ticket({ kind: "dashboardUser", authId: memberAuthId }),
    );
    assertStep(
      "a member without the permission is refused and told whom to ask",
      member.startsWith("refused: ") && member.endsWith(REFUSAL),
      member,
    );
    const anonymous = await reveal(await ticket());
    assertStep(
      "a stage ticket that names nobody is refused",
      anonymous.startsWith("refused: "),
      anonymous,
    );

    const { events } = await account.audit.list({ limit: 500 });
    const rows = events.filter((event) => event.traceId === traceId);
    assertStep(
      "the reveal and both refusals each wrote one audit row, the reveal naming what opened",
      JSON.stringify(rows.map((row) => row.action)) ===
        JSON.stringify([
          "trace.revealed",
          "trace.reveal_refused",
          "trace.reveal_refused",
        ]) &&
        rows[0]?.actor.kind === "cli" &&
        rows[1]?.actor.id === memberAuthId &&
        rows.every((row) => row.detailsJson?.includes(spanId)) &&
        JSON.parse(rows[0]?.detailsJson ?? "{}").opened?.join() ===
          "tool.output",
      JSON.stringify(rows.map((row) => [row.action, row.actor])),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (previous) asAdmin("org/orgs:setActive", { orgId: previous._id });
    asAdmin("org/orgs:remove", { orgId: orgId });
  }
}

// A plain member of the org, as an accepted invitation leaves one.
function seedMember(
  context: VerifyContext,
  dir: string,
  orgId: string,
): string {
  const authId = `member-${context.runId}`;
  const usersFile = join(dir, "users.jsonl");
  writeFileSync(
    usersFile,
    `${JSON.stringify({
      authId: authId,
      email: `${authId}@example.com`,
      name: "Member",
      plan: "free",
      activeOrgId: orgId,
    })}\n`,
  );
  context.convex(["import", "--append", "--table", "users", usersFile]);
  const users = convexOutputJson(
    context.convex(["data", "users", "--format", "json", "--limit", "1000"])
      .output,
  ) as { _id: string; authId: string }[];
  const userId = users.find((user) => user.authId === authId)?._id ?? "";
  const membersFile = join(dir, "members.jsonl");
  writeFileSync(
    membersFile,
    `${JSON.stringify({
      orgId: orgId,
      userId: userId,
      role: "member",
      createdAt: Date.now(),
    })}\n`,
  );
  const imported = context.convex([
    "import",
    "--append",
    "--table",
    "orgMembers",
    membersFile,
  ]);
  assertStep(
    "a plain member joins the org",
    userId !== "" && imported.ok,
    imported.output.slice(-300),
  );

  return authId;
}
