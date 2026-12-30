// Re-cuts patches/ for the adapters in ADAPTERS: `bun build --compile` does not embed the v1
// `new URL("./bridge/...")` assets, and the adapters need fixes. Run after bumping one, then
// `bun install` and `bun run format`.

import { $ } from "bun";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const ADAPTERS = [
  "@ai-sdk/harness-claude-code",
  "@ai-sdk/harness-deepagents",
  "@ai-sdk/harness-opencode",
];
// `pipe` does not forward errors, and a stream error nobody listens to ends the whole process.
const CLAUDE_CODE_OUTPUT_FIX: [string, string][] = [
  [
    "\t\tthis.source = source;\n",
    '\t\tthis.source = source;\n\t\tsource.on("error", (error) => {\n\t\t\tthis.kill();\n\t\t\tthis.fail(error);\n\t\t});\n',
  ],
];
// Deep Agents stores messages as deltas on every checkpoint, and the bridge keeps only the last
// one, so each turn forgot the chat. These keep all of them, in memory and in the saved file.
const DEEPAGENTS_MEMORY_FIX: [string, string][] = [
  [
    "function pruneMemorySaver({ saver }) {\n",
    "function pruneMemorySaver({ saver }) {\n\treturn;\n",
  ],
  [
    "\t\t\t\tconst checkpointId = getLatestCheckpointId(checkpoints);\n\t\t\t\tif (checkpointId === void 0) continue;\n",
    "\t\t\t\tfor (const checkpointId of Object.keys(checkpoints)) {\n",
  ],
  [
    "const [checkpoint, metadata] = checkpoints[checkpointId];",
    "const [checkpoint, metadata, parentId] = checkpoints[checkpointId];",
  ],
  [
    '\t\t\t\t\tencodeBytes(metadata),\n\t\t\t\t\t""\n\t\t\t\t].join("\t"));\n',
    '\t\t\t\t\tencodeBytes(metadata),\n\t\t\t\t\tparentId === void 0 ? "" : encodeString(parentId)\n\t\t\t\t].join("\t"));\n\t\t\t\t}\n',
  ],
];
// A bridge whose core died, or whose row is gone, keeps the fixed port, so later launches on its
// machine fail. With an address in the row it may be healthy and hold the only copy of the chat.
const LEFT_OVER_BRIDGE_FIX: [string, string][] = [
  [
    "command: `node ${shellQuote(`${bootstrapDir}/bridge.mjs`)} --workdir ",
    `command: \`\${coords ? "" : \`( for p in /proc/[0-9]*/cmdline; do { IFS= read -rd "" a; IFS= read -rd "" b; } <$p && [ "$a" = node ] && [ "$b" = \${shellQuote(\`\${bootstrapDir}/bridge.mjs\`)} ] && kill -KILL -- "-$(cut -d' ' -f5 $(dirname $p)/stat)" && for i in $(seq 100); do grep -q . $p || break; sleep 0.05; done; done ) 2>/dev/null; \`}node \${shellQuote(\`\${bootstrapDir}/bridge.mjs\`)} --workdir `,
  ],
];
// A turn that fails to start hands the promise of its end to nobody, and that one still rejects.
const TURN_END_FIX: [string, string][] = [
  [
    "\t\tconst done = new Promise((resolve, reject) => {\n\t\t\tpendingResolve = resolve;\n\t\t\tpendingReject = reject;\n\t\t});\n",
    "\t\tconst done = new Promise((resolve, reject) => {\n\t\t\tpendingResolve = resolve;\n\t\t\tpendingReject = reject;\n\t\t});\n\t\tdone.catch(() => {});\n",
  ],
];
// The bridge exits without its engine, which holds about 400 MB of the machine's memory. The abort
// comes first: a command the engine runs has its own process group and would go on without it. Only
// the first abort waits for the save, and a stopped turn has sent that, so the stop waits for it.
// The signal also ends an engine that is still starting, or that would start after the stop.
const OPENCODE_ENGINE_FIX: [string, string][] = [
  [
    "\tonStart: runTurn,\n\tonStop: () => runtime.sessionId ? { openCodeSessionId: runtime.sessionId } : {}\n",
    "\tonStart: (start, turn) => runtime.turn = runTurn(start, turn),\n\tonDestroy: () => endRuntime(),\n\tonStop: async () => {\n\t\tawait endRuntime(runtime.turn);\n\t\treturn runtime.sessionId ? { openCodeSessionId: runtime.sessionId } : {};\n\t}\n",
  ],
  [
    "const runtime = {\n",
    "const engineStop = new AbortController();\nconst runtime = {\n",
  ],
  [
    "\t\t\ttimeout: 3e4,\n",
    "\t\t\ttimeout: 3e4,\n\t\t\tsignal: engineStop.signal,\n",
  ],
  [
    "function closeRuntime() {\n",
    "async function endRuntime(turn) {\n\tconst { client, sessionId } = runtime;\n\tif (client && sessionId) await Promise.race([Promise.allSettled([legacySessionAbort({ client, sessionId }), turn]), new Promise((resolve) => setTimeout(resolve, 2e3))]);\n\tengineStop.abort();\n\tcloseRuntime();\n}\nfunction closeRuntime() {\n",
  ],
];
// pnpm makes `.bin/opencode` a shell script that starts the engine as a child, so the stop signal
// ended only that shell. Every install writes the script again, so the link comes right after it.
const OPENCODE_ENGINE_LINK_FIX: [string, string][] = [
  [
    '{ command: "./node_modules/.bin/opencode --version" }',
    '{ command: "ln -sf ../opencode-ai/bin/opencode.exe node_modules/.bin/opencode" }, { command: "./node_modules/.bin/opencode --version" }',
  ],
];
// The run's stop signal killed the bridge before it could end its work and answer the stop. A stop
// while the bridge starts, or one it does not answer, still ends it, and the wait after that
// removes its files.
const LAUNCH_FIX: [string, string][] = [
  [
    "\t\t\tconst proc = await toolSafeSandboxSession.spawn({\n",
    '\t\t\tconst { abortSignal = new AbortController().signal } = startOpts;\n\t\t\tconst launch = new AbortController();\n\t\t\tconst stopLaunch = () => launch.abort(abortSignal.reason);\n\t\t\tabortSignal.addEventListener("abort", stopLaunch);\n\t\t\tif (abortSignal.aborted) stopLaunch();\n\t\t\tconst proc = await toolSafeSandboxSession.spawn({\n',
  ],
  [
    "\t\t\t\tenv,\n\t\t\t\tabortSignal: startOpts.abortSignal\n\t\t\t});\n\t\t\tconst stderrTail = [];\n",
    '\t\t\t\tenv,\n\t\t\t\tabortSignal: launch.signal\n\t\t\t});\n\t\t\tabortSignal.removeEventListener("abort", stopLaunch);\n\t\t\ttry {\n\t\t\tconst stderrTail = [];\n',
  ],
  [
    "\t\t\tconst bridgeEndpoint = await resolveBridgeEndpoint({\n\t\t\t\tsandboxSession,\n\t\t\t\tport: boundPort,\n\t\t\t\tportEndpointOverride: settings.portEndpoint\n\t\t\t});\n",
    '\t\t\tconst bridgeEndpoint = await Promise.race([resolveBridgeEndpoint({\n\t\t\t\tsandboxSession,\n\t\t\t\tport: boundPort,\n\t\t\t\tportEndpointOverride: settings.portEndpoint\n\t\t\t}), new Promise((_, reject) => {\n\t\t\t\tif (abortSignal.aborted) reject(abortSignal.reason);\n\t\t\t\tabortSignal.addEventListener("abort", () => reject(abortSignal.reason));\n\t\t\t})]);\n',
  ],
];
// A bridge whose engine is not up yet does not know the chat's id: core does.
const OPENCODE_STOP_FIX: [string, string][] = [
  ...LAUNCH_FIX,
  endBridgeFix("function validateBuiltinToolFiltering("),
  [
    '\t\t\t\t\tchannel.send({ type: "stop" });\n\t\t\t\t} catch (err) {\n\t\t\t\t\tclearTimeout(timer);\n\t\t\t\t\tunsub();\n\t\t\t\t\treject(err);\n\t\t\t\t}\n\t\t\t});\n',
    '\t\t\t\t\tchannel.send({ type: "stop" });\n\t\t\t\t} catch (err) {\n\t\t\t\t\tclearTimeout(timer);\n\t\t\t\t\tunsub();\n\t\t\t\t\treject(err);\n\t\t\t\t}\n\t\t\t}).catch(async (error) => {\n\t\t\t\tawait endBridge(proc);\n\t\t\t\tchannel.close();\n\t\t\t\tthrow error;\n\t\t\t});\n',
  ],
  [
    "\t\t\t\t\ttry {\n\t\t\t\t\t\tawait proc?.kill();\n\t\t\t\t\t} catch {}\n",
    "\t\t\t\t\tawait endBridge(proc);\n",
  ],
  [
    "clearTimeout(stopTimer);\n\t\t\t\ttry {\n\t\t\t\t\tawait proc?.kill();\n\t\t\t\t} catch {}\n",
    "clearTimeout(stopTimer);\n\t\t\t\tawait endBridge(proc);\n",
  ],
  [
    '\t\t\t\t\t...data != null && typeof data === "object" && !Array.isArray(data) ? { ...data } : {},\n',
    '\t\t\t\t\t...latestOpenCodeSessionId ? { openCodeSessionId: latestOpenCodeSessionId } : {},\n\t\t\t\t\t...data != null && typeof data === "object" && !Array.isArray(data) ? { ...data } : {},\n',
  ],
];
// Without these a stop reports success before the bridge has saved the chat, or when it could not.
const DEEPAGENTS_STOP_REPLY_FIX: [string, string][] = [
  [
    '\t\t\t\tsendControl(ws, {\n\t\t\t\t\ttype: "bridge-stop",\n\t\t\t\t\tdata: await onStop?.() ?? {}\n\t\t\t\t});\n',
    '\t\t\t\ttry {\n\t\t\t\t\tsendControl(ws, {\n\t\t\t\t\t\ttype: "bridge-stop",\n\t\t\t\t\t\tdata: await onStop?.() ?? {}\n\t\t\t\t\t});\n\t\t\t\t} catch (error) {\n\t\t\t\t\tsendControl(ws, { type: "bridge-stop", data: { error: String(error) } });\n\t\t\t\t\treturn;\n\t\t\t\t}\n',
  ],
  [
    "\tonStop: async () => {\n\t\tawait closeMcpClient();\n",
    "\tonStop: async () => {\n\t\tawait closeMcpClient().catch(() => {});\n",
  ],
];
// A command would outlive its bridge. It shares the session, but under `timeout` not the process
// group. What a turn that ended by itself left running goes on.
const DEEPAGENTS_COMMANDS_FIX: [string, string][] = [
  [
    '\t\t\tcase "stop":\n',
    '\t\t\tcase "stop":\n\t\t\t\tif (activeTurn) turnAbort?.abort();\n',
  ],
  [
    "\t\tawait saveMemorySaver({\n\t\t\tpath: conversationCheckpointPath,\n\t\t\tsaver: checkpointer\n\t\t});\n\t\treturn {};\n",
    "\t\ttry {\n\t\t\tawait saveMemorySaver({\n\t\t\t\tpath: conversationCheckpointPath,\n\t\t\t\tsaver: checkpointer\n\t\t\t});\n\t\t} finally {\n\t\t\tif (currentTurn?.abortSignal.aborted) await endCommands().catch(() => {});\n\t\t}\n\t\treturn {};\n",
  ],
  [
    "async function closeMcpClient() {\n",
    `async function endCommands() {
\tconst statOf = (id) => readFile(\`/proc/\${id}/stat\`, "utf8").then((stat) => {
\t\tconst end = stat.lastIndexOf(")");
\t\treturn end === -1 ? [] : stat.slice(end + 2).split(" ");
\t}, () => []);
\tconst isPid = (value) => typeof value === "string" && /^[1-9]\\d*$/.test(value);
\tconst [, , , session] = await statOf(pid);
\tif (!isPid(session)) return;
\tconst launchers = /* @__PURE__ */ new Set();
\tfor (let id = String(pid); isPid(id) && !launchers.has(id);) {
\t\tlaunchers.add(id);
\t\tconst [, parent, , itsSession] = await statOf(id);
\t\tid = itsSession === session && isPid(parent) ? parent : void 0;
\t}
\tfor (let round = 0, found = true; found && round < 100; round++) {
\t\tfound = false;
\t\tfor (const id of (await readdir("/proc")).filter((name) => /^\\d+$/.test(name) && !launchers.has(name))) {
\t\t\tconst [state, , , itsSession] = await statOf(id);
\t\t\tif (!isPid(itsSession) || itsSession !== session || state === "Z") continue;
\t\t\tfound = true;
\t\t\ttry {
\t\t\t\tprocess.kill(Number(id), "SIGKILL");
\t\t\t} catch {}
\t\t}
\t}
}
async function closeMcpClient() {
`,
  ],
];
const DEEPAGENTS_STOP_FIX: [string, string][] = [
  ...LAUNCH_FIX,
  endBridgeFix("function createSession("),
  [
    '\t\t\tawait teardown({\n\t\t\t\tchannel,\n\t\t\t\tproc,\n\t\t\t\toperation: "stop"\n\t\t\t});\n',
    `\t\t\ttry {
\t\t\t\tawait saveAndStop({ channel, proc, sessionId });
\t\t\t} catch (error) {
\t\t\t\tawait endBridge(proc);
\t\t\t\tchannel.close();
\t\t\t\tthrow error;
\t\t\t}
\t\t\tawait teardown({ channel, proc }).catch(() => {});
`,
  ],
  [
    "async function teardown({ channel, proc, operation }) {\n\tchannel.beginClose();\n\ttry {\n\t\tif (!channel.isClosed())",
    `async function saveAndStop({ channel, proc, sessionId }) {
\tconst { promise, resolve, reject } = Promise.withResolvers();
\tpromise.catch(() => {});
\tconst fail = (why) => reject(/* @__PURE__ */ new Error(\`deepagents session \${sessionId} was not saved: \${why}\`));
\tconst timer = setTimeout(() => fail("no answer to stop within 30s"), 3e4);
\tconst unsubscribe = channel.on("bridge-stop", ({ data }) => {
\t\tchannel.beginClose();
\t\tif (data?.error) fail(data.error);
\t\telse resolve();
\t});
\tif (proc) proc.wait().then(({ exitCode }) => exitCode === 0 ? resolve() : fail(\`the bridge ended with \${exitCode}\`), () => {});
\telse channel.onClose(() => fail("the bridge closed the connection"));
\ttry {
\t\tchannel.send({ type: "stop" });
\t\tawait promise;
\t} finally {
\t\tclearTimeout(timer);
\t\tunsubscribe();
\t}
}
async function teardown({ channel, proc, operation }) {
\tchannel.beginClose();
\ttry {
\t\tif (operation && !channel.isClosed())`,
  ],
  [
    "\t\ttry {\n\t\t\tawait proc?.kill();\n\t\t} catch {}\n",
    "\t\tawait endBridge(proc);\n",
  ],
];
// The library reads the skills again only when its saved list is null. The files can be newer than
// that list also without a change this turn: the turn that changed them may not have been saved.
const DEEPAGENTS_SKILLS_FIX: [string, string][] = [
  [
    "\t\tif (agent != null && start.skillsChanged === true) await agent.updateState(config, { skillsMetadata: new Overwrite([]) });\n",
    "",
  ],
  [
    "\tlet resumeInput = { messages: [{\n",
    "\tlet resumeInput = { ...start.skillsPaths?.length ? { skillsMetadata: null } : {}, messages: [{\n",
  ],
];
const BRIDGE_FIXES: Record<string, [string, string][]> = {
  "@ai-sdk/harness-deepagents": [
    ...DEEPAGENTS_MEMORY_FIX,
    ...DEEPAGENTS_STOP_REPLY_FIX,
    ...DEEPAGENTS_COMMANDS_FIX,
    ...DEEPAGENTS_SKILLS_FIX,
  ],
  "@ai-sdk/harness-opencode": OPENCODE_ENGINE_FIX,
};
const CORE_FIXES: Record<string, [string, string][]> = {
  "@ai-sdk/harness-deepagents": DEEPAGENTS_STOP_FIX,
  "@ai-sdk/harness-opencode": [
    ...OPENCODE_ENGINE_LINK_FIX,
    ...OPENCODE_STOP_FIX,
  ],
};
const BRIDGE_ASSET = /new URL\("\.\/bridge\/([^"]+)", import\.meta\.url\)/g;

