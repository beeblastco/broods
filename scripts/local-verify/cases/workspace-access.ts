import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { CreatedWorkspaceMountToken } from "../../../packages/broods/src/account.ts";
import { broodsCli } from "../cli.ts";
import {
  assertStep,
  connectMachine,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";
import { broodsMcpTools } from "../mcp-client.ts";
import { mountWithToken } from "./workspace-mount-token.ts";

// Byeol's access rules through Broods: an immutable workspace refuses every writer, a one-use
// token mounts once, and an address list keeps outside mounts out but never a sandbox's.
export async function workspaceAccess(context: VerifyContext): Promise<void> {
  const usage = spawnSync(context.byeol.bin, ["token"], {
    encoding: "utf8",
    env: { ...process.env, BYEOL_TOKEN_SECRET: "x" },
  });
  if (!`${usage.stdout}${usage.stderr}`.includes("anywhere")) {
    console.log(
      "  skip immutable workspaces, one-use tokens and address lists: this Byeol has none yet",
    );

    return;
  }
  const { workspaceId } = await context.account.createWorkspace({
    name: `access-${context.runId}`,
  });
  await context.account.writeWorkspaceFile(workspaceId, "a.txt", "before\n");
  await immutable(context, workspaceId);
  const scratch = mkdtempSync(join(tmpdir(), "broods-access-"));
  try {
    await oneUse(context, workspaceId, scratch);
    await addressList(context, workspaceId, scratch);
  } finally {
    for (const name of ["first", "second", "outside"])
      unmountWorkspace(join(scratch, name));
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function immutable(
  context: VerifyContext,
  workspaceId: string,
): Promise<void> {
  const tools = await broodsMcpTools(context);
  try {
    const frozen = await tools.call("workspace-files", {
      action: "immutable",
      workspaceId: workspaceId,
      immutable: true,
    });
    const refused = await context.account
      .writeWorkspaceFile(workspaceId, "a.txt", "changed\n")
      .then(
        (): string => "written",
        (error: unknown): string => String(error),
      );
    const status = (await context.account.getWorkspace(workspaceId))?.status;
    const unset = await broodsCli(context, [
      "workspace",
      "immutable",
      workspaceId,
      "off",
    ]);
    await context.account.writeWorkspaceFile(workspaceId, "a.txt", "after\n");
    const read = await context.account.readWorkspaceFile(workspaceId, "a.txt");
    assertStep(
      "an immutable workspace (set over MCP) refuses a write and shows it, and writes again once broods workspace immutable off",
      !frozen.isError &&
        unset.status === 0 &&
        refused.includes("immutable") &&
        status?.immutable === true &&
        (await read?.text()) === "after\n",
      `${frozen.text} | ${refused} | ${JSON.stringify(status)} | ${unset.stderr}`,
    );
  } finally {
    await tools.close();
  }
}

async function oneUse(
  context: VerifyContext,
  workspaceId: string,
  scratch: string,
): Promise<void> {
  const token = await cliToken(context, workspaceId, ["--once"]);
  const first = mountWithToken(
    context.byeol.bin,
    token.server,
    token.token,
    join(scratch, "first"),
  );
  const second = mountWithToken(
    context.byeol.bin,
    token.server,
    token.token,
    join(scratch, "second"),
  );
  assertStep(
    "a one-use token from broods workspace token create --once mounts once and refuses a second mount",
    token.once === true && first.ok && !second.ok,
    `${first.detail} | ${second.detail}`,
  );
  unmountWorkspace(join(scratch, "first"));
}

// The list belongs to the disk; a sandbox's token carries `anywhere` and still mounts.
async function addressList(
  context: VerifyContext,
  workspaceId: string,
  scratch: string,
): Promise<void> {
  const fenced = await cliToken(context, workspaceId, [
    "--allowed-ip",
    "203.0.113.0/24",
  ]);
  const outside = mountWithToken(
    context.byeol.bin,
    fenced.server,
    fenced.token,
    join(scratch, "outside"),
  );
  const path = process.env.PATH;
  process.env.PATH = `${dirname(context.byeol.bin)}:${path}`;
  const machine = await connectMachine(context, {
    computer: false,
    name: `access-${context.runId}`,
  });
  try {
    const inside = await context.account.execWorkspace(
      workspaceId,
      "cat a.txt",
      { sandbox: machine.sandboxId },
    );
    assertStep(
      "an address list keeps an outside mount from elsewhere out, and a sandbox's mount in",
      JSON.stringify(fenced.allowedIps) === '["203.0.113.0/24"]' &&
        !outside.ok &&
        inside.ok &&
        inside.stdout === "after\n",
      `${outside.detail} | ${JSON.stringify(inside)}`,
    );
  } finally {
    await machine.stop();
    process.env.PATH = path;
    await context.account.createWorkspaceMountToken(workspaceId, {
      name: "open",
      allowedIps: [],
      ttlSeconds: 1,
    });
  }
}

async function cliToken(
  context: VerifyContext,
  workspaceId: string,
  flags: string[],
): Promise<CreatedWorkspaceMountToken> {
  const created = await broodsCli(context, [
    "workspace",
    "token",
    "create",
    workspaceId,
    ...flags,
  ]);
  if (created.status !== 0)
    throw new Error(`broods workspace token create failed: ${created.stderr}`);

  return JSON.parse(created.stdout) as CreatedWorkspaceMountToken;
}
