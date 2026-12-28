import { expect, test } from "bun:test";
import {
  entryKey,
  keepNewest,
  mergeLive,
  type ObservabilityLogEntry,
  type ObservabilitySpanRow,
} from "../app/hooks/useObservabilityStream";

type Entry = ObservabilityLogEntry | ObservabilitySpanRow;

function span(
  spanId: string,
  startTimeMs: number,
  status: ObservabilitySpanRow["status"] = "ok",
): ObservabilitySpanRow {
  return {
    traceId: "trace-1",
    spanId: spanId,
    name: "agent.task",
    kind: "task",
    startTimeMs: startTimeMs,
    endTimeMs: startTimeMs + 1_000,
    durationMs: 1_000,
    status: status,
    attributes: {},
  };
}

function log(message: string, ts: number): ObservabilityLogEntry {
  return { ts: ts, level: "INFO", eventType: "", message: message };
}

const time = (entry: Entry): number =>
  "spanId" in entry ? entry.startTimeMs : entry.ts;

// Reference oracle: the one-entry-at-a-time fold a batched mergeLive must match.
function applyOne<T extends Entry>(prev: T[], entry: T): T[] {
  const key = entryKey(entry);
  const existingIndex = prev.findIndex(
    (candidate) => entryKey(candidate) === key,
  );
  if (existingIndex !== -1) {
    return prev.map((candidate, index) =>
      index === existingIndex ? preferReference(candidate, entry) : candidate,
    );
  }
  const next = [entry, ...prev];
  if (prev.length > 0 && time(entry) < time(prev[0])) {
    next.sort((a, b) => time(b) - time(a));
  }

  return next.length > 2_000 ? next.slice(0, 2_000) : next;
}

function preferReference<T extends Entry>(existing: T, incoming: T): T {
  if (!("spanId" in existing) || !("spanId" in incoming)) return incoming;
  const rank = (entry: Entry): number =>
    "spanId" in entry && entry.status === "running" ? 0 : 1;

  return rank(incoming) >= rank(existing) ? incoming : existing;
}

function random(seed: number): () => number {
  let state = seed;

  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;

    return state / 2 ** 31;
  };
}

test("a frame of live entries lands exactly as one entry at a time did", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const next = random(seed);
    const pick = (): Entry => {
      // Few distinct times and keys, so ties, repeats and stragglers abound.
      const at = Math.floor(next() * 40);
      const id = String(Math.floor(next() * 60));
      if (next() < 0.5) return log(`line ${id}`, at);
      const status = next() < 0.4 ? "running" : "ok";

      return span(id, Number(id) % 40, status);
    };
    const prev = Array.from({ length: Math.floor(next() * 30) }, pick).reduce(
      applyOne,
      [] as Entry[],
    );
    const batch = Array.from({ length: Math.floor(next() * 80) }, pick);

    expect(mergeLive(prev, batch)).toEqual(batch.reduce(applyOne, prev));
  }
});

test("a full list drops whole runs, so a run still listed keeps the row that names it", () => {
  const long = [span("step", 90), span("root", 10)];
  const old = [span("old-step", 30), span("old-root", 20)].map((row) => ({
    ...row,
    traceId: "trace-2",
  }));
  const listed = [long[0], ...old, long[1]];

  expect(keepNewest(listed, 1, [])).toEqual(long);
  expect(keepNewest(listed, 4, [])).toBe(listed);
  expect(keepNewest([log("b", 20), log("a", 10)], 1, [])).toEqual([
    log("b", 20),
  ]);
});

test("a full list never drops a run that is still going, or what the viewer has open", () => {
  const now = Date.now();
  const run = (
    traceId: string,
    status: ObservabilitySpanRow["status"],
  ): ObservabilitySpanRow[] =>
    [span("step", now - 20), span("root", now - 30, status)].map((row) => ({
      ...row,
      traceId: traceId,
    }));
  const newest = { ...span("root", now), traceId: "newest" };
  const going = run("going", "running");
  const opened = run("opened", "ok");
  const listed = [newest, ...going, ...opened, ...run("old", "ok")];
  const lines = [log("c", 30), log("b", 20), log("a", 10)];

  expect(keepNewest(listed, 1, ["opened"])).toEqual([
    newest,
    ...going,
    ...opened,
  ]);
  expect(keepNewest(lines, 1, [entryKey(lines[2])])).toEqual([
    lines[0],
    lines[2],
  ]);
});

