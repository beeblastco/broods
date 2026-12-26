import { afterEach, describe, expect, it } from "bun:test";
import type { ChannelAdapter, InboundMessage } from "../src/shared/channels.ts";
import { MAX_ATTACHMENT_BYTES } from "../src/shared/media-types.ts";
import {
  createTelegramChannel,
  telegramDraftSteps,
} from "../src/shared/telegram-channel.ts";
import { stubPublicDns } from "./helpers/http.ts";
import { finishStep, streamParts, textDelta } from "./helpers/stream.ts";

const ORIGINAL_FETCH = globalThis.fetch;

const GROUP_CHAT = { id: 123, type: "supergroup" };

describe("telegram draft steps", () => {
  it("shows a tool step's text as a draft and replies with the final step only", async (): Promise<void> => {
    const drafts: string[] = [];
    const reply = await telegramDraftSteps(
      streamParts([
        textDelta("Opening Edge."),
        finishStep("tool-calls"),
        textDelta("The first post is from jason."),
        finishStep("stop"),
      ]),
      async (text): Promise<void> => {
        drafts.push(text);
      },
    );

    expect(reply).toBe("The first post is from jason.");
    expect(drafts[0]).toBe("Opening Edge.");
    expect(
      drafts.some(
        (text) => text.includes("Opening Edge.") && text.includes("jason"),
      ),
    ).toBe(false);
  });

  it("sends a step past Telegram's limit once, not again for text it cannot show", async (): Promise<void> => {
    const drafts: string[] = [];
    await telegramDraftSteps(
      streamParts([
        textDelta("a".repeat(4096)),
        textDelta("more"),
        finishStep("tool-calls"),
      ]),
      async (text): Promise<void> => {
        drafts.push(text);
      },
    );

    expect(drafts).toEqual(["a".repeat(4096)]);
  });

  it("replies with the last tool step's text when no step answers alone", async (): Promise<void> => {
    const reply = await telegramDraftSteps(
      streamParts([
        textDelta("Waiting for your approval."),
        finishStep("tool-calls"),
      ]),
      async (): Promise<void> => {},
    );

    expect(reply).toBe("Waiting for your approval.");
  });

  it("still replies when Telegram refuses the draft", async (): Promise<void> => {
    const reply = await telegramDraftSteps(
      streamParts([textDelta("Done."), finishStep("stop")]),
      async (): Promise<void> => {
        throw new Error("Bad Request: method not found");
      },
    );

    expect(reply).toBe("Done.");
  });
});

