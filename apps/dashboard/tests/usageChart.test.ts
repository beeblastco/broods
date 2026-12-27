import { expect, test } from "bun:test";
import {
  bucketStartsAcrossRange,
  formatAxisNumber,
  knownRuns,
  monthCostRows,
  niceTicks,
  perTaskAverages,
  resampleRows,
  tokenParts,
} from "../app/lib/usageChart";

test("per-task averages divide each bin by its own tasks, null when it had none", () => {
  const bins = [
    { invocations: 4, modelCalls: 14, totalTokens: 40_000 },
    { invocations: 0, modelCalls: 0, totalTokens: 0 },
    { invocations: 1, modelCalls: 2, totalTokens: 500 },
  ];

  expect(perTaskAverages(bins, [0.4, 0, 0.01])).toEqual({
    cost: [0.1, null, 0.01],
    calls: [3.5, null, 2],
    tokens: [10_000, null, 500],
  });
});

test("known runs split a line at every unknown bin", () => {
  expect(knownRuns([1, 2, null, null, 5, null, 7, 8])).toEqual([
    [
      [0, 1],
      [1, 2],
    ],
    [[4, 5]],
    [
      [6, 7],
      [7, 8],
    ],
  ]);
  expect(knownRuns([null, null])).toEqual([]);
});

test("token parts stack to input + output without double counting", () => {
  const parts = tokenParts({
    inputTokens: 800,
    outputTokens: 200,
    reasoningTokens: 80,
    cachedInputTokens: 500,
    cacheWriteTokens: 100,
  });

  expect(parts).toEqual({
    uncachedInput: 200,
    cacheRead: 500,
    cacheWrite: 100,
    textOutput: 120,
    reasoning: 80,
  });
  expect(Object.values(parts).reduce((a, b) => a + b, 0)).toBe(1000);
});

test("ticks are round and reach the max", () => {
  expect(niceTicks(9300, 4)).toEqual([0, 2500, 5000, 7500, 10000]);
  expect(niceTicks(400, 4)).toEqual([0, 100, 200, 300, 400]);
  expect(niceTicks(0, 4)).toEqual([0, 1]);
  expect(formatAxisNumber(500_000)).toBe("500K");
});

test("range bins line up with the server's bins, even when the range is not whole bins", () => {
  const week = 7 * 24 * 60 * 60;
  const starts = bucketStartsAcrossRange(
    week,
    365 * 24 * 60 * 60,
    Date.UTC(2026, 8, 24, 14),
  );
  const weekMs = week * 1000;

  expect(starts.every((t) => t % weekMs === 0)).toBe(true);
  expect(starts).toHaveLength(53);
});

test("the month's cost adds up to today, then runs straight to the forecast", () => {
  const { bucketStarts, rows } = monthCostRows(
    {
      month: "2026-02",
      days: [
        { day: "2026-02-01", usd: 2 },
        { day: "2026-02-03", usd: 1 },
      ],
      forecastUsd: 28,
    },
    Date.UTC(2026, 1, 3, 12),
  );

  expect(bucketStarts).toHaveLength(28);
  expect(rows.slice(0, 4)).toEqual([
    [2, null],
    [2, null],
    [3, 3],
    [null, 4],
  ]);
  expect(rows[27]).toEqual([null, 28]);
});

test("resampling keeps the endpoints and interpolates between them", () => {
  expect(resampleRows([[0], [10]], 3)).toEqual([[0], [5], [10]]);
  expect(resampleRows([[4, 2]], 1)).toEqual([[4, 2]]);
});

test("the last day keeps both actual spend and the month-end estimate", () => {
  const { rows } = monthCostRows(
    {
      month: "2026-02",
      days: [{ day: "2026-02-28", usd: 27.5 }],
      forecastUsd: 28,
    },
    Date.UTC(2026, 1, 28, 12),
  );

  expect(rows.at(-1)).toEqual([27.5, 28]);
});