interface PackageJson {
  dependencies: Record<string, string>;
  patchedDependencies?: Record<string, string>;
}

const core: PackageJson = await Bun.file(
  join(ROOT, "apps/core/package.json"),
).json();
const root: PackageJson = await Bun.file(join(ROOT, "package.json")).json();
const patched: Record<string, string> = {};
for (const [key, path] of Object.entries(root.patchedDependencies ?? {})) {
  if (!ADAPTERS.some((name) => key.startsWith(`${name}@`))) patched[key] = path;
}
for (const name of ADAPTERS) {
  const version = core.dependencies[name];
  if (!version) throw new Error(`apps/core does not depend on ${name}`);
  const path = `patches/${name.replaceAll("/", "%2F")}@${version}.patch`;
  await Bun.write(join(ROOT, path), await adapterPatch(name, version));
  patched[`${name}@${version}`] = path;
  console.log(`${name}@${version}: ${path}`);
}
for (const file of await readdir(join(ROOT, "patches"))) {
  if (
    file.endsWith(".patch") &&
    !Object.values(patched).includes(`patches/${file}`)
  ) {
    await rm(join(ROOT, "patches", file));
  }
}
root.patchedDependencies = patched;
await Bun.write(
  join(ROOT, "package.json"),
  `${JSON.stringify(root, null, 2)}\n`,
);

