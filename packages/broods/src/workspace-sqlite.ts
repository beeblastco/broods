import type { BroodsAccountClient } from "./account.ts";

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
// Runs in the sandbox, so each query runs where the file is mounted. A write takes SQLite's
// write lock with BEGIN IMMEDIATE; reads run alongside it.
const RUNNER = String.raw`
import base64, json, sqlite3, sys
job = json.loads(base64.b64decode(sys.argv[1]))
db = sqlite3.connect(job["path"], timeout=job["timeoutMs"] / 1000, isolation_level=None)
def value(v):
    return base64.b64encode(v).decode() if isinstance(v, bytes) else v
try:
    if job["write"]:
        db.execute("BEGIN IMMEDIATE")
    out = []
    for stmt in job["statements"]:
        cur = db.execute(stmt["sql"], stmt.get("params", []))
        names = [d[0] for d in cur.description or []]
        rows = [dict(zip(names, map(value, row))) for row in cur.fetchall()]
        out.append({"rows": rows, "changes": cur.rowcount, "lastInsertRowid": cur.lastrowid})
    if job["write"]:
        db.execute("COMMIT")
    print(json.dumps(out))
except Exception as error:
    if db.in_transaction:
        db.execute("ROLLBACK")
    print(json.dumps({"error": str(error)}))
    sys.exit(3)
`;

/** BLOBs come back as base64 strings. */
export type SqliteValue = string | number | null;

export interface SqliteStatement {
  sql: string;
  params?: SqliteValue[];
}

export interface SqliteRunResult {
  changes: number;
  lastInsertRowid: number | null;
}

export interface WorkspaceSqliteOptions {
  /** A persistent sandbox that mounts the workspace, and the reservation it runs under. */
  sandboxId: string;
  reservationKey: string;
  /** The database file as the sandbox sees it, on the mounted workspace. */
  path: string;
  /** How long a query waits for another writer's lock. Default 5000. */
  lockTimeoutMs?: number;
}

export interface WorkspaceSqlite {
  all<Row extends Record<string, SqliteValue>>(
    sql: string,
    params?: SqliteValue[],
  ): Promise<Row[]>;
  run(sql: string, params?: SqliteValue[]): Promise<SqliteRunResult>;
  transaction(statements: SqliteStatement[]): Promise<SqliteRunResult[]>;
}

interface StatementResult extends SqliteRunResult {
  rows: Array<Record<string, SqliteValue>>;
}

/** A SQLite query or write failed in the sandbox; a write's transaction was rolled back. */
export class WorkspaceSqliteError extends Error {
  override name = "WorkspaceSqliteError";
}

/**
 * A SQLite database file on a workspace, queried on a sandbox that mounts it.
 * Reads run in parallel; `run` and `transaction` hold the write lock and roll back on error.
 * One sandbox writes a file at a time: SQLite locks do not reach across mounts.
 */
export function workspaceSqlite(
  account: Pick<BroodsAccountClient, "execSandbox">,
  options: WorkspaceSqliteOptions,
): WorkspaceSqlite {
  const exec = async (
    statements: SqliteStatement[],
    write: boolean,
  ): Promise<StatementResult[]> => {
    const job = Buffer.from(
      JSON.stringify({
        path: options.path,
        timeoutMs: options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
        write: write,
        statements: statements,
      }),
    ).toString("base64");
    const result = await account.execSandbox(
      options.sandboxId,
      options.reservationKey,
      `python3 -c ${shellQuote(RUNNER)} ${job}`,
    );
    const answer: unknown = JSON.parse(result.stdout.trim() || "null");
    if (result.exitCode !== 0 || !Array.isArray(answer)) {
      throw new WorkspaceSqliteError(
        errorText(answer) ?? (result.stderr.trim() || "sqlite failed"),
      );
    }

    return answer as StatementResult[];
  };

  return {
    all: async <Row extends Record<string, SqliteValue>>(
      sql: string,
      params: SqliteValue[] = [],
    ): Promise<Row[]> => {
      const [first] = await exec([{ sql: sql, params: params }], false);

      return (first?.rows ?? []) as Row[];
    },
    run: async (
      sql: string,
      params: SqliteValue[] = [],
    ): Promise<SqliteRunResult> => {
      const [first] = await exec([{ sql: sql, params: params }], true);

      return runResult(first);
    },
    transaction: async (
      statements: SqliteStatement[],
    ): Promise<SqliteRunResult[]> =>
      (await exec(statements, true)).map(runResult),
  };
}

function errorText(answer: unknown): string | undefined {
  return typeof answer === "object" &&
    answer !== null &&
    "error" in answer &&
    typeof answer.error === "string"
    ? answer.error
    : undefined;
}

function runResult(result: StatementResult | undefined): SqliteRunResult {
  return {
    changes: result?.changes ?? 0,
    lastInsertRowid: result?.lastInsertRowid ?? null,
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}
