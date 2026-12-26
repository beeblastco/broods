import { expect, test } from "bun:test";
import { join } from "node:path";
import { ROUTERS } from "../src/routes.ts";

const ROOT = join(import.meta.dir, "../../..");
const GUIDE = join(ROOT, "apps/docs/docs/internals/self-hosting.md");

test("the self-hosting guide's command writes a file Traefik can load", async (): Promise<void> => {
  const guide = await Bun.file(GUIDE).text();
  const command = guide.match(/```bash\n([^`]*generate file[^`]*)```/)![1]!;
  const output = await Bun.$`sh -c ${command.replace("> edge.yaml", "")}`
    .cwd(ROOT)
    .quiet()
    .text();
  const file = Bun.YAML.parse(output) as { http: { routers: object } };

  expect(Object.keys(file.http.routers)).toHaveLength(ROUTERS.length);
});
