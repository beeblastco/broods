import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  MAX_RAW_CHECKPOINT_BYTES,
  openHarnessCheckpoint,
  sealHarnessCheckpoint,
  type HarnessCheckpoint,
  type HarnessCheckpointScope,
} from "../src/harness/harness-checkpoint.ts";
import { Session } from "../src/harness/session.ts";
import { runtime } from "../src/shared/convex/runtime.ts";
import * as log from "../src/shared/log.ts";

process.env.STAGE_TICKET_SECRET ??= "test-secret";

const SCOPE = { accountId: "acct", conversationKey: "conversation" };
const CHECKPOINT = checkpoint("SECRET-banana");
const BOUND = { harnessType: "codex", sessionId: "s1" } as const;

const action = spyOn(runtime, "action");
const mutate = spyOn(runtime, "mutate");
const query = spyOn(runtime, "query");

afterEach((): void => {
  for (const spy of [action, mutate, query]) spy.mockReset();
});

describe("sealHarnessCheckpoint", () => {
  it("hides the conversation and opens for its own conversation only", async () => {
    const sealed = await sealedBytes(SCOPE, CHECKPOINT);
    const tampered = Uint8Array.from(sealed);
    tampered[20]! ^= 1;

    expect(Buffer.from(sealed).includes("SECRET-banana")).toBe(false);
    expect(await openHarnessCheckpoint(SCOPE, sealed)).toEqual(CHECKPOINT);
    expect(await openHarnessCheckpoint(SCOPE, tampered)).toBeNull();
    for (const other of [
      { ...SCOPE, accountId: "other" },
      { ...SCOPE, conversationKey: "other" },
    ]) {
      expect(await openHarnessCheckpoint(other, sealed)).toBeNull();
    }
  });
});

describe("checkpoint size", () => {
  const base64 = (text: string): string => Buffer.from(text).toString("base64");

  it("stores a repeated image once, however the log wraps it", async () => {
    const image = randomBytes(300_000).toString("base64");
    const event = base64(JSON.stringify({ image: image }));
    const wrapped = checkpoint(`${event} ${base64(`${event}\n`)}`);
    const sealed = await sealedBytes(SCOPE, wrapped);

    expect(await openHarnessCheckpoint(SCOPE, sealed)).toEqual(wrapped);
    expect(sealed.byteLength).toBeLessThan(310_000);
  });

  it.each([
    ["no base64", "plain text, naïve 字 \u0000"],
    ["a run base64 cannot have", "a".repeat(65)],
    ["a run with loose trailing bits", `${"A".repeat(63)}B==`],
    ["a hash, which reads as base64", "ab12".repeat(16)],
    [
      "runs side by side",
      `${base64("y".repeat(60))}=${base64("z".repeat(61))}`,
    ],
    ["an empty state", ""],
  ])("opens to exactly what it sealed: %s", async (_, data) => {
    const sealed = await sealedBytes(SCOPE, checkpoint(data));

    expect(await openHarnessCheckpoint(SCOPE, sealed)).toEqual(
      checkpoint(data),
    );
  });
});

describe("Session harness checkpoint", () => {
  it("saves a sealed checkpoint under the owner fence and loads it back", async () => {
    action.mockResolvedValue(null as never);
    mutate.mockResolvedValue(null as never);
    await session().saveHarnessSession({ ...BOUND, checkpoint: CHECKPOINT });

    const [name, args] = action.mock.calls[0]!;
    const { sealed, ...fence } = args as unknown as { sealed: ArrayBuffer };
    expect(name).toBe("saveHarnessCheckpoint");
    expect(fence).toEqual({
      ...BOUND,
      conversationKey: "conversation",
      ownerEventId: "event",
      ownerGeneration: 3,
    } as never);
    expect(mutate).not.toHaveBeenCalled();

    query.mockResolvedValue({ ...BOUND, checkpointId: "blob" } as never);
    action.mockResolvedValue(sealed as never);

    expect(await session().loadHarnessSession()).toEqual({
      ...BOUND,
      checkpoint: CHECKPOINT,
    });
  });

  it("starts fresh from a checkpoint that does not open", async () => {
    const warn = spyOn(log, "logWarn").mockImplementation((): void => {});
    query.mockResolvedValue({ ...BOUND, checkpointId: "blob" } as never);
    action.mockResolvedValue(new Uint8Array(64).buffer as never);

    expect(await session().loadHarnessSession()).toEqual(BOUND);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it.each([
    ["raw", "a".repeat(MAX_RAW_CHECKPOINT_BYTES)],
    ["sealed", randomBytes(11 * 1_024 * 1_024).toString("base64")],
  ])(
    "clears the saved state instead of sending one past the %s cap",
    async (_, data) => {
      const warn = spyOn(log, "logWarn").mockImplementation((): void => {});
      mutate.mockResolvedValue(null as never);
      await session().saveHarnessSession({
        ...BOUND,
        checkpoint: checkpoint(data),
      });

      expect(action).not.toHaveBeenCalled();
      expect(mutate).toHaveBeenCalledWith(
        "saveHarnessSession",
        expect.objectContaining({ resumeState: null }),
      );
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    },
  );
});

function checkpoint(data: string): HarnessCheckpoint {
  return { openApprovals: ["a1"], state: { data: data } as never };
}

function session(): Session {
  return new Session({
    eventId: "event",
    conversationKey: "conversation",
    accountId: "acct",
    agentId: "agent",
    agentConfig: {},
    ownerGeneration: 3,
  });
}

async function sealedBytes(
  scope: HarnessCheckpointScope,
  value: HarnessCheckpoint,
): Promise<Uint8Array> {
  const { sealed } = await sealHarnessCheckpoint(scope, value);
  if (!sealed) throw new Error("The checkpoint is too big to seal");

  return sealed;
}
