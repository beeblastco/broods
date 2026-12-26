# Harness demo

A coding agent that runs Claude Code, Codex, OpenCode or Pi on its own cloud machine. The script sends three messages:

1. Fix the failing test in [`project/`](project).
2. Explain the fix without opening a file, which shows the agent remembers the turn before.
3. Add a feature, and get a correction while it works.

## Run it

Copy it into your project with `bunx broods init --example harness`, then add your model key:

```bash
cd harness
echo "ANTHROPIC_API_KEY=sk-ant-..." >> .env.local
bun install
bunx broods login
bun run dev      # deploys the agent, keep it running
bun run start    # in a second terminal
```

`bun run dev` sends the key to your stage and writes the runtime key the script needs to `.env.local`. The machine and the model calls cost money: about a minute of a small machine per message, plus tokens.

## Change it

- **Harness.** Edit the line under "Switch harness" in [`broods/agents.ts`](broods/agents.ts). Codex needs `OPENAI_API_KEY`; OpenCode and Pi take either key. A conversation stays on the harness it started with, so run the script again for a new one.
- **Project.** Replace `onCreate` with a `git clone` of your repository. It runs once per machine.
- **Approvals.** Set `permissionMode: "allow-edits"` to be asked before commands run (not on Codex). The `tool-approval` demo (`bunx broods init --example tool-approval`) shows how to answer.

Every option is in [Agents](https://docs.broods.app/guides/agents#harness-adapters).
