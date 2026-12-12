import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { sealTraceContent } from "../../../../apps/core/src/harness/trace-content.ts";
import { handleTraceRevealRequest } from "../../../../apps/core/src/harness/trace-reveal.ts";
import * as auth from "../../../../apps/core/src/shared/auth.ts";
import type { CoreRequest } from "../../../../apps/core/src/shared/http.ts";
import { sealStageSessionTicket } from "../../../../packages/convex/model/stageSessionTicket.ts";
import {
  resetStorageForTests,
  setStorageForTests,
  type TraceRevealInput,
} from "../../../../apps/core/src/shared/storage.ts";

type StorageArg = Parameters<typeof setStorageForTests>[0];
type Context = NonNullable<Awaited<ReturnType<typeof auth.resolveBearerAuth>>>;

const TRACE_ID = "a".repeat(32);
const SPAN_ID = "b".repeat(16);
const ACCOUNT = { accountId: "acct_1", status: "active", config: {} };
const SCOPE = {
  accountId: "acct_1",
  endpointId: "stage-0000abcd",
  traceId: TRACE_ID,
  spanId: SPAN_ID,
};
const TICKET: Context = {
  kind: "deployment",
  account: ACCOUNT as unknown as Context["account"],
  endpointId: "stage-0000abcd",
  projectSlug: "tracy",
  stageSlug: "development",
  stageTicket: {
    projectId: "proj_1",
    stageId: "stage_1",
    sandboxWrite: false,
    viewer: { kind: "dashboardUser", authId: "user_1" },
    expiresAt: Date.now() + 60_000,
  },
};
const VIEWER = { kind: "dashboardUser" as const, authId: "user_1" };
const originalSecret = process.env.STAGE_TICKET_SECRET;
const originalAdmin = process.env.ADMIN_ACCOUNT_SECRET;

let audits: TraceRevealInput[] = [];
let decision: boolean | Error = true;
let spy: { mockRestore: () => void } | undefined;
let bearer: string | undefined;

function request(body: unknown, method = "POST"): CoreRequest {
  return {
    method: method,
    path: `/v1/traces/${TRACE_ID}/reveal`,
    search: "",
    query: new URLSearchParams(),
    headers: bearer === undefined ? {} : { authorization: `Bearer ${bearer}` },
    body: typeof body === "string" ? body : JSON.stringify(body),
    clientIp: "127.0.0.1",
  };
}

function signedIn(context: Context | null): void {
  bearer = "mocked";
  spy = spyOn(auth, "resolveBearerAuth").mockResolvedValue(context);
}

// A real stage ticket, as the dashboard's or `broods login`'s mint seals it.
async function ticket(viewer?: typeof VIEWER): Promise<void> {
  bearer = await sealStageSessionTicket(
    {
      accountId: "acct_1",
      endpointId: "stage-0000abcd",
      projectId: "proj_1",
      projectSlug: "tracy",
      stageId: "stage_1",
      stageSlug: "development",
      ...(viewer ? { viewer: viewer } : {}),
      expiresAt: Date.now() + 60_000,
    },
    "stage-secret",
  );
}

beforeEach((): void => {
  process.env.STAGE_TICKET_SECRET = "stage-secret";
  process.env.ADMIN_ACCOUNT_SECRET = "admin-secret";
  audits = [];
  decision = true;
  setStorageForTests({
    accounts: { getById: async (): Promise<unknown> => ACCOUNT },
    auditLedger: {
      append: async (): Promise<void> => {},
      recordTraceReveal: async (input: TraceRevealInput): Promise<boolean> => {
        audits.push(input);
        if (decision instanceof Error) throw decision;

        return decision;
      },
    },
  } as unknown as StorageArg);
});

afterEach((): void => {
  spy?.mockRestore();
  spy = undefined;
  if (originalSecret === undefined) delete process.env.STAGE_TICKET_SECRET;
  else process.env.STAGE_TICKET_SECRET = originalSecret;
  if (originalAdmin === undefined) delete process.env.ADMIN_ACCOUNT_SECRET;
  else process.env.ADMIN_ACCOUNT_SECRET = originalAdmin;
  setStorageForTests(null);
  resetStorageForTests();
});