describe("telegram channel adapter", () => {
  it("authenticates matching webhook secrets and rejects mismatches", () => {
    const adapter = createTelegramChannel(
      "bot-token",
      "secret",
      new Set(["123"]),
      null,
      "👀",
    );

    expect(
      adapter.authenticate(
        createRequest(
          {
            update_id: 1,
            message: createMessage({ text: "hello" }),
          },
          {
            "x-telegram-bot-api-secret-token": "secret",
          },
        ),
      ),
    ).toBe(true);

    expect(
      adapter.authenticate(
        createRequest(
          {
            update_id: 1,
            message: createMessage({ text: "hello" }),
          },
          {
            "x-telegram-bot-api-secret-token": "wrong",
          },
        ),
      ),
    ).toBe(false);
  });

  it("ties the turn to the bot that received it, so a record for another bot skips it", async (): Promise<void> => {
    const adapter = createTelegramChannel(
      "5550001:bot-secret",
      "secret",
      null,
      null,
      "👀",
    );
    const parsed = await adapter.parse(
      createRequest({ update_id: 1, message: createMessage({ text: "hi" }) }),
    );
    if (parsed.kind !== "message") throw new Error("expected a message");

    expect(parsed.message.identity?.workspaceRef).toBe("5550001");
  });

  it("takes no tie from a token whose part before ':' is not a bot id", async (): Promise<void> => {
    const adapter = createTelegramChannel(
      "sk_live_SECRETPART:rest",
      "secret",
      null,
      null,
      "👀",
    );
    const parsed = await adapter.parse(
      createRequest({ update_id: 1, message: createMessage({ text: "hi" }) }),
    );
    if (parsed.kind !== "message") throw new Error("expected a message");

    expect(parsed.message.identity?.workspaceRef).toBeUndefined();
  });

  it("ignores updates without text content", async () => {
    const adapter = createTelegramChannel(
      "bot-token",
      "secret",
      new Set(["123"]),
      null,
      "👀",
    );

    expect(
      await adapter.parse(
        createRequest({
          update_id: 1,
          message: createMessage({ text: undefined }),
        }),
      ),
    ).toEqual({ kind: "ignore" });
  });

  it("ignores chats outside the allow list", async () => {
    const adapter = createTelegramChannel(
      "bot-token",
      "secret",
      new Set(["999"]),
      null,
      "👀",
    );

    expect(
      await adapter.parse(
        createRequest({
          update_id: 1,
          message: createMessage({ text: "hello" }),
        }),
      ),
    ).toEqual({ kind: "ignore" });
  });

  it("answers an undeclared chat under the wildcard, still gated by sender", async () => {
    const open = createTelegramChannel(
      "bot-token",
      "secret",
      new Set(["*"]),
      null,
      "👀",
    );

    expect(
      (
        await open.parse(
          createRequest({
            update_id: 1,
            message: createMessage({ text: "hello" }),
          }),
        )
      ).kind,
    ).toBe("message");

    const strangers = createTelegramChannel(
      "bot-token",
      "secret",
      new Set(["*"]),
      new Set(["8"]),
      "👀",
    );

    expect(
      await strangers.parse(
        createRequest({
          update_id: 1,
          message: createMessage({ text: "hello" }),
        }),
      ),
    ).toEqual({ kind: "ignore" });
  });

  it("normalizes inbound messages from the main message payload", async () => {
    const adapter = createTelegramChannel(
      "bot-token",
      "secret",
      new Set(["123"]),
      null,
      "👀",
    );

    const parsed = await adapter.parse(
      createRequest({
        update_id: 7,
        message: createMessage({ text: "hello", message_id: 42 }),
      }),
    );

    expect(parsed.kind).toBe("message");
    if (parsed.kind !== "message") {
      throw new Error("Expected Telegram message to be accepted");
    }

    expect(parsed.message.eventId).toBe("tg:7");
    expect(parsed.message.conversationKey).toBe("tg:123");
    expect(parsed.message.channelName).toBe("telegram");
    expect(parsed.message.content).toBe("hello");
    expect(parsed.message.source).toEqual({
      chatId: 123,
      messageId: "123:42",
      threadId: "telegram:123",
      fromUserId: 7,
      fromUsername: "alice",
    });
  });

  it("ignores an edited message, so a correction never starts a second run", async () => {
    const adapter = createTelegramChannel(
      "bot-token",
      "secret",
      new Set(["123"]),
      null,
      "👀",
    );

    const parsed = await adapter.parse(
      createRequest({
        update_id: 8,
        edited_message: createMessage({ text: "edited", message_id: 99 }),
      }),
    );

    expect(parsed).toEqual({ kind: "ignore" });
  });

  it("stores untagged group chatter as context once botUsername is set", async () => {
    const adapter = createGatedAdapter();

    const parsed = await adapter.parse(
      createRequest({
        update_id: 10,
        message: createMessage({
          text: "send the template to the other team",
          chat: GROUP_CHAT,
        }),
      }),
    );

    expect(parsed.kind).toBe("context");
  });

  it("keeps answering every group message when botUsername is unset", async () => {
    const adapter = createTelegramChannel(
      "bot-token",
      "secret",
      new Set(["123"]),
      null,
      "👀",
    );

    const parsed = await adapter.parse(
      createRequest({
        update_id: 11,
        message: createMessage({ text: "hello team", chat: GROUP_CHAT }),
      }),
    );

    expect(parsed.kind).toBe("message");
  });

  it("runs the agent when a group message mentions it", async () => {
    const adapter = createGatedAdapter();
    const text = "@support_bot what is the one-off price";

    const parsed = await adapter.parse(
      createRequest({
        update_id: 12,
        message: createMessage({
          text: text,
          chat: GROUP_CHAT,
          entities: entityFor(text, "@support_bot", "mention"),
        }),
      }),
    );

    expect(parsed.kind).toBe("message");
  });

  it("matches the mention whatever the case, with or without a leading @", async () => {
    const adapter = createGatedAdapter("@Support_Bot");
    const text = "hey @SUPPORT_BOT";

    const parsed = await adapter.parse(
      createRequest({
        update_id: 13,
        message: createMessage({
          text: text,
          chat: GROUP_CHAT,
          entities: entityFor(text, "@SUPPORT_BOT", "mention"),
        }),
      }),
    );

    expect(parsed.kind).toBe("message");
  });

  it("answers a reply to its own message, but not a reply to someone else", async () => {
    const adapter = createGatedAdapter();

    const toBot = await adapter.parse(
      createRequest({
        update_id: 14,
        message: createMessage({
          text: "and with margin?",
          chat: GROUP_CHAT,
          reply_to_message: createMessage({
            text: "here is the template",
            chat: GROUP_CHAT,
            from: {
              id: 99,
              first_name: "Support",
              username: "support_bot",
              is_bot: true,
            },
          }),
        }),
      }),
    );
    expect(toBot.kind).toBe("message");

    const toPerson = await adapter.parse(
      createRequest({
        update_id: 15,
        message: createMessage({
          text: "and with margin?",
          chat: GROUP_CHAT,
          reply_to_message: createMessage({
            text: "here is the template",
            chat: GROUP_CHAT,
          }),
        }),
      }),
    );
    expect(toPerson.kind).toBe("context");
  });

  it("frames the message a reply answers, and leaves a plain message alone", async () => {
    const adapter = createGatedAdapter();

    const reply = await adapter.parse(
      createRequest({
        update_id: 21,
        message: createMessage({
          text: "and with margin?",
          chat: GROUP_CHAT,
          reply_to_message: createMessage({
            text: "here is the template",
            chat: GROUP_CHAT,
            from: {
              id: 99,
              first_name: "Support",
              username: "support_bot",
              is_bot: true,
            },
          }),
        }),
      }),
    );

    if (reply.kind !== "message") {
      throw new Error("Expected a reply to the bot to be accepted");
    }
    expect(reply.message.content).toBe(
      '<replying-to from="Support">\nhere is the template\n</replying-to>\n\nand with margin?',
    );

    const plain = await adapter.parse(
      createRequest({
        update_id: 22,
        message: createMessage({ text: "hello" }),
      }),
    );

    if (plain.kind !== "message") {
      throw new Error("Expected a private message to be accepted");
    }
    expect(plain.message.content).toBe("hello");
  });

  it("truncates a long frame instead of replaying the whole message", async () => {
    const adapter = createGatedAdapter();
    const long = "x".repeat(600);

    const parsed = await adapter.parse(
      createRequest({
        update_id: 23,
        message: createMessage({
          text: "and with margin?",
          chat: GROUP_CHAT,
          reply_to_message: createMessage({
            text: long,
            chat: GROUP_CHAT,
            from: {
              id: 99,
              first_name: "Support",
              username: "support_bot",
              is_bot: true,
            },
          }),
        }),
      }),
    );

    if (parsed.kind !== "message") {
      throw new Error("Expected a reply to the bot to be accepted");
    }
    expect(parsed.message.content).toBe(
      `<replying-to from="Support">\n${"x".repeat(500)}...\n</replying-to>\n\nand with margin?`,
    );
  });

  it("answers a bare slash command and one aimed at it, not one aimed elsewhere", async () => {
    const adapter = createGatedAdapter();

    const bare = await adapter.parse(
      createRequest({
        update_id: 16,
        message: createMessage({
          text: "/new",
          chat: GROUP_CHAT,
          entities: entityFor("/new", "/new", "bot_command"),
        }),
      }),
    );
    expect(bare.kind).toBe("message");

    const mine = await adapter.parse(
      createRequest({
        update_id: 17,
        message: createMessage({
          text: "/new@support_bot",
          chat: GROUP_CHAT,
          entities: entityFor(
            "/new@support_bot",
            "/new@support_bot",
            "bot_command",
          ),
        }),
      }),
    );
    expect(mine.kind).toBe("message");

    const other = await adapter.parse(
      createRequest({
        update_id: 18,
        message: createMessage({
          text: "/new@other_bot",
          chat: GROUP_CHAT,
          entities: entityFor(
            "/new@other_bot",
            "/new@other_bot",
            "bot_command",
          ),
        }),
      }),
    );
    expect(other.kind).toBe("context");
  });

  it("carries the bare command token past the @name suffix and the reply frame", async () => {
    const adapter = createGatedAdapter();

    const suffixed = await adapter.parse(
      createRequest({
        update_id: 24,
        message: createMessage({
          text: "/clear@support_bot",
          chat: GROUP_CHAT,
          entities: entityFor(
            "/clear@support_bot",
            "/clear@support_bot",
            "bot_command",
          ),
        }),
      }),
    );
    if (suffixed.kind !== "message") {
      throw new Error("Expected the suffixed command to be accepted");
    }
    expect(suffixed.message.source.commandToken).toBe("/clear");

    const reply = await adapter.parse(
      createRequest({
        update_id: 25,
        message: createMessage({
          text: "/clear",
          chat: GROUP_CHAT,
          entities: entityFor("/clear", "/clear", "bot_command"),
          reply_to_message: createMessage({
            text: "here is the template",
            chat: GROUP_CHAT,
            from: {
              id: 99,
              first_name: "Support",
              username: "support_bot",
              is_bot: true,
            },
          }),
        }),
      }),
    );
    if (reply.kind !== "message") {
      throw new Error("Expected the reply command to be accepted");
    }
    // The frame wraps the content, so the token has to ride on the source.
    expect(reply.message.content).toContain("<replying-to");
    expect(reply.message.source.commandToken).toBe("/clear");
  });

  it("leaves the command token off a mid-message slash", async () => {
    const adapter = createGatedAdapter();
    const text = "please run /clear for me";

    const parsed = await adapter.parse(
      createRequest({
        update_id: 26,
        message: createMessage({
          text: text,
          chat: GROUP_CHAT,
          entities: entityFor(text, "/clear", "bot_command"),
        }),
      }),
    );

    if (parsed.kind !== "message") {
      throw new Error("Expected the message to be accepted");
    }
    expect(parsed.message.source.commandToken).toBeUndefined();
  });

  it("answers a private chat with no tag at all", async () => {
    const adapter = createGatedAdapter();

    const parsed = await adapter.parse(
      createRequest({
        update_id: 19,
        message: createMessage({ text: "hello" }),
      }),
    );

    expect(parsed.kind).toBe("message");
  });

  it("never runs for another bot, even when that bot tags it", async () => {
    const adapter = createGatedAdapter();
    const text = "@support_bot take this";

    const parsed = await adapter.parse(
      createRequest({
        update_id: 20,
        message: createMessage({
          text: text,
          chat: GROUP_CHAT,
          entities: entityFor(text, "@support_bot", "mention"),
          from: {
            id: 55,
            first_name: "Sam",
            username: "sam_user",
            is_bot: true,
          },
        }),
      }),
    );

    expect(parsed.kind).toBe("context");
  });

  it("accepts a photo with no caption and carries it as an attachment", async () => {
    const parsed = await parseTelegram({
      update_id: 30,
      message: {
        ...createMessage({}),
        photo: [
          { file_id: "small", file_unique_id: "u1", width: 90, height: 90 },
          { file_id: "large", file_unique_id: "u2", width: 1280, height: 1280 },
        ],
      },
    });

    expect(parsed.content).toBe("");
    // Telegram offers a photo at several sizes; the largest is the one to read.
    expect(parsed.attachments?.[0]).toMatchObject({
      type: "image",
      mimeType: "image/jpeg",
      fetchMetadata: { fileId: "large" },
    });
  });

  it("reads a caption as the message text and keeps the document beside it", async () => {
    const parsed = await parseTelegram({
      update_id: 31,
      message: {
        ...createMessage({}),
        caption: "the quarterly numbers",
        document: {
          file_id: "doc-1",
          file_name: "q3.pdf",
          mime_type: "application/pdf",
          file_size: 1024,
        },
      },
    });

    expect(parsed.content).toBe("the quarterly numbers");
    expect(parsed.attachments).toEqual([
      expect.objectContaining({
        type: "file",
        name: "q3.pdf",
        mimeType: "application/pdf",
        size: 1024,
      }),
    ]);
  });

  it("answers a caption that @-mentions the bot", async () => {
    const caption = "@support_bot what is this?";
    const parsed = await createGatedAdapter().parse(
      createRequest({
        update_id: 32,
        message: {
          ...createMessage({ chat: GROUP_CHAT }),
          caption: caption,
          // Caption mentions index caption_entities, so a gate reading `entities` misses them.
          caption_entities: entityFor(caption, "@support_bot", "mention"),
          photo: [{ file_id: "p1", file_unique_id: "u1", width: 8, height: 8 }],
        },
      }),
    );

    expect(parsed.kind).toBe("message");
  });

  it("reads a static sticker the Chat SDK does not model, and skips an animated one", async () => {
    const parsed = await parseTelegram({
      update_id: 33,
      message: {
        ...createMessage({}),
        sticker: { file_id: "st-1", file_unique_id: "u1", emoji: "🎉" },
      },
    });

    expect(parsed.attachments).toEqual([
      expect.objectContaining({
        type: "image",
        name: "sticker-🎉.webp",
        mimeType: "image/webp",
      }),
    ]);
    // The file_id is what send-sticker takes to send the same sticker back.
    expect(parsed.content).toBe("🎉 [sticker file_id: st-1]");

    // A .tgs or .webm sticker is no picture a model can read; the emoji says more.
    const animated = await parseTelegram({
      update_id: 34,
      message: {
        ...createMessage({ text: "nice" }),
        sticker: { file_id: "st-2", file_unique_id: "u2", is_animated: true },
      },
    });
    expect(animated.attachments).toBeUndefined();
  });

  it("carries the emoji as the text of a caption-less animated sticker", async () => {
    const parsed = await parseTelegram({
      update_id: 36,
      message: {
        ...createMessage({}),
        sticker: {
          file_id: "st-3",
          file_unique_id: "u3",
          emoji: "😅",
          is_video: true,
        },
      },
    });

    expect(parsed.content).toBe("😅 [sticker file_id: st-3]");
    expect(parsed.attachments).toBeUndefined();
  });

  it("names the status of an answer that is not JSON", async (): Promise<void> => {
    globalThis.fetch = Object.assign(
      async (): Promise<Response> =>
        new Response("<html>Bad Gateway</html>", { status: 502 }),
      { preconnect: ORIGINAL_FETCH.preconnect },
    );
    const adapter = createTelegramChannel(
      "bot-token",
      "secret",
      null,
      null,
      "👀",
    );
    const parsed = await adapter.parse(
      createRequest({ update_id: 41, message: createMessage({ text: "hi" }) }),
    );
    if (parsed.kind !== "message") throw new Error(parsed.kind);
    try {
      await expect(
        adapter.actions(parsed.message).sendSticker!("st-1"),
      ).rejects.toThrow("Telegram sendSticker failed (502): unknown error");
    } finally {
      globalThis.fetch = ORIGINAL_FETCH;
    }
  });

  describe("a file from a tenant apiUrl", () => {
    afterEach((): void => {
      globalThis.fetch = ORIGINAL_FETCH;
    });

    async function readTenantPhoto(file: () => Response): Promise<Buffer> {
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request): Promise<Response> => {
          const url = new URL(input instanceof Request ? input.url : input);

          return url.pathname.endsWith("/getFile")
            ? Response.json({ ok: true, result: { file_path: "photos/p.jpg" } })
            : file();
        },
        { preconnect: ORIGINAL_FETCH.preconnect },
      );
      const adapter = createTelegramChannel(
        "bot-token",
        "secret",
        null,
        null,
        "👀",
        "https://api.tenant.example",
      );
      const parsed = await adapter.parse(
        createRequest({
          update_id: 40,
          message: {
            ...createMessage({}),
            photo: [
              { file_id: "p1", file_unique_id: "u1", width: 8, height: 8 },
            ],
          },
        }),
      );
      if (parsed.kind !== "message") throw new Error(parsed.kind);
      const [photo] = parsed.message.attachments ?? [];
      const bytes = await photo!.fetchData!();

      return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    }

    it("reads a body within the attachment cap", async () => {
      const restoreDns = stubPublicDns();
      try {
        const bytes = await readTenantPhoto(
          () => new Response(new Uint8Array([1, 2, 3])),
        );
        expect([...bytes]).toEqual([1, 2, 3]);
      } finally {
        restoreDns();
      }
    });

    it("refuses a declared length past the cap before reading it", async () => {
      const restoreDns = stubPublicDns();
      try {
        await expect(
          readTenantPhoto(
            () =>
              new Response("x", {
                headers: { "content-length": String(MAX_ATTACHMENT_BYTES + 1) },
              }),
          ),
        ).rejects.toThrow(/exceeds the download limit/);
      } finally {
        restoreDns();
      }
    });

    it("stops a stream with no length once it passes the cap", async () => {
      const restoreDns = stubPublicDns();
      const chunk = new Uint8Array(1024 * 1024);
      let sent = 0;
      try {
        await expect(
          readTenantPhoto(
            () =>
              new Response(
                new ReadableStream<Uint8Array>({
                  pull: function (controller): void {
                    sent += chunk.byteLength;
                    controller.enqueue(chunk);
                  },
                }),
              ),
          ),
        ).rejects.toThrow(/exceeds the download limit/);
      } finally {
        restoreDns();
      }
      expect(sent).toBeLessThan(MAX_ATTACHMENT_BYTES + 4 * chunk.byteLength);
    });
  });
});

