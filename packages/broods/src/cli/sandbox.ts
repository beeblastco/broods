import type { BroodsAccountClient } from "../account.ts";
import { accountClient } from "./account.ts";
import {
  GLOBAL_OPTIONS,
  optionValue,
  pickId,
  confirmed,
  printResult,
  resolveProjectStage,
  positionalArgs,
  refuseExtraArgs,
  wantsJson,
} from "./utils.ts";

// `add` is here for completion; index.ts routes it to its own command.
export const SANDBOX_VERBS = [
  "add",
  "list",
  "instances",
  "get",
  "delete",
  "suspend",
  "resume",
  "terminate",
  "snapshot",
] as const;
const SANDBOX_VERB_ALIASES = new Map([
  ["ls", "list"],
  ["rm", "delete"],
]);
export const SANDBOX_HELP = `Usage: broods sandbox <verb> [sandbox] [args]

Sandboxes are where agents run code. <sandbox> is a sandbox id or name. Your
agent code declares them and \`broods deploy\` syncs them; these verbs read and
act on what is deployed.

Sandboxes:
  add <name> [--agent <name>]            Add a sandbox to the stage without code. The dashboard
                                         shows and edits it; deploy takes it over only when broods/
                                         declares one of the same name. --agent connects it to an
                                         agent built in the dashboard
  list                                   Sandboxes in the account
  instances --project <p> --stage <s>    Recorded status and reservation keys for a stage
  get <sandbox>                          One sandbox with its config (secrets redacted)
  delete <sandbox>                       Delete the sandbox record

Persistent reservations (--key is the reservation key, like an agent's conversation):
  suspend <sandbox> --key <key>          Pause it, keeping its state
  resume <sandbox> --key <key>           Start it again where it stopped
  terminate <sandbox> --key <key>        Drop it and its state
  snapshot <sandbox> <name> --key <key>  Save it as an image this provider's sandboxes can pin

Every verb but add prints JSON when stdout is not a terminal.

Options:
  --agent <name>        With add: the dashboard-built agent to connect it to
  --key <key>           The reservation key
  --output <json|text>  Force JSON or text output
  --json                Print the result as JSON
  --yes                 Skip the delete and terminate confirmation

${GLOBAL_OPTIONS}`;

// The verb itself included; every other verb takes one sandbox.
const ARGUMENT_COUNTS = new Map<string, number>([
  ["list", 1],
  ["snapshot", 3],
]);

export async function sandboxCommand(args: string[]): Promise<void> {
  // Throws on a bad --output before any verb changes something.
  wantsJson(args);
  const [typed, needle, name] = positionalArgs(args);
  if (typed === undefined) {
    console.log(SANDBOX_HELP);

    return;
  }
  const verb = SANDBOX_VERB_ALIASES.get(typed) ?? typed;
  refuseExtraArgs(args, ARGUMENT_COUNTS.get(verb) ?? 2);
  if (!SANDBOX_VERBS.some((known): boolean => known === verb))
    throw new Error(`Unknown sandbox verb: ${verb}\n\n${SANDBOX_HELP}`);
  const client = await accountClient(args);
  if (verb === "list") return await listSandboxes(args, client);
  if (verb === "instances") return await listSandboxInstances(args, client);
  if (!needle) throw new Error(`Missing sandbox.\n\n${SANDBOX_HELP}`);
  const sandboxId = await findSandboxId(client, needle);
  if (verb === "get") return await getSandbox(args, client, sandboxId);
  if (verb === "delete") {
    if (!(await confirmed(args, `Delete sandbox ${needle}?`))) return;
    const deleted = await client.deleteSandbox(sandboxId);
    if (!deleted) throw new Error(`No sandbox ${needle}.`);
    printResult(
      args,
      { deleted: deleted, sandboxId: sandboxId },
      `Deleted ${needle}`,
    );

    return;
  }
  const key = optionValue(args, "--key");
  if (!key)
    throw new Error(`Missing --key <reservation key>.\n\n${SANDBOX_HELP}`);
  switch (verb) {
    case "suspend":
    case "resume": {
      const result =
        verb === "suspend"
          ? await client.suspendSandbox(sandboxId, key)
          : await client.resumeSandbox(sandboxId, key);
      printResult(args, result, `${needle} ${key}: ${result.status}`);

      return;
    }
    case "terminate": {
      const question = `Terminate ${needle} for ${key}? Its state is dropped.`;
      if (!(await confirmed(args, question))) return;
      const result = await client.terminateSandbox(sandboxId, key);
      printResult(args, result, `${needle} ${key}: ${result.status}`);

      return;
    }
    case "snapshot": {
      if (!name) throw new Error(`Missing snapshot name.\n\n${SANDBOX_HELP}`);
      const result = await client.snapshotSandbox(sandboxId, key, name);
      printResult(
        args,
        result,
        `${name}: ${result.status}${result.snapshotId ? ` (${result.snapshotId})` : ""}`,
      );
    }
  }
}

async function findSandboxId(
  client: BroodsAccountClient,
  needle: string,
): Promise<string> {
  const sandboxes = await client.listSandboxes();

  return pickId(
    "sandbox",
    sandboxes.map((sandbox): { id: string; name: string } => ({
      id: sandbox.sandboxId,
      name: sandbox.name,
    })),
    needle,
  );
}

async function getSandbox(
  args: string[],
  client: BroodsAccountClient,
  sandboxId: string,
): Promise<void> {
  const sandbox = await client.getSandbox(sandboxId);
  if (!sandbox) throw new Error(`No sandbox ${sandboxId}.`);
  printResult(
    args,
    sandbox,
    [
      `${sandbox.name} (${sandbox.sandboxId})`,
      ...(sandbox.description ? [sandbox.description] : []),
      JSON.stringify(sandbox.config, null, 2),
    ].join("\n"),
  );
}

async function listSandboxInstances(
  args: string[],
  client: BroodsAccountClient,
): Promise<void> {
  const instances = await client.listSandboxInstances(
    resolveProjectStage(args),
  );
  printResult(
    args,
    { instances: instances },
    instances
      .map((row): string =>
        [
          row.name,
          row.provider,
          row.status,
          `instance=${row.instanceId}`,
          row.sandboxId && row.reservationKey
            ? `sandbox=${row.sandboxId}  key=${row.reservationKey}`
            : "read-only",
        ].join("  "),
      )
      .join("\n") || "No sandbox instances in this stage.",
  );
}

async function listSandboxes(
  args: string[],
  client: BroodsAccountClient,
): Promise<void> {
  const sandboxes = await client.listSandboxes();
  printResult(
    args,
    { sandboxes: sandboxes },
    sandboxes.length === 0
      ? "No sandboxes yet. Declare one in broods/ and run `broods deploy`."
      : sandboxes
          .map(
            (sandbox): string =>
              `${sandbox.name.padEnd(24)} ${sandbox.sandboxId}  ${sandbox.config.provider}`,
          )
          .join("\n"),
  );
}