describe("handleTraceRevealRequest", (): void => {
  test("opens a permitted viewer's step after auditing which fields opened", async (): Promise<void> => {
    await ticket(VIEWER);
    const response = await handleTraceRevealRequest(
      request({
        spanId: SPAN_ID,
        sealed: {
          "tool.output": sealTraceContent(SCOPE, "tool.output", "balance 42"),
          "tool.input": sealTraceContent(
            { ...SCOPE, spanId: "c".repeat(16) },
            "tool.input",
            "elsewhere",
          ),
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      traceId: TRACE_ID,
      spanId: SPAN_ID,
      revealed: { "tool.output": "balance 42", "tool.input": null },
    });
    expect(audits).toEqual([
      {
        accountId: "acct_1",
        projectId: "proj_1",
        stageId: "stage_1",
        traceId: TRACE_ID,
        spanId: SPAN_ID,
        fields: ["tool.output", "tool.input"],
        opened: ["tool.output"],
        actor: { kind: "dashboardUser", id: "user_1" },
        viewerAuthId: "user_1",
      },
    ]);
  });

  test("refuses a viewer without the permission, after auditing the refusal", async (): Promise<void> => {
    await ticket(VIEWER);
    decision = false;
    const response = await handleTraceRevealRequest(
      request({
        spanId: SPAN_ID,
        sealed: {
          error: sealTraceContent(SCOPE, "error", "card declined"),
        },
      }),
    );

    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toContain(
      "You can't see sensitive trace content in project tracy (stage development)",
    );
    expect(JSON.stringify(body)).not.toContain("card declined");
    expect(audits.map((audit) => audit.opened)).toEqual([["error"]]);
  });

  test("reveals nothing when the audit row cannot be written", async (): Promise<void> => {
    await ticket(VIEWER);
    decision = new Error("convex down");
    const response = await handleTraceRevealRequest(
      request({
        spanId: SPAN_ID,
        sealed: {
          "tool.output": sealTraceContent(SCOPE, "tool.output", "balance 42"),
        },
      }),
    );

    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("balance 42");
  });

  test("refuses and logs credentials that name no person", async (): Promise<void> => {
    const account = ACCOUNT as unknown as Context["account"];
    const contexts: Context[] = [
      { ...TICKET, stageTicket: undefined },
      {
        kind: "role",
        account: account,
        role: {
          accountId: "acct_1",
          roleId: "role_1",
          policy: { version: 1, rules: [] },
          projectId: "proj_1",
          stageId: "stage_1",
        },
      } as Context,
      { kind: "account", account: account },
      { kind: "agent", account: account, agentId: "agent_1" },
    ];
    decision = false;
    // A real ticket minted before tickets named their viewer.
    await ticket();
    expect(
      (
        await handleTraceRevealRequest(
          request({
            spanId: SPAN_ID,
            sealed: { "tool.output": "aes-256-gcm:x.y" },
          }),
        )
      ).status,
    ).toBe(403);
    for (const context of contexts) {
      spy?.mockRestore();
      signedIn(context);
      const response = await handleTraceRevealRequest(
        request({
          spanId: SPAN_ID,
          sealed: { "tool.output": "aes-256-gcm:x.y" },
        }),
      );
      expect(response.status).toBe(403);
    }

    expect(audits.map((audit) => audit.actor)).toEqual([
      { kind: "deployKey", id: "stage-0000abcd" },
      { kind: "deployKey", id: "stage-0000abcd" },
      { kind: "role", id: "role_1" },
      { kind: "apiAccountSecret" },
      { kind: "agent", id: "agent_1" },
    ]);
    expect(audits.map((audit) => audit.viewerAuthId)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  test("refuses the admin key with no audit row, a missing credential, a bad body and a GET", async (): Promise<void> => {
    bearer = "admin-secret";
    expect(
      (await handleTraceRevealRequest(request({ spanId: SPAN_ID, sealed: {} })))
        .status,
    ).toBe(403);
    bearer = undefined;
    expect(
      (await handleTraceRevealRequest(request({ spanId: SPAN_ID, sealed: {} })))
        .status,
    ).toBe(401);
    await ticket(VIEWER);
    expect(
      (await handleTraceRevealRequest(request({ spanId: "short", sealed: {} })))
        .status,
    ).toBe(400);
    expect((await handleTraceRevealRequest(request("{not json"))).status).toBe(
      400,
    );
    expect((await handleTraceRevealRequest(request({}, "GET"))).status).toBe(
      405,
    );
    expect(audits).toEqual([]);
  });
});
