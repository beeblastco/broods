import { createHash } from "node:crypto";
import type { CliManifest } from "../../../packages/broods/src/contracts.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import { MAX_SKILL_BUNDLE_BYTES } from "../../../packages/convex/model/skillLimits.ts";
import { assertStep, type VerifyContext } from "../harness.ts";

const MIB = 1024 * 1024;

export async function largeSkillSync(context: VerifyContext): Promise<void> {
  await skillLifecycle(context);
  let uploads = 0;
  let tamper = false;
  const client = new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: context.accountSecret,
    fetch: Object.assign(
      async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ): Promise<Response> => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url.endsWith("/skill-uploads")) uploads += 1;
        const upload = !url.startsWith(context.edgeUrl);

        return await fetch(
          input,
          tamper && upload ? { ...init, body: Buffer.alloc(6 * MIB) } : init,
        );
      },
      { preconnect: fetch.preconnect },
    ),
  });
  const sync = async (bytes: number): Promise<string> => {
    const manifest: CliManifest = {
      version: 1,
      project: `skills-${context.runId}`,
      stage: "development",
      resources: [skillResource("large-skill", bytes)],
    };
    try {
      await client.putManifest(manifest, false);

      return "synced";
    } catch (error) {
      return String(error);
    }
  };
  const six = await context.measure("sync a 6 MiB skill", () => sync(6 * MIB));
  assertStep(
    "a 6 MiB skill syncs through one upload",
    six === "synced" && uploads === 1,
    `${six}; uploads ${uploads}`,
  );
  const ceiling = await sync(MAX_SKILL_BUNDLE_BYTES);
  assertStep(
    "a 30 MiB skill, the server's limit, syncs",
    ceiling === "synced",
    ceiling,
  );
  const over = await sync(MAX_SKILL_BUNDLE_BYTES + 1);
  assertStep(
    "a skill past 30 MiB is refused at the claim, before any read",
    over.includes("Uploaded file exceeds"),
    over,
  );
  tamper = true;
  const tampered = await sync(6 * MIB);
  assertStep(
    "uploaded bytes that do not match the manifest are refused",
    tampered.includes("does not match its sha256"),
    tampered,
  );
}

// The skill routes a plain HTTP client and the SDK call, on the stack's own skills bucket.
async function skillLifecycle(context: VerifyContext): Promise<void> {
  const name = `hello-${context.runId}`;
  const created = await fetch(`${context.edgeUrl}/v1/skills`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${context.accountSecret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      source: "json",
      name: name,
      description: "Says hello.",
      content: "Say hello.",
    }),
  });
  const body = await created.text();
  assertStep(
    "POST /v1/skills creates a skill",
    created.status === 201 && body.includes(`"name":"${name}"`),
    `${created.status} ${body}`,
  );
  const listed = await context.account.listSkills();
  const fetched = await context.account.getSkill(name);
  assertStep(
    "the SDK lists and reads the new skill with its SKILL.md",
    listed.some((skill) => skill.name === name) &&
      fetched?.files?.some((file) => file.path === "SKILL.md") === true,
    JSON.stringify({ listed: listed, fetched: fetched }),
  );
  const markdown = `---\nname: ${name}\ndescription: Says hello twice.\n---\nSay hello twice.\n`;
  const updated = await context.account.uploadSkill(name, {
    source: "files",
    files: [
      {
        path: "SKILL.md",
        contentBase64: Buffer.from(markdown).toString("base64"),
      },
    ],
  });
  assertStep(
    "PUT replaces the skill",
    updated.description === "Says hello twice.",
    JSON.stringify(updated),
  );
  const deleted = await context.account.deleteSkill(name);
  assertStep(
    "DELETE removes the skill",
    deleted && (await context.account.getSkill(name)) === null,
    String(deleted),
  );
}

/** A skill of `totalBytes` as the CLI declares it, with each file's size and hash. */
export function skillResource(
  name: string,
  totalBytes: number,
): CliManifest["resources"][number] {
  const contents = [
    Buffer.from(`---\nname: ${name}\ndescription: Large skill.\n---\n`),
  ];
  let left = totalBytes - contents[0]!.byteLength;
  while (left > 0) {
    const size = Math.min(left, 5 * MIB);
    contents.push(Buffer.alloc(size, "x"));
    left -= size;
  }

  return {
    kind: "skill",
    name: name,
    config: {
      source: "files",
      path: `skills/${name}`,
      files: contents.map((bytes, index): Record<string, unknown> => ({
        path: index === 0 ? "SKILL.md" : `part-${index}.txt`,
        size: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        contentBase64: bytes.toString("base64"),
        contentType: "text/plain",
      })),
    },
  };
}
