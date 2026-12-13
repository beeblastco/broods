import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  WorkspaceSqliteError,
  workspaceSqlite,
} from "../../../packages/broods/src/workspace-sqlite.ts";
import { workspaceNamespace } from "../../../packages/convex/model/workspaceRules.ts";
import {
  assertStep,
  connectMachine,
  convexResult,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";
import { mountDisk } from "./workspace-sharing.ts";

const READS = 20;
const WRITES = 5;

// The SDK's SQLite helper on a workspace file: parallel reads and writes, and a rollback.
export async function workspaceSqliteCase(
  context: VerifyContext,
): Promise<void> {
  const { accountId } = await context.account.getAccount();
  const { workspaceId } = await context.account.createWorkspace({
    name: `sqlite-${context.runId}`,
  });
  const scratch = mkdtempSync(join(tmpdir(), "broods-sqlite-"));
  const mountPath = join(scratch, "mount");
  const machine = await connectMachine(context, {
    computer: false,
    name: `sqlite-${context.runId}`,
  });
  try {
    // The disk exists once the workspace holds a file.
    await context.account.writeWorkspaceFile(workspaceId, "README.md", "db\n");
    const mount = mountDisk(
      context.byeol,
      await workspaceNamespace(accountId, workspaceId),
      mountPath,
    );
    assertStep("the workspace mounts on the machine", mount.ok, mount.detail);
    const reservationKey = `sqlite-${context.runId}`;
    const reserved = {
      accountId: accountId,
      provider: "machine",
      reservationKey: reservationKey,
      externalId: machine.sandboxId,
    };
    convexResult(
      context,
      "runtime:claimSandboxReservation",
      reserved,
      "the reservation is claimed",
    );
    convexResult(
      context,
      "sandbox/instances:upsert",
      {
        ...reserved,
        name: reservationKey,
        sandboxConfigId: machine.sandboxId,
        specs: { vcpu: 1, memoryMb: 1024 },
      },
      "the instance row is written",
    );
    const db = workspaceSqlite(context.account, {
      sandboxId: machine.sandboxId,
      reservationKey: reservationKey,
      path: join(mountPath, "app.db"),
    });

    await db.run("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)");
    await context.measure(
      `${READS} reads and ${WRITES} writes at once`,
      async (): Promise<void> => {
        await Promise.all([
          ...Array.from({ length: WRITES }, (_, index): Promise<unknown> =>
            db.run("INSERT INTO notes (body) VALUES (?)", [`note ${index}`]),
          ),
          ...Array.from({ length: READS }, (): Promise<unknown> =>
            db.all("SELECT count(*) AS n FROM notes"),
          ),
        ]);
      },
    );
    const [counted] = await db.all<{ n: number }>(
      "SELECT count(*) AS n FROM notes",
    );
    assertStep(
      "every write keeps its row",
      counted?.n === WRITES,
      JSON.stringify(counted),
    );

    const failed = await db
      .transaction([
        { sql: "INSERT INTO notes (body) VALUES ('lost')" },
        { sql: "INSERT INTO missing_table VALUES (1)" },
      ])
      .catch((error: unknown): unknown => error);
    const [after] = await db.all<{ n: number }>(
      "SELECT count(*) AS n FROM notes",
    );
    assertStep(
      "a failed transaction rolls back",
      failed instanceof WorkspaceSqliteError && after?.n === WRITES,
      `${String(failed)} ${JSON.stringify(after)}`,
    );
    const [check] = await db.all<{ integrity_check: string }>(
      "PRAGMA integrity_check",
    );
    const stat = await context.account.statWorkspaceFile(workspaceId, "app.db");
    assertStep(
      "the database is whole and is a workspace file",
      check?.integrity_check === "ok" && (stat?.size ?? 0) > 0,
      `${JSON.stringify(check)} ${JSON.stringify(stat)}`,
    );
  } finally {
    await machine.stop();
    unmountWorkspace(mountPath);
    rmSync(scratch, { recursive: true, force: true });
    await context.account.deleteWorkspace(workspaceId, { purge: true });
  }
}
