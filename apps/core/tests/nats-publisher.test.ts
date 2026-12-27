import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";
import * as realNats from "nats";

const MAX_PAYLOAD = 4096;
const connections: FakeConnection[] = [];
const originalNatsUrl = process.env.NATS_URL;
const originalEnvironment = process.env.DEPLOYMENT_ENVIRONMENT;
let isSilent = false;

interface FakeConnection {
  options: Record<string, unknown>;
  published: { subject: string; data: Uint8Array; id?: string }[];
  close: () => void;
}

await mock.module("nats", (): Record<string, unknown> => ({
  ...realNats,
  connect: async (options: Record<string, unknown>): Promise<unknown> => {
    let close = (): void => {};
    const closed = new Promise<void>((resolve): void => {
      close = resolve;
    });
    const fake: FakeConnection = {
      options: options,
      published: [],
      close: close,
    };
    connections.push(fake);

    return {
      info: { max_payload: MAX_PAYLOAD },
      closed: (): Promise<void> => closed,
      flush: async (): Promise<void> => {
        if (isSilent) await new Promise<never>((): void => {});
      },
      // As JetStream does: a message id seen inside the duplicate window is dropped.
      publish: (
        subject: string,
        data: Uint8Array,
        options?: realNats.PublishOptions,
      ): void => {
        const id = options?.headers?.get("Nats-Msg-Id") || undefined;
        if (id && fake.published.some((sent): boolean => sent.id === id))
          return;
        fake.published.push({ subject: subject, data: data, id: id });
      },
      jetstreamManager: async (): Promise<unknown> => ({
        streams: {
          info: async (): Promise<unknown> => ({}),
          update: async (): Promise<unknown> => ({}),
        },
      }),
    };
  },
}));

const { getSharedNatsConn } = await import("../src/shared/nats.ts");
const { LiveNatsPublisher } = await import("../src/harness/nats-publisher.ts");

beforeEach((): void => {
  isSilent = false;
  process.env.NATS_URL = "nats://nats.test:4222";
  process.env.DEPLOYMENT_ENVIRONMENT = "test";
});

afterAll((): void => {
  if (originalNatsUrl === undefined) delete process.env.NATS_URL;
  else process.env.NATS_URL = originalNatsUrl;
  if (originalEnvironment === undefined)
    delete process.env.DEPLOYMENT_ENVIRONMENT;
  else process.env.DEPLOYMENT_ENVIRONMENT = originalEnvironment;
});

describe("shared NATS connection", (): void => {
  it("reconnects forever and dials again once the connection closes", async (): Promise<void> => {
    const first = await getSharedNatsConn();
    const again = await getSharedNatsConn();

    expect(again).toBe(first);
    expect(connections.at(-1)?.options.maxReconnectAttempts).toBe(-1);

    const dialed = connections.length;
    connections.at(-1)!.close();
    await Bun.sleep(0);
    const next = await getSharedNatsConn();

    // A closed connection never recovers, so the memo must not hand it back.
    expect(next).not.toBe(first);
    expect(connections.length).toBe(dialed + 1);
  });
});

