import { getConvexSize } from "convex/values";

// One entry batch per transaction leaves most of Convex's 16 MiB read and write budget free.
const HARNESS_ENTRY_BATCH_BYTES = 4 * 1_024 * 1_024;
const HARNESS_ENTRY_BATCH_ROWS = 100;

// Reads rows until a limit is reached, checked after each row so none is read twice.
export async function takeHarnessEntryBatch<Row extends { entry: string }>(
  rows: AsyncIterable<Row>,
): Promise<{ batch: Row[]; full: boolean }> {
  const batch: Row[] = [];
  let bytes = 0;
  for await (const row of rows) {
    batch.push(row);
    bytes += getConvexSize(row.entry);
    if (
      batch.length >= HARNESS_ENTRY_BATCH_ROWS ||
      bytes >= HARNESS_ENTRY_BATCH_BYTES
    ) {
      return { batch: batch, full: true };
    }
  }

  return { batch: batch, full: false };
}
