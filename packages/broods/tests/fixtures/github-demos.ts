// Preloaded into a CLI child: answers its GitHub reads from this checkout, so a demo that the
// copy cannot make standalone fails here. BROKEN_FILE names one file GitHub fails to serve.
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "../../../..");
const TREES = "/repos/beeblastco/broods/git/trees/";
const RAW = /^\/beeblastco\/broods\/broods-v[^/]+\//;

globalThis.fetch = (async (input: string): Promise<Response> => {
  const url = new URL(input);
  const path = decodeURIComponent(url.pathname);
  if (url.host === "raw.githubusercontent.com") {
    if (path.endsWith(`/${process.env.BROKEN_FILE}`)) {
      return new Response("busy", { status: 503 });
    }

    return new Response(Bun.file(join(REPO_ROOT, path.replace(RAW, ""))));
  }
  if (!path.startsWith(TREES)) throw new Error(`unexpected request: ${input}`);
  const folder = path.slice(path.indexOf(":") + 1);
  const files = Bun.spawnSync(["git", "ls-files", folder], { cwd: REPO_ROOT })
    .stdout.toString()
    .split("\n")
    .filter(Boolean);
  if (files.length === 0) return new Response("Not Found", { status: 404 });

  return Response.json({
    tree: files.map((file): { path: string; type: string } => ({
      path: file.slice(folder.length + 1),
      type: "blob",
    })),
  });
}) as typeof fetch;