async function parseTelegram(
  payload: Record<string, unknown>,
): Promise<InboundMessage> {
  const adapter = createTelegramChannel(
    "bot-token",
    "secret",
    null,
    null,
    "👀",
  );
  const parsed = await adapter.parse(createRequest(payload));
  if (parsed.kind !== "message") {
    throw new Error(
      `Expected an accepted Telegram message, got ${parsed.kind}`,
    );
  }

  return parsed.message;
}

function createGatedAdapter(
  botUsername: string = "support_bot",
): ChannelAdapter {
  return createTelegramChannel(
    "bot-token",
    "secret",
    new Set(["123"]),
    null,
    "👀",
    undefined,
    { botUsername: botUsername },
  );
}

// The mention gate reads Telegram's per-token entities, not the text.
function entityFor(
  text: string,
  token: string,
  type: string,
): { type: string; offset: number; length: number }[] {
  return [{ type: type, offset: text.indexOf(token), length: token.length }];
}

function createRequest(
  payload: Record<string, unknown>,
  headers: Record<string, string> = {
    "x-telegram-bot-api-secret-token": "secret",
  },
): {
  method: string;
  rawPath: string;
  rawQueryString: string;
  headers: Record<string, string>;
  body: string;
} {
  return {
    method: "POST",
    rawPath: "/v1/runs",
    rawQueryString: "",
    headers: headers,
    body: JSON.stringify(payload),
  };
}

function createMessage(
  overrides: Partial<{
    message_id: number;
    text: string | undefined;
    chat: { id: number; type: string };
    entities: Array<{ type: string; offset: number; length: number }>;
    from: {
      id: number;
      first_name: string;
      username?: string;
      is_bot: boolean;
    };
    reply_to_message: Record<string, unknown>;
  }> = {},
) {
  return {
    message_id: overrides.message_id ?? 42,
    from: overrides.from ?? {
      id: 7,
      first_name: "Alice",
      username: "alice",
      is_bot: false,
    },
    chat: overrides.chat ?? {
      id: 123,
      type: "private",
    },
    date: 1_700_000_000,
    ...(overrides.text !== undefined ? { text: overrides.text } : {}),
    ...(overrides.entities ? { entities: overrides.entities } : {}),
    ...(overrides.reply_to_message
      ? { reply_to_message: overrides.reply_to_message }
      : {}),
  };
}
