# `@broods/eve`

An [eve](https://github.com/vercel/eve) 1.x sandbox provider on Broods workspaces. `eve build` fills a template workspace and checkpoints it; each session forks its own workspace from that checkpoint, and ending the session deletes it.

```ts
import { BroodsSandbox } from "@broods/eve";
import { defineSandbox } from "eve/sandbox";

export const environment = BroodsSandbox.environment({
  sandbox: process.env.BROODS_SANDBOX_ID,
});

export default defineSandbox(() => environment.open());
```

Commands run on a fresh sandbox with the workspace mounted (`POST /v1/exec`), so files persist and processes do not. The guide is at [docs.broods.app/guides/agent-frameworks#eve](https://docs.broods.app/guides/agent-frameworks#eve).

## Develop

```bash
bun run check   # types
bun test        # the lifecycle on an in-memory account
```

`scripts/local-verify/cases/eve-provider.ts` runs the same lifecycle on the local stack with a machine sandbox.
