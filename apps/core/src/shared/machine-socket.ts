// The CLI bundles this file, and the gateway relays these frames unchanged.

import { z } from "zod";

export const COMPUTER_ACTIONS = [
  "cursor_position",
  "double_click",
  "hold_key",
  "key",
  "left_click",
  "left_click_drag",
  "left_mouse_down",
  "left_mouse_up",
  "middle_click",
  "mouse_move",
  "open_application",
  "right_click",
  "screenshot",
  "scroll",
  "triple_click",
  "type",
  "wait",
  "zoom",
] as const;

/** Actions that only look, so they never need approval. */
export const COMPUTER_READ_ACTIONS: ReadonlySet<string> = new Set<
  (typeof COMPUTER_ACTIONS)[number]
>(["cursor_position", "screenshot", "wait", "zoom"]);

// A close reason is capped at 123 bytes, and one cut mid-character reaches the daemon as 1007.
const HOLDER_MAX_BYTES = 40;

export const MACHINE_CLOSE = {
  badFrame: { code: 4400, reason: "Malformed frame" },
  expired: { code: 4419, reason: "Credential expired" },
  occupied: { code: 4423, reason: "Already connected from another daemon" },
  registered: {
    code: 4401,
    reason: "sandbox is registered to a computer, only its key connects",
  },
  replaced: { code: 4409, reason: "Replaced by a newer connection" },
  unauthorized: { code: 4401, reason: "Unauthorized; run broods login" },
  unknownSandbox: {
    code: 4404,
    reason: "No machine sandbox with that name in this account",
  },
} as const;

export const MACHINE_MAX_FRAME_BYTES = 4 * 1024 * 1024;

export const MACHINE_WEBSOCKET_PATH = "/v1/machines/ws";

// Anthropic's computer-use field names; arrays, not tuples: some providers reject tuple items.
export const computerInput = z.object({
  action: z.enum(COMPUTER_ACTIONS),
  coordinate: z
    .array(z.number().int())
    .length(2)
    .optional()
    .describe("[x, y] in screenshot pixels for mouse actions."),
  start_coordinate: z
    .array(z.number().int())
    .length(2)
    .optional()
    .describe("[x, y] where a left_click_drag starts."),
  text: z
    .string()
    .optional()
    .describe(
      "Text for type, the key chord for key and hold_key, the app name or bundle id for open_application, or modifiers to hold during a click, drag or scroll.",
    ),
  scroll_direction: z.enum(["down", "left", "right", "up"]).optional(),
  scroll_amount: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Scroll clicks, default 3."),
  duration: z
    .number()
    .min(0)
    .max(300)
    .optional()
    .describe("Seconds for wait and hold_key."),
  region: z
    .array(z.number().int())
    .length(4)
    .optional()
    .describe("[x0, y0, x1, y1] of the screenshot to zoom into."),
  repeat: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("How many times to press the key."),
});

const computerFrame = computerInput.extend({
  type: z.literal("computer"),
  id: z.string(),
});

const computerResultFrame = z.object({
  type: z.literal("computer-result"),
  id: z.string(),
  text: z.string().optional(),
  image: z.object({ data: z.string(), mediaType: z.string() }).optional(),
  app: z.string().optional(),
  error: z.string().optional(),
});

const credentialFrame = z.object({
  type: z.literal("credential"),
  token: z.string().min(1),
});

const execFrame = z.object({
  type: z.literal("exec"),
  id: z.string(),
  code: z.string(),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  timeoutSeconds: z.number().positive(),
  outputLimitBytes: z.number().positive(),
});

