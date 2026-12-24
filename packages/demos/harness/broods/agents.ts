import { readFileSync } from "node:fs";
import { defineAgent, defineHarness, defineSandbox, env } from "broods";

const MODELS = {
  claude: {
    provider: { anthropic: { apiKey: env("ANTHROPIC_API_KEY") } },
    model: { provider: "anthropic", modelId: "claude-sonnet-5-6" },
  },
  gpt: {
    provider: { openai: { apiKey: env("OPENAI_API_KEY") } },
    model: { provider: "openai", modelId: "gpt-5.5" },
  },
} as const;

// Switch harness by changing this one line, for example to { type: "codex", ...MODELS.gpt }.
const { type, ...llm } = { type: "claude-code", ...MODELS.claude } as const;

export const machine = defineSandbox({
  name: "harness-machine",
  provider: "sandbox",
  persistent: true,
  permissionMode: "bypass",
  network: { mode: "allow-all" },
  // For your own project: ["git clone https://github.com/you/repo $HOME/cart"].
  onCreate: [
    "mkdir -p $HOME/cart",
    copyFile("cart.mjs"),
    copyFile("cart.test.mjs"),
  ],
});

export const codingAgent = defineAgent({
  name: "harness-coder",
  ...llm,
  harness: defineHarness({ type: type, permissionMode: "allow-all" }),
  // The harness runs on the first sandbox.
  sandboxes: [machine],
  agent: {
    system:
      "Work in your current folder. When it has no cart.mjs yet, copy the files from $HOME/cart into it first. Run tests with `node --test`. Answer in at most three sentences.",
  },
  publicAccess: true,
});

// The shell command that writes a file of `project/` on the machine.
function copyFile(name: string): string {
  const content = readFileSync(
    new URL(`../project/${name}`, import.meta.url),
    "base64",
  );

  return `echo ${content} | base64 -d > "$HOME/cart/${name}"`;
}
