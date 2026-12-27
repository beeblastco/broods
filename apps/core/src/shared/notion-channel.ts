import {
  type NotionComment,
  NotionAdapter,
  type NotionMentionMode,
  type NotionWebhookEvent,
  verifyNotionSignature,
} from "@chat-adapter/notion";
import { ConsoleLogger } from "chat";
import { z } from "zod";
import type {
  ChannelActions,
  ChannelAdapter,
  ChannelParseResult,
} from "./channels.ts";
import { isAllowedId, parseChannelWebhookBody } from "./channels.ts";
import { logWarn } from "./log.ts";
import { NOTION_INTEGRATION_PREFIX } from "./runtime-keys.ts";

const NOTION_COMMENT_CREATED = "comment.created";
const NOTION_SIGNATURE_HEADER = "x-notion-signature";
// The one unsigned body core takes, so it is held to a token's shape: it is written to the logs.
const NOTION_HANDSHAKE = z.strictObject({
  verification_token: z.string().regex(/^[A-Za-z0-9_-]{16,256}$/),
});
const NOTION_SOURCE = z.object({
  commentId: z.string(),
  pageId: z.string(),
  threadId: z.string(),
});

type NotionHandshake = z.infer<typeof NOTION_HANDSHAKE>;

type NotionDelivery = NotionWebhookEvent | NotionHandshake;

export interface NotionChannelOptions {
  allowedChannelIds: ReadonlySet<string> | null;
  allowedUserIds: ReadonlySet<string> | null;
  keywords?: string[];
  mentionMode?: NotionMentionMode;
  token: string;
  userName?: string;
  /** Unset until the subscription handshake has been answered in Notion. */
  verificationToken?: string;
}

/** `threadId` is `notion:{pageId}:{discussionId}`: the reply joins that discussion. */
export type NotionSource = z.infer<typeof NOTION_SOURCE>;

// The SDK keeps comment lookup protected; this subclass only opens it.
class BroodsNotionAdapter extends NotionAdapter {
  async commentPage(
    commentId: string,
    event: NotionWebhookEvent,
  ): Promise<{ comment: NotionComment; pageId: string } | null> {
    const comment = await this.retrieveComment(commentId);
    if (!comment) return null;

    return {
      comment: comment,
      pageId: await this.resolvePageId(comment, event),
    };
  }
}

// Notion has no reactions and no typing indicator, so those actions do nothing.
export function createNotionChannel(
  options: NotionChannelOptions,
): ChannelAdapter {
  const transport = new BroodsNotionAdapter({
    keywords: options.keywords,
    logger: new ConsoleLogger("error").child("notion"),
    mentionMode: options.mentionMode,
    token: options.token,
    userName: options.userName,
    verificationToken: options.verificationToken,
  });

  return {
    name: "notion",

    canHandle: function (req): boolean {
      return req.method === "POST";
    },

    // Before the verification token is set, only Notion's unsigned handshake gets in.
    authenticate: function (req): boolean {
      if (!options.verificationToken) {
        return handshakeToken(req.body) !== undefined;
      }
      if (
        !verifyNotionSignature(
          req.body,
          req.headers[NOTION_SIGNATURE_HEADER] ?? null,
          options.verificationToken,
        )
      ) {
        logWarn("Notion webhook signature verification failed");

        return false;
      }

      return true;
    },

    parse: async function (req): Promise<ChannelParseResult> {
      const body = parseChannelWebhookBody<NotionDelivery>("notion", req.body);
      if (body.kind === "ignore") {
        return body;
      }
      const payload = body.payload;
      if ("verification_token" in payload) {
        return answerHandshake(req.body, options.verificationToken);
      }
      const commentId = payload.entity?.id;
      if (payload.type !== NOTION_COMMENT_CREATED || !commentId) {
        return { kind: "ignore", reason: `unsupported:${payload.type}` };
      }
      const found = await transport.commentPage(commentId, payload);
      if (!found) {
        return { kind: "ignore", reason: "comment gone" };
      }
      const parsed = transport.parseMessage({
        comment: found.comment,
        event: payload,
        pageId: found.pageId,
      });
      // The event, not the comment read back, names the author: that keeps out the agent's replies.
      const userId = found.comment.created_by.id;
      if (
        parsed.author.isBot ||
        payload.authors?.some(
          (author) => author.id === userId && author.type !== "person",
        )
      ) {
        return { kind: "ignore", reason: "bot comment" };
      }
      if (!parsed.isMention) {
        return { kind: "ignore", reason: "not mentioned" };
      }
      // The API hyphenates a page id and its URL does not; either names the page.
      if (
        !isAllowedId(options.allowedChannelIds, found.pageId) &&
        !isAllowedId(
          options.allowedChannelIds,
          found.pageId.replaceAll("-", ""),
        )
      ) {
        logWarn("Notion page not in allow list", { pageId: found.pageId });

        return { kind: "ignore", reason: "not allowed" };
      }
      if (!isAllowedId(options.allowedUserIds, userId)) {
        logWarn("Notion user not in allow list", { userId: userId });

        return { kind: "ignore", reason: "not allowed" };
      }
      const source: NotionSource = {
        commentId: found.comment.id,
        pageId: found.pageId,
        threadId: parsed.threadId,
      };
      const userName = found.comment.created_by.name;

      return {
        kind: "message",
        ack: { statusCode: 200 },
        message: {
          eventId: `${NOTION_INTEGRATION_PREFIX}${payload.id}`,
          conversationKey: parsed.threadId,
          channelName: "notion",
          content: parsed.text,
          ...(parsed.attachments.length > 0
            ? { attachments: parsed.attachments }
            : {}),
          identity: {
            workspaceRef: payload.workspace_id,
            channelId: found.pageId,
            threadId: found.comment.discussion_id,
            userId: userId,
            ...(userName ? { userName: userName } : {}),
          },
          source: { ...source },
        },
      };
    },

    actions: function (msg): ChannelActions {
      const source = toNotionSource(msg.source);

      return {
        sendText: async function (text): Promise<void> {
          await transport.postMessage(source.threadId, { markdown: text });
        },
        sendTyping: async function (): Promise<void> {
          return;
        },
        reactToMessage: async function (): Promise<void> {
          return;
        },
      };
    },
  };
}

// Notion shows the token only in this request, so a connection still waiting for it logs it.
function answerHandshake(
  body: string,
  verificationToken: string | undefined,
): ChannelParseResult {
  const token = handshakeToken(body);
  if (verificationToken || !token) {
    return { kind: "ignore", reason: "unexpected handshake" };
  }
  logWarn(
    `Notion webhook verification token received. Paste it into the Verify dialog of the Notion subscription, then set it as verificationToken on this connection: ${token}`,
  );

  return {
    kind: "response",
    reason: "notion verification handshake",
    response: { statusCode: 200 },
  };
}

function handshakeToken(body: string): string | undefined {
  try {
    return NOTION_HANDSHAKE.safeParse(JSON.parse(body)).data
      ?.verification_token;
  } catch {
    return undefined;
  }
}

function toNotionSource(source: Record<string, unknown>): NotionSource {
  const parsed = NOTION_SOURCE.safeParse(source);
  if (!parsed.success) throw new Error("Invalid Notion source payload");

  return parsed.data;
}
