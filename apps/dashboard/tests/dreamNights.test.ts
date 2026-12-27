import { dreamNights, type Dream } from "../app/lib/dreamNights";
import { expect, test } from "bun:test";

const NOW = new Date(2026, 11, 27, 12).getTime();

function dream(id: string, startedAt: Date, extra: Partial<Dream> = {}): Dream {
  return {
    agentId: "agent" as Dream["agentId"],
    canUndo: false,
    changes: [],
    chatsRead: 1,
    dreamId: id as Dream["dreamId"],
    startedAt: startedAt.toISOString(),
    status: "completed",
    ...extra,
  };
}

test("two weeks of nights end today, and a day shows the dream that changed something", (): void => {
  const nights = dreamNights(
    [
      dream("again", new Date(2026, 11, 27, 9)),
      dream("night", new Date(2026, 11, 27, 4), {
        changes: [{ kind: "learned", title: "Fact", note: "A fact." }],
      }),
      dream("first", new Date(2026, 11, 14, 4)),
      dream("too-old", new Date(2026, 11, 13, 4)),
    ],
    NOW,
  );

  expect(nights).toHaveLength(14);
  expect(nights.flatMap(({ dream: shown }) => shown?.dreamId ?? [])).toEqual([
    "first",
    "night",
  ]);
  expect(nights.at(-1)?.dream?.dreamId).toBe("night");
});
