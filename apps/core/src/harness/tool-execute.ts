import { isSecretName } from "@broods/convex/model/secretNames";
import type { ToolSet } from "ai";
import { redactWithRunSecrets } from "../shared/log.ts";
import type { ResolvedWorkspace } from "../shared/workspaces.ts";
import type { Session } from "./session.ts";
import type { SandboxStandIn } from "./tools/sandbox-stand-in.ts";

// A shorter value ("test", "1234") turns up in ordinary output, and masking it would garble that.
const MIN_MASKED_SECRET_LENGTH = 8;

const AsyncGeneratorFunction = Object.getPrototypeOf(
  async function* (): AsyncGenerator<never, void, void> {},
).constructor as new () => unknown;

export type ToolExecute = NonNullable<ToolSet[string]["execute"]>;

export interface ToolExecuteHooks {
  before?: (input: unknown) => Promise<unknown>;
  after?: (output: unknown, input: unknown) => Promise<unknown>;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return Boolean(
    value && typeof value === "object" && Symbol.asyncIterator in value,
  );
}

// The SDK streams only when execute returns an AsyncIterable, and a wrapper must pick its
// shape before it starts the tool, so this checks the function, not a call's result.
function isStreamingExecute(execute: ToolExecute): boolean {
  return execute instanceof AsyncGeneratorFunction;
}

// Only awaited onToolExecutionStart callbacks can reorder calls, so `reserve` before those.
export function serializeToolCalls(
  tools: ToolSet,
  target: string | ReadonlySet<string>,
): {
  tools: ToolSet;
  reserve: (toolCall: { toolName: string; toolCallId: string }) => void;
} {
  const names =
    typeof target === "string"
      ? new Set<string>([target])
      : new Set<string>(target);
  const turns = new Map<string, ReturnType<typeof takeTurn>>();
  let last: Promise<void> = Promise.resolve();
  let wrappedAny = false;
  const wrapped: ToolSet = { ...tools };

  for (const name of names) {
    const tool = tools[name];
    if (
      typeof tool?.execute !== "function" ||
      isStreamingExecute(tool.execute)
    ) {
      continue;
    }
    wrappedAny = true;
    const call = tool.execute;
    wrapped[name] = {
      ...tool,
      execute: async (...args: Parameters<ToolExecute>): Promise<unknown> => {
        const [, { toolCallId, abortSignal }] = args;
        const turn = turns.get(toolCallId) ?? takeTurn(toolCallId);
        turns.delete(toolCallId);
        const stopped = Promise.withResolvers<void>();
        const stop = (): void => stopped.resolve();
        abortSignal?.addEventListener("abort", stop, { once: true });
        try {
          if (!abortSignal?.aborted) {
            await Promise.race([turn.after, stopped.promise]);
          }
          abortSignal?.throwIfAborted();

          return await call(...args);
        } finally {
          abortSignal?.removeEventListener("abort", stop);
          // A dropped call still frees the next only after the one before it.
          void turn.after.then(turn.done);
        }
      },
    } as ToolSet[string];
  }

  if (!wrappedAny) {
    return { tools: tools, reserve: (): void => {} };
  }

  return {
    tools: wrapped,
    reserve: (toolCall: { toolName: string; toolCallId: string }): void => {
      if (names.has(toolCall.toolName)) takeTurn(toolCall.toolCallId);
    },
  };

  function takeTurn(toolCallId: string): {
    after: Promise<void>;
    done: () => void;
  } {
    const done = Promise.withResolvers<void>();
    const turn = { after: last, done: done.resolve };
    turns.set(toolCallId, turn);
    last = done.promise;

    return turn;
  }
}