async function adapterPatch(name: string, version: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "harness-bridge-"));
  try {
    await $`npm pack --silent ${name}@${version} && tar -xzf *.tgz`
      .cwd(dir)
      .quiet();
    const pkg = join(dir, "package");
    await $`git init -q && git add -A && git -c user.name=patch -c user.email=patch@localhost commit -qm pristine`
      .cwd(pkg)
      .quiet();
    const index = join(pkg, "dist/index.js");
    const source = await Bun.file(index).text();
    await Bun.write(
      index,
      name === "@ai-sdk/harness-claude-code"
        ? applyFixes(source, CLAUDE_CODE_OUTPUT_FIX)
        : embedBridgeAssets(
            applyFixes(source, [
              ...LEFT_OVER_BRIDGE_FIX,
              ...TURN_END_FIX,
              ...(CORE_FIXES[name] ?? []),
            ]),
          ),
    );
    const bridgeFixes = BRIDGE_FIXES[name];
    if (bridgeFixes) {
      const bridge = join(pkg, "dist/bridge/index.mjs");
      await Bun.write(
        bridge,
        applyFixes(await Bun.file(bridge).text(), bridgeFixes),
      );
    }
    const diff = await $`git add -A && git diff --cached --full-index`
      .cwd(pkg)
      .quiet();

    return diff.stdout.toString();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function applyFixes(source: string, fixes: [string, string][]): string {
  return fixes.reduce((text, [from, to]): string => {
    const [before, after, ...more] = text.split(from);
    if (after === undefined || more.length > 0) {
      throw new Error(`the adapter changed: ${from}`);
    }

    return before + to + after;
  }, source);
}

// `next` is the function after the launch, which differs per adapter.
function endBridgeFix(next: string): [string, string] {
  const end = "\t\t\t});\n\t\t}\n\t};\n}\n";

  return [
    end + next,
    `\t\t\t});\n\t\t\t} catch (error) {\n\t\t\t\tawait endBridge(proc);\n\t\t\t\tthrow error;\n\t\t\t}\n\t\t}\n\t};\n}\nasync function endBridge(proc) {\n\tlet timer;\n\tawait Promise.race([Promise.resolve(proc?.kill()).then(() => proc?.wait()).catch(() => {}), new Promise((resolve) => {\n\t\ttimer = setTimeout(resolve, 5e3);\n\t})]);\n\tclearTimeout(timer);\n}\n${next}`,
  ];
}

function embedBridgeAssets(source: string): string {
  const imports: string[] = [];
  const rewritten = source.replace(BRIDGE_ASSET, (_match, file: string) => {
    const binding = `bridgeAsset${imports.length}`;
    imports.push(
      `import ${binding} from "./bridge/${file}" with { type: "file" };`,
    );

    return binding;
  });
  if (imports.length === 0) throw new Error("no bridge assets to embed");

  return `${imports.join("\n")}\n${rewritten}`;
}