test("a full list holds a run without an end only as long as a run can last", () => {
  const now = Date.now();
  const root = (
    minutes: number,
    status: ObservabilitySpanRow["status"],
  ): ObservabilitySpanRow => ({
    ...span("root", now - minutes * 60_000, status),
    traceId: "long",
  });
  const runningStep = (minutes: number): ObservabilitySpanRow => ({
    ...root(minutes, "running"),
    spanId: "step",
    parentSpanId: "root",
    name: "model.step",
    kind: "model.step",
  });
  const newest = { ...span("root", now), traceId: "newest" };
  const kept = (rows: ObservabilitySpanRow[]): ObservabilitySpanRow[] =>
    keepNewest([newest, ...rows], 1, []).slice(1);
  const dream = [root(44, "running")];
  const going = [runningStep(44), root(60, "ok")];

  expect(kept(dream)).toEqual(dream);
  expect(kept(going)).toEqual(going);
  expect(kept([root(46, "running")])).toEqual([]);
  expect(kept([runningStep(46), root(60, "ok")])).toEqual([]);
});

test("a full list keeps a task that still waits for the user, with every run it is made of", () => {
  const run = (
    traceId: string,
    startTimeMs: number,
    status: ObservabilitySpanRow["status"],
    attributes: ObservabilitySpanRow["attributes"],
    kind: ObservabilitySpanRow["kind"] = "task",
  ): ObservabilitySpanRow => ({
    ...span("root", startTimeMs, status),
    traceId: traceId,
    attributes: attributes,
    kind: kind,
  });
  const newest = run("newest", 90, "ok", { "task.id": "new" });
  const asks = run("asks", 60, "needs_input", { "task.root_id": "open" });
  const helper = run(
    "helper",
    50,
    "ok",
    { "parent.trace_id": "first" },
    "subtask",
  );
  const first = run("first", 40, "waiting", { "task.id": "open" });
  // Answered long ago: the run that asked still says so, the one after it does not.
  const answer = run("answer", 30, "ok", { "task.root_id": "done" });
  const asked = run("asked", 20, "needs_input", { "task.id": "done" });
  const listed = [newest, asks, helper, first, answer, asked];

  expect(keepNewest(listed, 1, [])).toEqual([newest, asks, helper, first]);
  expect(keepNewest(listed, 1, ["asked"])).toEqual(listed);
  // Tokens Usage shows no waiting task: it opens nothing, so it keeps none either.
  expect(keepNewest(listed, 1)).toEqual([newest]);

  // A resumed subagent is a new run and a new task: only its conversation is the same.
  const asking = {
    ...run(
      "child",
      50,
      "needs_input",
      { "parent.trace_id": "parent" },
      "subtask",
    ),
    conversationKey: "child-chat",
  };
  const parent = run("parent", 40, "ok", { "task.id": "parent" });
  const resumed = run("resumed", 80, "ok", { "task.id": "child-2" });
  expect(keepNewest([newest, asking, parent], 1, [])).toHaveLength(3);
  expect(
    keepNewest(
      [newest, { ...resumed, conversationKey: "child-chat" }, asking, parent],
      1,
      [],
    ),
  ).toEqual([newest]);
});

test("a straggler older than the newest row sorts into place", () => {
  const merged = mergeLive(
    [log("c", 30), log("a", 10)],
    [log("d", 40), log("b", 20)],
  );

  expect(merged.map((entry) => entry.message)).toEqual(["d", "c", "b", "a"]);
});

test("a running span arriving after its finished copy does not downgrade it", () => {
  const merged = mergeLive(
    [span("a", 1_000, "ok")],
    [span("a", 1_000, "running")],
  );

  expect(merged.map((row) => row.status)).toEqual(["ok"]);
});

test("lines that only look alike stay apart, and a line's Loki copy folds into its live one", () => {
  const prefix = `{"level":"info","service":"worker","note":"${"x".repeat(60)}`;
  const batch = [
    { ...log("progress .", 1_000), logId: "a" },
    { ...log("progress .", 1_000), logId: "b" },
    log(`${prefix}first"}`, 1_000),
    log(`${prefix}second"}`, 1_000),
  ];
  const live = mergeLive([], batch);

  expect(live).toHaveLength(4);
  expect(
    mergeLive(live, [{ ...log("progress .", 1_000), logId: "a" }]),
  ).toHaveLength(4);
});