const helloFrame = z.object({
  type: z.literal("hello"),
  sandbox: z.string().min(1),
  hostname: z.string().optional(),
  platform: z.string().optional(),
  computer: z.boolean().optional(),
  // Plain strings: a newer CLI's action must not make an older core refuse the hello.
  computerActions: z.array(z.string()).optional(),
  mcp: z.array(z.string()).optional(),
  // Per process: a reconnect after a network drop reclaims its record, another daemon does not.
  instance: z.string().optional(),
  force: z.boolean().optional(),
  // Display only, so a malformed one reads as absent instead of refusing the daemon.
  specs: z
    .object({
      vcpu: z.number().positive(),
      memoryMb: z.number().positive(),
      storageGb: z.number().positive().optional(),
    })
    .optional()
    .catch(undefined),
});

const mcpCallFrame = z.object({
  type: z.literal("mcp-call"),
  id: z.string(),
  server: z.string(),
  tool: z.string(),
  args: z.record(z.string(), z.unknown()),
});

const mcpListFrame = z.object({
  type: z.literal("mcp-list"),
  id: z.string(),
  server: z.string(),
});

const mcpResultFrame = z.object({
  type: z.literal("mcp-result"),
  id: z.string(),
  result: z.looseObject({ content: z.array(z.unknown()) }).optional(),
  error: z.string().optional(),
});

const mcpToolsFrame = z.object({
  type: z.literal("mcp-tools"),
  id: z.string(),
  tools: z
    .array(
      z.looseObject({
        name: z.string(),
        inputSchema: z.record(z.string(), z.unknown()),
      }),
    )
    .optional(),
  error: z.string().optional(),
});

const readyFrame = z.object({
  type: z.literal("ready"),
  sandboxId: z.string(),
  // Relative, so a daemon whose clock is off still refreshes its stage ticket in time.
  expiresInMs: z.number().optional(),
});

const resultFrame = z.object({
  type: z.literal("result"),
  id: z.string(),
  exitCode: z.number().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  durationMs: z.number(),
  timedOut: z.boolean(),
  truncated: z.boolean(),
});

const coreFrame = z.discriminatedUnion("type", [
  computerFrame,
  execFrame,
  mcpCallFrame,
  mcpListFrame,
  readyFrame,
]);

const daemonFrame = z.discriminatedUnion("type", [
  computerResultFrame,
  credentialFrame,
  helloFrame,
  mcpResultFrame,
  mcpToolsFrame,
  resultFrame,
]);

export type ComputerInput = z.infer<typeof computerInput>;
export type MachineComputerFrame = z.infer<typeof computerFrame>;
export type MachineComputerResultFrame = z.infer<typeof computerResultFrame>;
export type MachineCoreFrame = z.infer<typeof coreFrame>;
export type MachineDaemonFrame = z.infer<typeof daemonFrame>;
export type MachineExecFrame = z.infer<typeof execFrame>;
export type MachineHelloFrame = z.infer<typeof helloFrame>;
export type MachineMcpCallFrame = z.infer<typeof mcpCallFrame>;
export type MachineMcpListFrame = z.infer<typeof mcpListFrame>;
export type MachineMcpResultFrame = z.infer<typeof mcpResultFrame>;
export type MachineMcpToolsFrame = z.infer<typeof mcpToolsFrame>;
export type MachineReadyFrame = z.infer<typeof readyFrame>;
export type MachineResultFrame = z.infer<typeof resultFrame>;

export function occupiedReason(holder: string | undefined): string {
  const host = new TextDecoder().decode(
    new TextEncoder()
      .encode(holder ?? "unknown host")
      .subarray(0, HOLDER_MAX_BYTES),
  );

  return `${MACHINE_CLOSE.occupied.reason} (${host}); pass --force to take it over`;
}

export function machineSocketUrl(baseUrl: string): string {
  const url = new URL(MACHINE_WEBSOCKET_PATH, baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  return url.toString();
}

export function parseCoreFrame(raw: unknown): MachineCoreFrame | null {
  return parseFrame(coreFrame, raw);
}

export function parseDaemonFrame(raw: unknown): MachineDaemonFrame | null {
  return parseFrame(daemonFrame, raw);
}

function parseFrame<Frame>(
  schema: z.ZodType<Frame>,
  raw: unknown,
): Frame | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