// The SDK takes a streaming tool's last yield as its result, so `after` maps that one.
export function wrapToolExecute(
  tools: ToolSet,
  hooks: (name: string) => ToolExecuteHooks,
): ToolSet {
  const wrapped: ToolSet = {};
  for (const [name, tool] of Object.entries(tools)) {
    const originalExecute = tool.execute;
    if (typeof originalExecute !== "function") {
      wrapped[name] = tool;
      continue;
    }
    const call = originalExecute as (
      input: unknown,
      options: unknown,
    ) => unknown;
    const { before, after } = hooks(name);
    wrapped[name] = {
      ...tool,
      execute: isStreamingExecute(originalExecute)
        ? async function* (input: unknown, options: unknown) {
            const args = await runBefore(before, input);
            const result = call(args, options);
            let last: unknown;
            if (isAsyncIterable(result)) {
              for await (const output of result) {
                last = output;
                yield output;
              }
            } else {
              last = await result;
            }
            const settled = await runAfter(after, last, args);
            if (settled !== last || !isAsyncIterable(result)) yield settled;
          }
        : async (input: unknown, options: unknown) => {
            const args = await runBefore(before, input);

            return runAfter(after, await call(args, options), args);
          },
    } as ToolSet[string];
  }

  return wrapped;
}

export function wrapToolsWithOwnerFence(
  tools: ToolSet,
  session: Pick<Session, "assertRecentOwner">,
): ToolSet {
  return wrapToolExecute(tools, () => ({
    before: async (input: unknown) => {
      await session.assertRecentOwner?.();

      return input;
    },
  }));
}

// Masks secret `envVars` a tool prints, before the model reads them. `read` stays raw: an agent
// that writes back what it read would put the mask in the file.
export function wrapToolsWithSecretMask(
  tools: ToolSet,
  attached: readonly Pick<ResolvedWorkspace, "sandbox">[],
  standIns?: ReadonlyMap<string, SandboxStandIn>,
): ToolSet {
  const secrets = secretEnvValues(attached);
  if (secrets.length === 0) return tools;

  const wrapped: ToolSet = {};
  for (const [name, tool] of Object.entries(tools)) {
    const call = tool.execute;
    if (
      typeof call !== "function" ||
      name === "read" ||
      standIns?.get(name)?.runsAs.includes("read")
    ) {
      wrapped[name] = tool;
      continue;
    }
    wrapped[name] = {
      ...tool,
      execute: isStreamingExecute(call)
        ? async function* (...args: Parameters<ToolExecute>) {
            try {
              for await (const output of call(...args)) {
                yield redactWithRunSecrets(output, secrets);
              }
            } catch (error) {
              throw maskedError(error, secrets);
            }
          }
        : async (...args: Parameters<ToolExecute>): Promise<unknown> => {
            try {
              return redactWithRunSecrets(await call(...args), secrets);
            } catch (error) {
              throw maskedError(error, secrets);
            }
          },
    } as ToolSet[string];
  }

  return wrapped;
}

function maskedError(error: unknown, secrets: readonly string[]): unknown {
  if (!(error instanceof Error)) return redactWithRunSecrets(error, secrets);
  const message = redactWithRunSecrets(error.message, secrets);

  return message === error.message ? error : new Error(message);
}

async function runAfter(
  after: ToolExecuteHooks["after"],
  output: unknown,
  input: unknown,
): Promise<unknown> {
  return after ? await after(output, input) : output;
}

async function runBefore(
  before: ToolExecuteHooks["before"],
  input: unknown,
): Promise<unknown> {
  return before ? await before(input) : input;
}

// Each value as it is and as JSON escapes it, for a command that prints JSON.
function secretEnvValues(
  attached: readonly Pick<ResolvedWorkspace, "sandbox">[],
): string[] {
  return attached.flatMap(({ sandbox }) =>
    Object.entries(sandbox?.envVars ?? {}).flatMap(([name, value]) =>
      value && value.length >= MIN_MASKED_SECRET_LENGTH && isSecretName(name)
        ? [value, JSON.stringify(value).slice(1, -1)]
        : [],
    ),
  );
}
