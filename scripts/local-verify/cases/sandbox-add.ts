import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { BroodsAccountClient } from "../../../packages/broods/src/account.ts";
import {
  assertStep,
  cliLogin,
  convexResult,
  SELF_HOST_IDENTITY,
  type VerifyContext,
} from "../harness.ts";
import { importRow } from "./trace-reveal.ts";

const CLI = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "packages",
  "broods",
  "src",
  "cli",
  "index.ts",
);

const MCP_PROTOCOL_VERSION = "2026-07-28";

type SandboxAnswer = {
  name?: string;
  config?: { envVars?: Record<string, unknown>; timeout?: number };
};

/** `broods sandbox add`, `terminate` and `broods mcp` through the edge, on a `broods login`. */
export async function sandboxAdd(context: VerifyContext): Promise<void> {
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
    asAdmin("org/orgs:create", { name: `sandbox-add-${context.runId}` }),
  );
  const otherOrgId = String(
    asAdmin("org/orgs:create", { name: `sandbox-other-${context.runId}` }),
  );
  const cwd = mkdtempSync(join(tmpdir(), "broods-sandbox-add-"));
  try {
    asAdmin("org/orgs:setActive", { orgId: orgId });
    const { secret } = asAdmin("org/lifecycle:provision", {
      orgId: orgId,
    }) as { secret: string };
    const project = `sandbox-add-${context.runId}`;
    const projectId = asAdmin("project:create", { name: project });
    const token = await cliLogin(context);
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !name.startsWith("BROODS_"),
      ),
    );
    const sandboxCli = (...args: string[]): { ok: boolean; output: string } => {
      const result = spawnSync("bun", [CLI, "sandbox", ...args], {
        cwd: cwd,
        encoding: "utf8",
        env: {
          ...env,
          BROODS_BASE_URL: context.edgeUrl,
          BROODS_PROJECT: project,
          BROODS_TOKEN: token,
          NO_COLOR: "1",
        },
      });

      return {
        ok: result.status === 0,
        output: `${result.stdout}${result.stderr}`.slice(-600),
      };
    };
    const add = (...args: string[]): ReturnType<typeof sandboxCli> =>
      sandboxCli("add", ...args);

    const added = await context.measure(
      "broods sandbox add",
      async (): Promise<{ ok: boolean; output: string }> => add("builder"),
    );
    assertStep(
      "broods sandbox add adds builder",
      added.ok && added.output.includes("Added sandbox builder"),
      added.output,
    );
    const [stage] = asAdmin("dashboardReads:stages", {
      projectId: projectId,
    }) as Array<{ _id: string }>;
    const scope = { projectId: projectId, stageId: stage?._id };
    const [card] = (
      asAdmin("canvas:getByProject", scope) as {
        nodes: Array<{ data: Record<string, unknown> }>;
      }
    ).nodes;
    if (!card) throw new Error("broods sandbox add drew no card");
    const sandbox = async (
      method: "GET" | "PATCH",
      body?: Record<string, unknown>,
    ): Promise<SandboxAnswer> => {
      const response = await fetch(
        `${context.edgeUrl}/v1/sandboxes/${String(card.data.resourceId)}`,
        {
          method: method,
          headers: {
            authorization: `Bearer ${secret}`,
            "content-type": "application/json",
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        },
      );

      return (await response.json()) as SandboxAnswer;
    };
    await sandbox("PATCH", {
      config: { envVars: { API_KEY: "kept" }, timeout: 60 },
    });
    asAdmin("canvas:saveLayout", {
      ...scope,
      nodes: [{ ...card, data: { ...card.data, label: "renamed" } }],
      edges: [],
    });
    const renamed = await sandbox("GET");
    assertStep(
      "renaming a sandbox card keeps its variables and timeout",
      renamed.name === "renamed" &&
        renamed.config?.timeout === 60 &&
        "API_KEY" in (renamed.config?.envVars ?? {}),
      JSON.stringify(renamed),
    );
    const repeated = add("renamed");
    assertStep(
      "a second sandbox of the same name is refused",
      !repeated.ok && repeated.output.includes("already exists"),
      repeated.output,
    );
    const unknownAgent = add("tester", "--agent", "missing");
    assertStep(
      "an agent the stage does not have is refused",
      !unknownAgent.ok && unknownAgent.output.includes("not found"),
      unknownAgent.output,
    );

    const { accountId } = await new BroodsAccountClient({
      baseUrl: context.edgeUrl,
      sessionToken: token,
    }).getAccount();
    const sandboxId = String(card.data.resourceId);
    const reservationKey = `login-${context.runId}`;
    importRow(context, cwd, "sandboxInstances", "reservationKey", {
      accountId: accountId,
      ...scope,
      provider: "lambda",
      reservationKey: reservationKey,
      sandboxConfigId: sandboxId,
      externalId: `gone-${context.runId}`,
      name: "renamed",
      status: "suspended",
      specs: { vcpu: 1, memoryMb: 2048 },
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    });
    asAdmin("stage:create", { projectId: projectId, name: "staging" });
    checkInstances(sandboxCli, sandboxId, reservationKey);
    const held = (): number =>
      (
        convexResult(
          context,
          "sandbox/instances:listForAccount",
          { accountId: accountId },
          "read the account's machines",
        ) as unknown[]
      ).length;
    const exec = await fetch(
      `${context.edgeUrl}/v1/sandboxes/${sandboxId}/exec`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ reservationKey: reservationKey, code: "id" }),
      },
    );
    const execAnswer = await exec.text();
    assertStep(
      "a broods login cannot run code in a sandbox",
      exec.status === 403 &&
        execAnswer.includes("A broods login cannot use exec") &&
        held() === 1,
      `${exec.status} ${execAnswer}`,
    );
    const terminated = sandboxCli(
      "terminate",
      "renamed",
      "--key",
      reservationKey,
      "--yes",
    );
    assertStep(
      "broods sandbox terminate works on an owner's login",
      terminated.ok && terminated.output.includes("terminated") && held() === 0,
      terminated.output,
    );
    importRow(context, cwd, "sandboxInstances", "reservationKey", {
      accountId: accountId,
      ...scope,
      provider: "lambda",
      reservationKey: "temporary-" + context.runId,
      sandboxConfigId: sandboxId,
      externalId: "one-call-" + context.runId,
      ephemeral: true,
      name: "one-call",
      status: "running",
      specs: { vcpu: 1, memoryMb: 2048 },
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    });
    asAdmin("org/lifecycle:provision", { orgId: otherOrgId });
    await mcpOnLogin(
      cwd,
      {
        ...env,
        BROODS_BASE_URL: context.edgeUrl,
        BROODS_TOKEN: token,
        BROODS_PROJECT: project,
        BROODS_STAGE: "development",
      },
      async (): Promise<void> => {
        const moved = await fetch(`${context.edgeUrl}/v1/account/onboarding`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ orgId: otherOrgId }),
        });
        assertStep(
          "another terminal moves the login to a second org",
          moved.ok,
          `${moved.status}`,
        );
      },
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    asAdmin("org/orgs:remove", { orgId: otherOrgId });
    if (previous) asAdmin("org/orgs:setActive", { orgId: previous._id });
    asAdmin("org/orgs:remove", { orgId: orgId });
  }
}

