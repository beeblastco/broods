import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { MCP_PROTOCOL_VERSION } from "../../apps/core/src/shared/mcp-protocol.ts";

const CLI = join(
  import.meta.dir,
  "..",
  "..",
  "packages",
  "broods",
  "src",
  "cli",
  "index.ts",
);

export interface McpAnswer {
  ok: boolean;
  text: string;
}

/** A real `broods mcp` process, called one tool at a time. It dies after 90 seconds. */
export function startMcp(
  cwd: string,
  env: NodeJS.ProcessEnv,
): {
  call: (name: string, args: Record<string, unknown>) => Promise<McpAnswer>;
  stop: () => void;
} {
  const server = spawn("bun", [CLI, "mcp"], {
    cwd: cwd,
    env: env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: server.stdout })[
    Symbol.asyncIterator
  ]();
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpAnswer> => {
    const request = {
      jsonrpc: "2.0",
      id: name,
      method: "tools/call",
      params: {
        name: name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": {
            name: "local-verify",
            version: "1",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    };
    server.stdin.write(`${JSON.stringify(request)}\n`);
    const line = await lines.next();
    if (line.done) throw new Error(`broods mcp closed before ${name} answered`);
    const { result } = JSON.parse(line.value) as {
      result?: { content: Array<{ text: string }>; isError?: boolean };
    };

    return {
      ok: result !== undefined && result.isError !== true,
      text: result?.content[0]?.text ?? line.value,
    };
  };
  const timer = setTimeout((): void => {
    server.kill();
  }, 90_000);

  return {
    call: call,
    stop: (): void => {
      clearTimeout(timer);
      server.kill();
    },
  };
}
