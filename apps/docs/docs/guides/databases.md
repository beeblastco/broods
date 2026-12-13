# Databases and shared data on a workspace

A workspace is a real file system, so a database that keeps its data in files can live on one: SQLite, PostgreSQL, MySQL, ClickHouse and the like. A write that a database `fsync`s is durable on the file server when `fsync` returns. This page says what works, what to avoid, and how fast it is.

## The rule: one writing sandbox per database

Database locks work between processes on one mount. They do not reach across mounts: two sandboxes, or a sandbox and your laptop, that both open the same database file for writing can corrupt it. So:

- One sandbox runs the database. Many processes in that sandbox can read and write it.
- Other sandboxes reach it over the network (a database server), or through that sandbox (the SQLite helper below), not by opening the file.
- Give each tenant or agent its own database file or its own workspace.

Several sandboxes can write different files on one workspace at the same time. That is the pattern for logs and results, below.

## SQLite from your code

`workspaceSqlite` runs each query on a persistent sandbox that mounts the workspace, where the file lives. Reads run in parallel; `run` and `transaction` take SQLite's write lock and roll back on an error.

```ts
import { BroodsAccountClient, workspaceSqlite } from "broods";

const account = new BroodsAccountClient({
  accountSecret: process.env.BROODS_ACCOUNT_SECRET,
});
const db = workspaceSqlite(account, {
  sandboxId: "sb_...",
  reservationKey: "db",
  path: "/workspace/app.db",
});

await db.run(
  "CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT)",
);
await db.run("INSERT INTO notes (body) VALUES (?)", ["first"]);
const rows = await db.all<{ id: number; body: string }>("SELECT * FROM notes");
await db.transaction([
  { sql: "UPDATE notes SET body = ? WHERE id = ?", params: ["edited", 1] },
  { sql: "DELETE FROM notes WHERE id > ?", params: [100] },
]);
```

`path` is the file as the sandbox sees it, on the mounted workspace. The sandbox runs each query with `python3`, so its image needs it. Each query is one sandbox command, so it costs a command's round trip, tens of milliseconds, not a local SQLite call. For many small queries, run your program in the sandbox and open the file there.

Inside a sandbox, open the file with any SQLite library. WAL mode works on one mount.

## PostgreSQL, MySQL and ClickHouse

Put the data directory on the workspace and run the server in one persistent sandbox:

```sh
initdb -D /workspace/pg
pg_ctl -D /workspace/pg -l /workspace/pg.log start
```

PostgreSQL 16 recovers after the server is killed mid-write: Byeol's own test runs `pgbench` on a mount, kills the server, restarts it and checks every row. MySQL and ClickHouse follow the same pattern and are not tested yet. Stop the server before the sandbox suspends, and start it again on resume (`onResume`).

## Logs and analytics across sandboxes

Each sandbox writes its own file; anything can read them all:

```sh
# in each sandbox
echo "$(date -Is) job=$JOB status=ok" >> /workspace/logs/$HOSTNAME.log
```

```ts
import { workspaceTools } from "broods/tools";

const [grep] = workspaceTools(account, {
  workspaceId: "ws_...",
  only: ["grep"],
});
const lines = await grep.execute({
  pattern: "status=error",
  path: "logs/*.log",
});
```

Do not append to one shared file from several sandboxes: appends from different mounts are not ordered with each other. One file per writer keeps every line.

## How fast

Measured on one host against a local store; numbers from Byeol's benchmarks, median of 3.

| Workload                                        | Workspace mount | Local disk |
| ----------------------------------------------- | --------------- | ---------- |
| SQLite, 10,000 transactions, `synchronous=full` | 237.6 s         | 46.9 s     |
| SQLite, 1,000,000 rows in one transaction       | 3.3 s           | 2.7 s      |
| SQLite, 100,000 random point reads              | 0.78 s          | 1.03 s     |
| 1 GiB sequential write and `fsync`              | 91 MB/s         | 367 MB/s   |

Reads are as fast as a local disk. Many small durable transactions are slow: each `fsync` is a commit to the file server, a few milliseconds. Batch writes into fewer transactions, or use `synchronous=normal` in WAL mode when losing the last moments of writes in a crash is acceptable.