describe("LiveNatsPublisher", (): void => {
  it("publishes an oversized frame as its type with the payload dropped", async (): Promise<void> => {
    const publisher = new LiveNatsPublisher({
      accountId: "acct_1",
      agentId: "agent_1",
      conversationKey: "conversation-1",
      eventId: "event-1",
      connectionId: "socket-1",
    });

    await publisher.publish({ type: "text-delta", delta: "hi" });
    await publisher.publish({
      type: "tool-result",
      toolCallId: "call-1",
      output: "x".repeat(MAX_PAYLOAD * 2),
    });
    await publisher.close();

    const frames = connections
      .at(-1)!
      .published.map((message): Record<string, unknown> =>
        JSON.parse(new TextDecoder().decode(message.data)),
      );
    expect(frames.map((frame): unknown => frame.data)).toEqual([
      { type: "text-delta", delta: "hi" },
      {
        type: "tool-result",
        truncated: true,
        originalBytes: expect.any(Number),
        toolCallId: "call-1",
      },
    ]);
    expect(frames[1]!.sequence).toBe(2);
  });

  it("closes a finished run when NATS never answers the flush", async (): Promise<void> => {
    const publisher = new LiveNatsPublisher({
      accountId: "acct_1",
      agentId: "agent_1",
      conversationKey: "conversation-silent",
      eventId: "event-1",
      connectionId: "socket-1",
    });
    await publisher.publish({ type: "done" });
    isSilent = true;

    const closed = publisher.close().then((): string => "closed");
    expect(await Promise.race([closed, Bun.sleep(4_000)])).toBe("closed");
  });

  it("keeps the payload of a frame of exactly max_payload and drops it one byte over", async (): Promise<void> => {
    const publisher = new LiveNatsPublisher({
      accountId: "acct_1",
      agentId: "agent_1",
      conversationKey: "conversation-1",
      eventId: "event-1",
      connectionId: "socket-1",
    });
    const sent = (): Uint8Array => connections.at(-1)!.published.at(-1)!.data;
    await publisher.publish({ type: "text-delta", text: "" });
    const room = MAX_PAYLOAD - sent().byteLength;

    await publisher.publish({ type: "text-delta", text: "x".repeat(room) });
    expect(sent().byteLength).toBe(MAX_PAYLOAD);
    expect(new TextDecoder().decode(sent())).toContain("x".repeat(room));

    await publisher.publish({ type: "text-delta", text: "x".repeat(room + 1) });
    expect(JSON.parse(new TextDecoder().decode(sent())).data).toEqual({
      type: "text-delta",
      truncated: true,
      originalBytes: MAX_PAYLOAD + 1,
    });
  });

  it("keeps every frame of a background job's answer under its run's event id", async (): Promise<void> => {
    const headers = {
      accountId: "acct_1",
      agentId: "agent_1",
      conversationKey: "conversation-job",
      eventId: "event-job",
      connectionId: "socket-1",
    };
    const turn = new LiveNatsPublisher(headers);
    await turn.publish({ type: "text-delta", text: "started" });
    await turn.publish({ type: "done" });
    const answer = new LiveNatsPublisher(headers);
    await answer.publish({ type: "text-delta", text: "finished" });
    await answer.publish({ type: "done" });

    const texts = connections
      .at(-1)!
      .published.slice(-4)
      .map(
        (message): unknown =>
          JSON.parse(new TextDecoder().decode(message.data)).data.text,
      );
    expect(texts).toEqual(["started", undefined, "finished", undefined]);
  });

  it("scrubs the run's secrets from text and tool payloads, not from frame structure", async (): Promise<void> => {
    const publisher = new LiveNatsPublisher(
      {
        accountId: "acct_1",
        agentId: "agent_1",
        conversationKey: "conversation-1",
        eventId: "event-1",
        connectionId: "socket-1",
      },
      ["hdr-secret-abc123"],
    );

    await publisher.publish({
      type: "text-delta",
      id: "text-1",
      text: "the key is hdr-secret-abc123",
    });
    await publisher.publish({
      type: "tool-call",
      toolCallId: "call-hdr-secret-abc123",
      toolName: "bash",
      input: { command: "echo hdr-secret-abc123", token: "t" },
    });
    await publisher.publish({
      type: "tool-result",
      toolCallId: "call-1",
      toolName: "bash",
      output: {
        stdout: "hdr-secret-abc123\n",
        exitCode: 0,
        nextPageToken: "page-2",
      },
    });
    await publisher.close();

    // The dial is memoized across tests, so only this run's frames count.
    const frames = connections
      .at(-1)!
      .published.slice(-3)
      .map((message): Record<string, unknown> =>
        JSON.parse(new TextDecoder().decode(message.data)),
      );
    expect(frames.map((frame): unknown => frame.data)).toEqual([
      { type: "text-delta", id: "text-1", text: "the key is [redacted]" },
      {
        type: "tool-call",
        // Structural: left alone even when it carries the value.
        toolCallId: "call-hdr-secret-abc123",
        toolName: "bash",
        input: { command: "echo [redacted]", token: "t" },
      },
      {
        type: "tool-result",
        toolCallId: "call-1",
        toolName: "bash",
        output: {
          stdout: "[redacted]\n",
          exitCode: 0,
          nextPageToken: "page-2",
        },
      },
    ]);
  });
});
