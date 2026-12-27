import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROUTERS } from "../src/routes.ts";

const ROOT = join(import.meta.dir, "../../..");
const GUIDE = join(ROOT, "apps/docs/docs/internals/self-hosting.md");

test("the self-hosting guide's command writes a file Traefik can load", async (): Promise<void> => {
  const guide = await Bun.file(GUIDE).text();
  const command = guide.match(/```bash\n([^`]*generate file[^`]*)```/)![1]!;
  const directory = await mkdtemp(join(tmpdir(), "edge-guide-"));
  const written = join(directory, "edge.yaml");
  try {
    await Bun.$`sh -c ${command.replace("> edge.yaml", `> '${written}'`)}`
      .cwd(ROOT)
      .quiet();
    const file = Bun.YAML.parse(await Bun.file(written).text()) as {
      http: { routers: object };
    };

    expect(Object.keys(file.http.routers)).toHaveLength(ROUTERS.length);
  } finally {
    await rm(directory, { recursive: true });
  }
});
