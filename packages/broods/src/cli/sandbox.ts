import { readFile, writeFile } from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import type { BroodsAccountClient } from "../account.ts";
import { accountClient } from "./account.ts";
import {
  GLOBAL_OPTIONS,
  optionValue,
  optionValues,
  pickId,
  confirmed,
  printResult,
  positionalArgs,
  wantsJson,
} from "./utils.ts";

export const SANDBOX_VERBS = [
  "add",
  "list",
  "get",
  "delete",
  "instances",
  "exec",
  "refresh",
  "suspend",
  "resume",
  "terminate",
  "snapshot",
  "stop",
  "start",
  "fork",
  "timeout",
  "network",
  "upload",
  "download",
] as const;
export const SANDBOX_HELP = `Usage: broods sandbox <verb> [sandbox] [args]

Sandboxes are where agents run code. <sandbox> is a sandbox id or name. Your
agent code declares them and \`broods deploy\` syncs them; these verbs read and
act on what is deployed.

Sandboxes:
  add <name> [--agent <name>]            Add a sandbox to the stage without code. The dashboard
                                         shows and edits it; deploy takes it over only when broods/
                                         declares one of the same name. --agent connects it to an
                                         agent built in the dashboard
  list [--name-prefix <p>] [--label k=v]...
                                         Sandboxes in the account, those whose name starts with <p>
                                         and that carry every label given
  get <sandbox>                          One sandbox with its config (secrets redacted)
  delete <sandbox>                       Delete the sandbox record

Persistent reservations (--key is the reservation key, like an agent's conversation):
  instances [sandbox]                    Live reservations with their state and key
  exec <sandbox> [code] --key <key>      Run bash on it; code from stdin when left out
  refresh <sandbox> --key <key>          Ask the provider for its state and record it
  suspend <sandbox> --key <key>          Pause it, keeping its state
  resume <sandbox> --key <key>           Start it again where it stopped
  terminate <sandbox> --key <key>        Drop it and its state
  snapshot <sandbox> <name> --key <key>  Save it as an image this provider's sandboxes can pin
  stop <sandbox> --key <key>             Drop memory and processes, keep the disk (daytona, vercel)
  start <sandbox> --key <key>            Boot a stopped reservation from its disk
  fork <sandbox> [fork-key] --key <key>  Copy it into a new reservation (sandbox, daytona)
  timeout <sandbox> --key <key>          Restart its idle countdown from now
  network <sandbox> --key <key>          Put the config's current network on it (daytona, vercel)
  upload <sandbox> <local|-> <path> --key <key>
                                         Write a local file, or stdin for -, at an absolute path
  download <sandbox> <path> [local] --key <key>
                                         Read a file to a local path, or to stdout

These verbs print JSON when stdout is not a terminal.

Options:
  --agent <name>        With add: the dashboard-built agent to connect it to
  --key <key>           The reservation key
  --output <json|text>  Force JSON or text output
  --json                Print the result as JSON
  --yes                 Skip the delete and terminate confirmation

${GLOBAL_OPTIONS}`;

export async function sandboxCommand(args: string[]): Promise<void> {
  const [verb, needle, name, extra] = positionalArgs(args);
  if (verb === undefined) {
    console.log(SANDBOX_HELP);

    return;
  }
  if (!SANDBOX_VERBS.some((known): boolean => known === verb))
    throw new Error(`Unknown sandbox verb: ${verb}\n\n${SANDBOX_HELP}`);
  const client = await accountClient(args);
  if (verb === "list") return await listSandboxes(args, client);
  if (verb === "instances" && !needle)
    return await listInstances(args, client, undefined);
  if (!needle) throw new Error(`Missing sandbox.\n\n${SANDBOX_HELP}`);
  const sandboxId = await findSandboxId(client, needle);
  if (verb === "instances") return await listInstances(args, client, sandboxId);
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
    case "exec": {
      const code = name ?? (await buffer(process.stdin)).toString("utf8");
      const result = await client.execSandbox(sandboxId, key, code);
      if (wantsJson(args)) console.log(JSON.stringify(result, null, 2));
      else {
        process.stdout.write(result.stdout);
        process.stderr.write(result.stderr);
      }
      if (!result.ok) process.exitCode = result.exitCode ?? 1;

      return;
    }
    case "refresh": {
      const result = await client.refreshSandbox(sandboxId, key);
      printResult(args, result, `${needle} ${key}: ${result.status}`);

      return;
    }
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

      return;
    }
    case "stop":
    case "start": {
      const result =
        verb === "stop"
          ? await client.stopSandbox(sandboxId, key)
          : await client.startSandbox(sandboxId, key);
      printResult(args, result, `${needle} ${key}: ${result.status}`);

      return;
    }
    case "fork": {
      const result = await client.forkSandbox(
        sandboxId,
        key,
        name ? { forkKey: name } : {},
      );
      printResult(
        args,
        result,
        `${needle} ${key} forked to ${result.reservationKey}`,
      );

      return;
    }
    case "timeout": {
      const result = await client.resetSandboxTimeout(sandboxId, key);
      printResult(
        args,
        result,
        `${needle} ${key}: idle countdown restarted (${result.idleTimeoutSeconds}s)`,
      );

      return;
    }
    case "network": {
      const result = await client.applySandboxNetwork(sandboxId, key);
      printResult(
        args,
        result,
        `${needle} ${key}: network ${result.network?.mode ?? "unset"}`,
      );

      return;
    }
    case "upload": {
      if (!name || !extra)
        throw new Error(`Missing local file or path.\n\n${SANDBOX_HELP}`);
      const bytes =
        name === "-" ? await buffer(process.stdin) : await readFile(name);
      const result = await client.uploadSandboxFile(
        sandboxId,
        key,
        extra,
        bytes,
      );
      printResult(args, result, `${result.path}: ${result.bytes} bytes`);

      return;
    }
    case "download": {
      if (!name) throw new Error(`Missing path.\n\n${SANDBOX_HELP}`);
      const bytes = await client.downloadSandboxFile(sandboxId, key, name);
      if (!bytes) throw new Error(`No file at ${name}.`);
      if (extra) await writeFile(extra, bytes);
      else process.stdout.write(bytes);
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

async function listInstances(
  args: string[],
  client: BroodsAccountClient,
  sandboxId: string | undefined,
): Promise<void> {
  const instances = await client.listSandboxInstances(
    sandboxId ? { sandboxId: sandboxId } : {},
  );
  printResult(
    args,
    { instances: instances },
    instances.length === 0
      ? "No live reservations."
      : instances
          .map(
            (instance): string =>
              `${instance.name.padEnd(24)} ${instance.status.padEnd(10)} ${instance.reservationKey}  ${instance.sandboxId ?? "-"}  ${instance.provider}`,
          )
          .join("\n"),
  );
}

async function listSandboxes(
  args: string[],
  client: BroodsAccountClient,
): Promise<void> {
  const labels: Record<string, string> = {};
  for (const label of optionValues(args, "--label")) {
    const at = label.indexOf("=");
    if (at < 1) throw new Error(`--label takes key=value, not ${label}`);
    labels[label.slice(0, at)] = label.slice(at + 1);
  }
  const namePrefix = optionValue(args, "--name-prefix");
  const sandboxes = await client.listSandboxes({
    ...(namePrefix ? { namePrefix: namePrefix } : {}),
    ...(Object.keys(labels).length > 0 ? { labels: labels } : {}),
  });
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
