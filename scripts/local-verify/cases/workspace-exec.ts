import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { BroodsAccountApiError } from "../../../packages/broods/src/account.ts";
import { broodsCli } from "../cli.ts";
import {
  assertStep,
  connectMachine,
  mountsUnder,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";
import { broodsMcpTools } from "../mcp-client.ts";

const MACHINE_MOUNTS = join(homedir(), ".broods", "workspaces");
const EXEC_ROOT = join(process.env.TMPDIR ?? "/tmp", "broods-exec");

// One-shot commands on workspaces: a write the next call reads, a read-only mount, and a
// missing workspace that mounts nothing, on the SDK, CLI and MCP.
export async function workspaceExec(context: VerifyContext): Promise<void> {
  const name = `exec-${context.runId}`;
  const [{ workspaceId: notes }, { workspaceId: handbook }] = await Promise.all(
    [
      context.account.createWorkspace({ name: `${name}-notes` }),
      context.account.createWorkspace({ name: `${name}-handbook` }),
    ],
  );
  await context.account.writeWorkspaceFile(handbook, "policy.md", "be kind\n");
  const before = new Set(mountsUnder(MACHINE_MOUNTS));
  const path = process.env.PATH;
  // The daemon runs in this process, so its shell finds `byeol` where the stack's binary is.
  process.env.PATH = `${dirname(context.byeol.bin)}:${path}`;
  const machine = await connectMachine(context, {
    computer: false,
    name: name,
  });
  const sandbox = { sandbox: machine.sandboxId };
  try {
    const write = await context.measure("exec writes a file", () =>
      context.account.execWorkspace(notes, "echo hello > note.txt", {
        ...sandbox,
        listChanges: true,
      }),
    );
    assertStep(
      "an exec writes a file, lists it as changed and reports its timing",
      write.ok &&
        write.exitCode === 0 &&
        JSON.stringify(write.changedPaths) === '["note.txt"]' &&
        typeof write.timing.commandMs === "number" &&
        write.timing.totalMs >= (write.timing.commandMs ?? 0),
      JSON.stringify(write),
    );
    const read = await context.account.execWorkspace(
      notes,
      "cat note.txt",
      sandbox,
    );
    const stored = await context.account.readWorkspaceFile(notes, "note.txt");
    assertStep(
      "the next exec and the files API read what it wrote",
      read.stdout === "hello\n" && (await stored?.text()) === "hello\n",
      JSON.stringify(read),
    );

    const copy = await context.measure("exec on two workspaces", () =>
      context.account.execWorkspaces(
        "cp ref/policy.md out/policy.md",
        { out: notes, ref: { workspace: handbook, readOnly: true } },
        sandbox,
      ),
    );
    const copied = await context.account.readWorkspaceFile(notes, "policy.md");
    const refused = await context.account.execWorkspaces(
      "echo no > ref/new.md",
      { out: notes, ref: { workspace: handbook, readOnly: true } },
      sandbox,
    );
    assertStep(
      "two workspaces mount together and the read-only one answers EROFS",
      copy.ok &&
        (await copied?.text()) === "be kind\n" &&
        !refused.ok &&
        /read-only file system/i.test(refused.stderr) &&
        (await context.account.statWorkspaceFile(handbook, "new.md")) === null,
      JSON.stringify({ copy: copy, refused: refused }),
    );

    const missing = await context.account
      .execWorkspaces(
        "echo y > out/should-not.md",
        { out: notes, gone: `ws_missing_${context.runId}` },
        sandbox,
      )
      .then(
        (): number => 200,
        (error: unknown): number =>
          error instanceof BroodsAccountApiError ? error.status : 0,
      );
    assertStep(
      "a missing workspace answers 404 and mounts none",
      missing === 404 &&
        (await context.account.statWorkspaceFile(notes, "should-not.md")) ===
          null,
      String(missing),
    );

    const cli = await broodsCli(context, [
      "workspace",
      "exec",
      `${name}-notes`,
      "--sandbox",
      machine.sandboxId,
      "--",
      "cat note.txt; exit 4",
    ]);
    const tools = await broodsMcpTools(context);
    try {
      const mcp = await tools.call("workspace-files", {
        action: "exec",
        command: "cat note.txt",
        workspaceId: notes,
        ...sandbox,
      });
      assertStep(
        "broods workspace exec prints the output with its exit code, and MCP answers the same",
        cli.status === 4 &&
          cli.stdout === "hello\n" &&
          !mcp.isError &&
          (JSON.parse(mcp.text) as { stdout: string }).stdout === "hello\n",
        `${cli.status} ${cli.stdout} ${cli.stderr} ${mcp.text.slice(0, 300)}`,
      );
    } finally {
      await tools.close();
    }
  } finally {
    process.env.PATH = path;
    await machine.stop();
    for (const mount of mountsUnder(MACHINE_MOUNTS))
      if (!before.has(mount)) unmountWorkspace(mount);
  }
  assertStep(
    "an exec leaves no mount behind under its own root",
    mountsUnder(EXEC_ROOT).length === 0,
    mountsUnder(EXEC_ROOT).join(" "),
  );
  await denyAllMounts(context, notes, handbook);
}

// Two workspaces, one read-only, on a sandbox whose egress is denied: each mount still reaches
// the file server. Needs a workdir host; the local stack's only shell is a machine, always open.
async function denyAllMounts(
  context: VerifyContext,
  notes: string,
  handbook: string,
): Promise<void> {
  if (!process.env.WORKDIR_URL) {
    console.log(
      "  skip two workspaces, one read-only, on a deny-all sandbox (set WORKDIR_URL and WORKDIR_API_KEY for a workdir host)",
    );

    return;
  }
  const sandbox = await context.account.createSandbox({
    name: `exec-deny-${context.runId}`,
    config: { provider: "sandbox", network: { mode: "deny-all" } },
  });
  const ran = await context.account.execWorkspaces(
    "cat ref/policy.md > out/from-deny-all.md && ! echo no > ref/denied.md",
    { out: notes, ref: { workspace: handbook, readOnly: true } },
    { sandbox: sandbox.sandboxId },
  );
  const copied = await context.account.readWorkspaceFile(
    notes,
    "from-deny-all.md",
  );
  assertStep(
    "a deny-all sandbox mounts two workspaces, writes one and is refused on the read-only one",
    ran.ok &&
      (await copied?.text()) === "be kind\n" &&
      (await context.account.statWorkspaceFile(handbook, "denied.md")) === null,
    JSON.stringify(ran),
  );
}