/** `broods mcp` with only a login makes and deletes a sandbox, until the login changes org. */
async function mcpOnLogin(
  cwd: string,
  env: NodeJS.ProcessEnv,
  moveLogin: () => Promise<void>,
): Promise<void> {
  const server = spawn("bun", [CLI, "mcp"], {
    cwd: cwd,
    env: env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: server.stdout })[
    Symbol.asyncIterator
  ]();
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; text: string }> => {
    const request = {
      jsonrpc: "2.0",
      id: name,
      method: "tools/call",
      params: {
        name: name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": {
            name: "local-verify",
            version: "1",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    };
    server.stdin.write(`${JSON.stringify(request)}\n`);
    const line = await lines.next();
    if (line.done) throw new Error(`broods mcp closed before ${name} answered`);
    const { result } = JSON.parse(line.value) as {
      result?: { content: Array<{ text: string }>; isError?: boolean };
    };

    return {
      ok: result !== undefined && result.isError !== true,
      text: result?.content[0]?.text ?? line.value,
    };
  };
  const timer = setTimeout((): void => {
    server.kill();
  }, 30_000);
  try {
    const listed = await call("sandbox-action", { action: "list" });
    assertStep(
      "MCP shows a temporary instance without a reservation key",
      listed.ok &&
        listed.text.includes("one-call") &&
        !listed.text.includes("reservationKey") &&
        !listed.text.includes("sandboxId"),
      listed.text,
    );
    const made = await call("create-resource", {
      resource: "sandbox",
      body: { name: "from-mcp", config: { provider: "lambda" } },
    });
    assertStep("broods mcp on a login creates a sandbox", made.ok, made.text);
    const { sandboxId } = JSON.parse(made.text) as { sandboxId: string };
    const terminal = await call("sandbox-action", {
      action: "open-terminal",
      sandboxId: sandboxId,
      reservationKey: "none",
    });
    assertStep(
      "broods mcp on a login cannot open a terminal",
      !terminal.ok &&
        terminal.text.includes("A broods login cannot use terminal"),
      terminal.text,
    );
    const deleted = await call("delete-resource", {
      resource: "sandbox",
      id: sandboxId,
      confirm: true,
    });
    assertStep(
      "broods mcp on a login deletes a sandbox",
      deleted.ok,
      deleted.text,
    );
    await moveLogin();
    for (const [tool, args] of [
      [
        "create-resource",
        {
          resource: "sandbox",
          body: { name: "astray", config: { provider: "lambda" } },
        },
      ],
      ["create-project", { name: "astray" }],
    ] as const) {
      const astray = await call(tool, args);
      assertStep(
        `broods mcp refuses ${tool} once its login changed org`,
        !astray.ok && astray.text.includes("switched to another organization"),
        astray.text,
      );
    }
  } finally {
    clearTimeout(timer);
    server.kill();
  }
}

function checkInstances(
  sandboxCli: (...args: string[]) => { ok: boolean; output: string },
  sandboxId: string,
  reservationKey: string,
): void {
  const live = sandboxCli("instances", "--stage", "development");
  assertStep(
    "a login can discover a suspended reservation in its stage",
    live.ok &&
      live.output.includes(reservationKey) &&
      live.output.includes(sandboxId) &&
      live.output.includes("suspended"),
    live.output,
  );
  const staging = sandboxCli("instances", "--stage", "staging");
  assertStep(
    "a second stage cannot see the development reservation",
    staging.ok &&
      JSON.stringify(JSON.parse(staging.output)) === '{"instances":[]}',
    staging.output,
  );
  const missing = sandboxCli("instances", "--stage", "missing");
  assertStep(
    "an unknown stage never falls back to the account",
    !missing.ok &&
      !missing.output.includes(reservationKey) &&
      missing.output.includes("404"),
    missing.output,
  );
}
