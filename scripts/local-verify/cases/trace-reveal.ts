import { createHash, randomBytes } from "node:crypto";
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
// What Tempo keeps of one attribute by default.
const TEMPO_ATTRIBUTE_BYTES = 2048;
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
    const memberAuthId = seedMember(context, dir, orgId, "member");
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
        "model.response": "hmac-sha256:02",
        "model.response.sealed": sealTraceContent(
          scope,
          "model.response",
          `${SECRET_TEXT} `.repeat(1_000),
        ).slice(0, TEMPO_ATTRIBUTE_BYTES),
        "model.reasoning": "hmac-sha256:03",
        "model.reasoning.sealed": sealTraceContent(
          scope,
          "model.reasoning",
          "",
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
    assertStep(
      "an empty text shows as empty",
      opened["model.reasoning"] === "",
      owner,
    );
    const cut = String(opened["model.response"]);
    assertStep(
      "a value trace storage cut short opens up to the cut",
      cut.startsWith(SECRET_TEXT) && cut.endsWith("...[truncated]"),
      cut.slice(0, 80),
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
      "a stage ticket that names nobody is refused before the audit log",
      anonymous.startsWith("refused: "),
      anonymous,
    );

    const { support, reader } = await revealAsMembers(
      context,
      dir,
      orgId,
      payload.accountId,
      project,
      reveal,
    );

    const { events } = await account.audit.list({ limit: 500 });
    const rows = events.filter((event) => event.traceId === traceId);
    const asked = rows.map(
      ({ action, actor }) => `${action} ${actor.kind}:${actor.id ?? ""}`,
    );
    assertStep(
      "every reveal and refusal wrote one audit row naming who asked, the reveals what opened",
      JSON.stringify(asked.slice(1)) ===
        JSON.stringify([
          `trace.reveal_refused dashboardUser:${memberAuthId}`,
          `trace.revealed cli:${support}`,
          `trace.reveal_refused cli:${reader}`,
        ]) &&
        asked[0]?.startsWith("trace.revealed cli:") === true &&
        rows.every((row) => row.detailsJson?.includes(spanId)) &&
        rows
          .filter(({ action }) => action === "trace.revealed")
          .every(
            (row) =>
              JSON.parse(row.detailsJson ?? "{}").opened?.join() ===
              "tool.output,model.response",
          ),
      JSON.stringify(asked),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (previous) asAdmin("org/orgs:setActive", { orgId: previous._id });
    asAdmin("org/orgs:remove", { orgId: orgId });
  }
}

// `broods trace --json --reveal` as custom-role members: the same stage-session mint and reveal
// the command makes, minus the Tempo read this stack lacks. Returns who asked, for the audit check.
async function revealAsMembers(
  context: VerifyContext,
  dir: string,
  orgId: string,
  accountId: string,
  project: string,
  reveal: (token: string) => Promise<string>,
): Promise<{ support: string; reader: string }> {
  const support = memberLogin(context, dir, orgId, accountId, [
    "runs:read",
    "traces:reveal",
  ]);
  const reader = memberLogin(context, dir, orgId, accountId, ["runs:read"]);
  const asMember = (token: string): BroodsSyncClient =>
    new BroodsSyncClient({ baseUrl: context.edgeUrl, token: token });
  const deploy = await asMember(support.token)
    .putManifest(
      { version: 1, project: project, stage: "development", resources: [] },
      true,
    )
    .then(
      (): string => "deployed",
      (error: unknown): string => String(error),
    );
  assertStep(
    "a custom-role member's login is refused what has no policy action, a deploy",
    deploy.includes("Only an org owner or admin"),
    deploy,
  );
  const supportReveal = await context.measure(
    "reveal a step as a member whose role grants it",
    async (): Promise<string> =>
      reveal(
        (await asMember(support.token).mintStageSession(project, "development"))
          .token,
      ),
  );
  assertStep(
    "a member whose role grants traces:reveal opens the step from the CLI",
    (
      JSON.parse(
        supportReveal.startsWith("{") ? supportReveal : "{}",
      ) as Record<string, unknown>
    )["tool.output"] === SECRET_TEXT,
    supportReveal,
  );
  const readerReveal = await reveal(
    (await asMember(reader.token).mintStageSession(project, "development"))
      .token,
  );
  assertStep(
    "a member whose role lacks traces:reveal is refused from the CLI",
    readerReveal.startsWith("refused: ") && readerReveal.endsWith(REFUSAL),
    readerReveal,
  );

  return { support: support.authId, reader: reader.authId };
}

// A member of the org, as an accepted invitation leaves one, with a custom role when given.
export function seedMember(
  context: VerifyContext,
  dir: string,
  orgId: string,
  name: string,
  roleId?: string,
): string {
  const authId = `${name}-${context.runId}`;
  const userId = importRow(context, dir, "users", "authId", {
    authId: authId,
    email: `${authId}@example.com`,
    name: name,
    plan: "free",
    activeOrgId: orgId,
  });
  const memberId = importRow(context, dir, "orgMembers", "userId", {
    orgId: orgId,
    userId: userId,
    role: "member",
    ...(roleId ? { roleId: roleId } : {}),
    createdAt: Date.now(),
  });
  assertStep(`${name} joins the org`, memberId !== "", authId);

  return authId;
}

// A member whose custom role holds one org-wide policy, and the `bcli_` login they would hold.
// The self-hosted stack signs in only its admin, so the login is stored as approval leaves it.
function memberLogin(
  context: VerifyContext,
  dir: string,
  orgId: string,
  accountId: string,
  actions: string[],
): { authId: string; token: string } {
  const name = `role-${actions.join("-").replaceAll(":", "_")}`;
  const policyId = importRow(context, dir, "agentPolicies", "name", {
    accountId: accountId,
    name: `${name}-${context.runId}`,
    document: {
      version: 1,
      mode: "enforce",
      rules: [{ id: "r", effect: "allow", actions: actions }],
    },
    status: "active",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  const roleId = importRow(context, dir, "orgRoles", "name", {
    orgId: orgId,
    name: `${name}-${context.runId}`,
    policyIds: [policyId],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  const authId = seedMember(context, dir, orgId, name, roleId);
  const token = `bcli_${randomBytes(32).toString("base64url")}`;
  importRow(context, dir, "cliTokens", "tokenHash", {
    tokenHash: createHash("sha256").update(token).digest("hex"),
    authId: authId,
    orgId: orgId,
    accountId: accountId,
    status: "active",
    expiresAt: Date.now() + 60 * 60_000,
    createdAt: Date.now(),
  });

  return { authId: authId, token: token };
}

// Appends one row and returns its id, found again by a field unique to this run.
export function importRow(
  context: VerifyContext,
  dir: string,
  table: string,
  key: string,
  row: Record<string, unknown>,
): string {
  const file = join(dir, `${table}.jsonl`);
  writeFileSync(file, `${JSON.stringify(row)}\n`);
  const imported = context.convex([
    "import",
    "--append",
    "--table",
    table,
    file,
  ]);
  assertStep(
    `a ${table} row is imported`,
    imported.ok,
    imported.output.slice(-300),
  );
  const rows = convexOutputJson(
    context.convex(["data", table, "--format", "json", "--limit", "1000"])
      .output,
  ) as (Record<string, unknown> & { _id: string })[];

  return rows.find((entry) => entry[key] === row[key])?._id ?? "";
}
