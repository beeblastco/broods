import {
  fakeFileSystemServer,
  type FakeFileSystemServer,
} from "../../apps/core/tests/helpers/fake-file-system.ts";

export interface Message {
  kind:
    | "delete"
    | "undelete"
    | "create"
    | "put"
    | "branch"
    | "endSession"
    | "saves";
  disk: number;
  fence?: number;
  purge?: boolean;
  before?: number;
  file?: number;
  sub?: number;
  early?: boolean;
}

/** A call under way: the request it waits on, what the server said to it, and how it goes on. */
export interface Call {
  /** Its code, until it begins. */
  begin?: () => Promise<unknown>;
  /** The sandbox it asks core to end, by its key and, where it names one, its machine. */
  ends?: { reservationKey: string; externalId?: string };
  /** Asks the server for the names of the disks, which changes nothing. */
  list?: () => Promise<Response>;
  answer?: Response;
  /** The server's last no, which the caller hears only when the model gives the call up. */
  refusal?: Response;
  goOn?: (answer: Response | Error) => void;
  /** Settles once the call waits on a request or is over. */
  arrived?: () => void;
  isOver?: boolean;
  /** A restore or a fork, which goes live at its end. */
  isAttempt?: boolean;
}

export const CORE = "http://core.test";
export const FILE_SYSTEM = "http://file-system.test";
// One step of the model's clock is a second here, as Convex gives each mutation a ms of its own.
const EPOCH = 1_800_000_000_000;
const TICK_MS = 1000;

/**
 * The tests' own file server behind a slow network. A request that changes a disk is kept in
 * `net` and does something each time the model lets it arrive; its caller hears of the first
 * arrival that did what it asked.
 */
export class LifecycleWorld {
  readonly server: FakeFileSystemServer = fakeFileSystemServer();
  readonly net: { message: Message; request: Request; call?: Call }[] = [];
  /** The call whose code runs now; without one a request is answered at once. */
  turn: Call | undefined;
  /** Disk ids in the model's order, and mount token sessions by its numbers. */
  readonly disks: string[] = [];
  readonly sessions = new Map<string, number>();
  /** Every fence the row had. */
  readonly fences = new Set([0]);

  /** A fence as the model counts it: how many the row had before. One it never had is none. */
  count(fence: number): number {
    return this.fences.has(fence)
      ? [...this.fences].filter((earlier) => earlier < fence).length
      : -1;
  }

  /** Answers whether the request did what it asked. */
  async arrive(index: number): Promise<boolean> {
    const sent = this.net[index];
    if (!sent) return false;
    const answer = await this.server.handle(sent.request.clone());
    if (sent.call && answer.ok) {
      sent.call.answer = answer;
      sent.call = undefined;
    } else if (sent.call) sent.call.refusal = answer;

    return answer.ok;
  }

  async fetch(url: string, init?: RequestInit): Promise<Response> {
    const request = new Request(url, init);
    const { turn: call } = this;
    if (call && new URL(url).origin === CORE) {
      call.ends = (await request.json()) as Call["ends"];

      return await this.#hear(call);
    }
    const message = call && (await this.#message(request));
    // What a fork's branch gets before it is live: its limits, and how it saves.
    const isDirect =
      call?.isAttempt &&
      typeof message === "object" &&
      (message.kind === "create" || message.kind === "saves");
    if (!call || !message || isDirect) return await this.server.handle(request);
    // A delete ends its tokens first, which the model leaves out; nothing waits for it.
    if (message === "ignored") return Response.json({});
    call.answer = undefined;
    call.refusal = undefined;
    call.list = undefined;
    if (message === "list")
      call.list = (): Promise<Response> => this.server.handle(request);
    else {
      // The model asks nothing of the answer to a create or a delete, so its caller goes on before
      // the server took it. That of a purge has a step of its own.
      const hears =
        message.kind === "delete" ? message.purge : message.kind !== "create";
      this.net.push({
        message: message,
        request: request,
        ...(hears ? { call: call } : {}),
      });
      if (!hears) return Response.json({ id: this.disks[message.disk] });
    }

    return await this.#hear(call);
  }

  /** What the disk is, in the model's words. */
  slot(disk: number): Record<string, unknown> | null {
    const id = this.disks[disk] ?? "";
    const trashed = this.server.trash.has(id);
    const files = this.server.trash.get(id) ?? this.server.disks.get(id);
    if (!files) return null;
    const {
      fence = 0,
      tokensFrom = 0,
      revokedSubs = [],
      ack,
    } = this.server.settings.get(id) ?? {};

    return {
      trashed: trashed,
      fence: this.count(fence),
      files: [...files.keys()]
        .map((name) => Number(name.slice(1)))
        .sort(ascending),
      from: modelTime(tokensFrom),
      ended: [...new Set(revokedSubs)]
        .map((session) => this.sessions.get(session)!)
        .sort(ascending),
      early: ack === "local",
    };
  }

  async #hear(call: Call): Promise<Response> {
    const heard = new Promise<Response | Error>((resolve) => {
      call.goOn = resolve;
    });
    call.arrived?.();
    const answer = await heard;
    if (answer instanceof Error) throw answer;

    return answer;
  }

  async #message(
    request: Request,
  ): Promise<Message | "list" | "ignored" | undefined> {
    const { pathname, searchParams: query } = new URL(request.url);
    const [, , , id = "", route = ""] = pathname.split("/");
    if (pathname === "/v1/disks") return "list";
    const disk = this.disks.indexOf(id);
    const fence = Number(query.get("fence"));
    switch (`${request.method} ${route}`) {
      case "DELETE ":
        return {
          kind: "delete",
          disk: disk,
          fence: fence,
          purge: query.get("purge") === "1",
        };
      case "PUT ":
        return { kind: "create", disk: disk };
      case "PATCH ": {
        const { ack } = (await request.clone().json()) as { ack: string };

        return { kind: "saves", disk: disk, early: ack === "local" };
      }
      case "PUT file":
        return {
          kind: "put",
          disk: disk,
          file: Number(query.get("path")?.replace(/^\/?f/, "")),
        };
      case "POST undelete":
        // The server ends the tokens of `before` itself too.
        return {
          kind: "undelete",
          disk: disk,
          fence: fence,
          before: modelTime(Number(query.get("before")) + 1),
        };
      case "POST branches":
        return { kind: "branch", disk: 0 };
      case "POST revoke": {
        const { sub } = (await request.clone().json()) as { sub?: string };

        return sub === undefined
          ? "ignored"
          : { kind: "endSession", disk: disk, sub: this.sessions.get(sub) };
      }
      default:
        return undefined;
    }
  }
}

/** Orders numbers for `sort`. */
export function ascending(a: number, b: number): number {
  return a - b;
}

/** Unix ms of a time of the model. */
export function realTime(time: number): number {
  return EPOCH + time * TICK_MS;
}

/** The first time of the model at or after it; any before its time 0 is 0. */
export function modelTime(unixMs: number): number {
  return Math.max(0, Math.ceil((unixMs - EPOCH) / TICK_MS));
}
