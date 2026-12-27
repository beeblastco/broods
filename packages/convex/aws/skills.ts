"use node";

// Default-runtime callers reach S3 through these; Node actions use model/skills directly.

import { createHash } from "node:crypto";
import { v, type Infer } from "convex/values";
import { z } from "zod/mini";

import type { Id } from "../_generated/dataModel";
import { internalAction, type ActionCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { parseInput, skillFileDeclarations } from "../model/inputSchema";
import { configObject, parseOr } from "../model/storedJson";
import {
  createJsonSkillFiles,
  createOrReplaceSkill,
  deleteSkill,
  fetchGitHubSkillFiles,
  getSkill,
  getSkillMetadata,
  listAccountSkills,
  skillsBucketName,
  storedSkillHash,
  validateSkillBundle,
  type SkillBundleFile,
  type SkillMetadata,
  type StoredSkill,
} from "../model/skills";
import { ClientError } from "../model/clientError";
import { headS3Object, listS3Prefix } from "../model/s3";
import { SKILL_FILE, validateSkillName } from "../model/skillRules";

const SKILL_INPUT = z.looseObject(
  {
    source: z.optional(z.unknown()),
    files: z.optional(z.unknown()),
    url: z.optional(z.unknown()),
  },
  { error: "Request body must be an object" },
);
const JSON_SKILL = z.looseObject({
  name: z.string(),
  description: z.string(),
  content: z.string(),
});
const SKILL_FILE_INPUT = z.looseObject({
  path: z.string(),
  contentBase64: z.string(),
});
const UPLOADED_SKILL = z.looseObject({ files: skillFileDeclarations });

const skillMetadata = v.object({
  name: v.string(),
  description: v.string(),
  path: v.string(),
});
const storedSkill = v.object({
  name: v.string(),
  description: v.string(),
  path: v.string(),
  files: v.array(v.object({ path: v.string(), size: v.optional(v.number()) })),
});
const declaredFiles = v.array(
  v.object({
    path: v.string(),
    size: v.number(),
    sha256: v.string(),
    contentType: v.optional(v.string()),
  }),
);
const skillNodeFile = v.object({
  path: v.string(),
  storageId: v.id("_storage"),
  mimeType: v.string(),
  sizeBytes: v.number(),
});

// All at once, but the first error is thrown only once no S3 write is still in flight.
export const createSkill = internalAction({
  args: {
    accountId: v.id("accounts"),
    skills: v.array(
      v.object({
        input: v.any(),
        expectedName: v.optional(v.string()),
        filesStorageId: v.optional(v.id("_storage")),
      }),
    ),
  },
  returns: v.array(storedSkill),
  handler: async (ctx, args): Promise<StoredSkill[]> => {
    const settled = await Promise.allSettled(
      args.skills.map(async (skill): Promise<StoredSkill> => {
        const files = await validatedSkillFiles(
          ctx,
          skill.input,
          skill.expectedName,
          skill.filesStorageId,
        );
        // A rewrite takes SKILL.md away for a moment, and a turn starting then fails.
        // An upload is always written: only that stamps the hash the held check reads.
        const stored =
          skill.filesStorageId === undefined
            ? await identicalStoredSkill(args.accountId, files)
            : null;
        if (stored) return stored;

        return await createOrReplaceSkill(
          args.accountId,
          files,
          // Only an upload's hashes were checked against its bytes.
          skill.filesStorageId === undefined
            ? undefined
            : contentHash(parseInput(UPLOADED_SKILL, skill.input, "").files),
        );
      }),
    );
    const failed = settled.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;

    return settled.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
  },
});

// Splits an uploaded skill into one stored blob per file; the sync deletes the upload after.
export const storeUploadedFiles = internalAction({
  args: { files: declaredFiles, filesStorageId: v.id("_storage") },
  returns: v.array(skillNodeFile),
  handler: async (ctx, args): Promise<Array<Infer<typeof skillNodeFile>>> => {
    const files = await uploadedSkillFiles(ctx, args.filesStorageId, {
      files: args.files,
    });
    const stored = [];
    for (const file of files) {
      const mimeType = file.contentType ?? "text/plain";
      stored.push({
        path: file.path,
        storageId: await ctx.storage.store(
          new Blob([file.bytes.slice()], { type: mimeType }),
        ),
        mimeType: mimeType,
        sizeBytes: file.bytes.byteLength,
      });
    }

    return stored;
  },
});

// Skills sent without bytes whose account files or project canvas files are not the declared ones.
// One canvas query per skill keeps each under Convex's per-transaction read limit.
export const unheld = internalAction({
  args: {
    accountId: v.id("accounts"),
    project: v.string(),
    stage: v.string(),
    skills: v.array(v.object({ name: v.string(), files: declaredFiles })),
  },
  returns: v.array(v.string()),
  handler: async (ctx, args): Promise<string[]> => {
    const stale = await Promise.all(
      args.skills.map(async (skill): Promise<boolean> => {
        const [hash, staleNode] = await Promise.all([
          storedSkillHash(args.accountId, skill.name),
          ctx.runQuery(internal.cli.sync.staleSkillNode, {
            accountId: args.accountId,
            project: args.project,
            stage: args.stage,
            name: skill.name,
            files: skill.files.map(({ path, sha256 }) => ({
              path: path,
              sha256: sha256,
            })),
          }),
        ]);

        return hash !== contentHash(skill.files) || staleNode;
      }),
    );

    return args.skills
      .filter((_skill, index) => stale[index])
      .map((skill) => skill.name);
  },
});

export const validateSkills = internalAction({
  args: {
    skills: v.array(
      v.object({
        name: v.string(),
        files: v.any(),
        filesStorageId: v.optional(v.id("_storage")),
      }),
    ),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    for (const skill of args.skills) {
      await validatedSkillFiles(
        ctx,
        { source: "files", files: skill.files },
        skill.name,
        skill.filesStorageId,
      );
    }

    return null;
  },
});

export const list = internalAction({
  args: { accountId: v.id("accounts") },
  returns: v.array(skillMetadata),
  handler: async (_ctx, args): Promise<SkillMetadata[]> => {
    return await listAccountSkills(args.accountId);
  },
});

// Which of these names the account holds a skill under. SKILL.md is written last, so a write that
// failed part way does not count.
export const existing = internalAction({
  args: { accountId: v.id("accounts"), names: v.array(v.string()) },
  returns: v.array(v.string()),
  handler: async (_ctx, args): Promise<string[]> => {
    const held = await Promise.all(
      args.names.map(async (name): Promise<boolean> => {
        validateSkillName(name);

        const head = await headS3Object(
          skillsBucketName(),
          `${args.accountId}/${name}/${SKILL_FILE}`,
        );

        return head !== null;
      }),
    );

    return args.names.filter((_name, index) => held[index]);
  },
});

export const get = internalAction({
  args: { accountId: v.id("accounts"), skillName: v.string() },
  returns: v.union(storedSkill, v.null()),
  handler: async (_ctx, args): Promise<StoredSkill | null> => {
    return await getSkill(args.accountId, args.skillName);
  },
});

// The names with no SKILL.md, in input order; reads only SKILL.md, never lists a skill's files.
export const missing = internalAction({
  args: { accountId: v.id("accounts"), skillNames: v.array(v.string()) },
  returns: v.array(v.string()),
  handler: async (_ctx, args): Promise<string[]> => {
    const found = await Promise.all(
      args.skillNames.map((name) => getSkillMetadata(args.accountId, name)),
    );

    return args.skillNames.filter((_name, index) => !found[index]);
  },
});

export const remove = internalAction({
  args: { accountId: v.id("accounts"), skillName: v.string() },
  returns: v.boolean(),
  handler: async (_ctx, args): Promise<boolean> => {
    return (await deleteSkill(args.accountId, args.skillName)) > 0;
  },
});

// What a sync compares to tell whether the account already holds a skill's files.
function contentHash(
  files: ReadonlyArray<{ path: string; sha256: string }>,
): string {
  return createHash("sha256")
    .update(
      files
        .map((file) => `${file.sha256} ${file.path}`)
        .sort()
        .join("\n"),
    )
    .digest("hex");
}

// The stored skill when S3 holds exactly these files. A plain or SSE-S3 PUT's ETag is the MD5 of
// its bytes; under any other encryption nothing matches and the skill is written again.
async function identicalStoredSkill(
  accountId: string,
  input: SkillBundleFile[],
): Promise<StoredSkill | null> {
  const { metadata, files } = validateSkillBundle(input);
  const path = `${accountId}/${metadata.name}`;
  const objects = await listS3Prefix(skillsBucketName(), `${path}/`);
  const etags = new Map(objects.map((object) => [object.key, object.etag]));
  const identical =
    objects.length === files.length &&
    files.every(
      (file) =>
        etags.get(`${path}/${file.path}`) ===
        createHash("md5").update(file.bytes).digest("hex"),
    );

  return identical
    ? {
        ...metadata,
        path: path,
        files: files.map((file) => ({
          path: file.path,
          size: file.bytes.byteLength,
        })),
      }
    : null;
}

async function resolveSkillBundleFiles(
  input: unknown,
): Promise<SkillBundleFile[]> {
  const record = parseInput(SKILL_INPUT, input, "");
  switch (record.source) {
    case "json": {
      const skill = parseOr(JSON_SKILL, record);
      if (!skill) {
        throw new ClientError(
          "JSON skills require name, description, and content strings",
        );
      }

      return createJsonSkillFiles(skill.name, skill.description, skill.content);
    }
    case "files": {
      if (!Array.isArray(record.files) || record.files.length === 0) {
        throw new ClientError("files must be a non-empty array");
      }

      return record.files.map((item: unknown) => {
        if (!parseOr(configObject, item)) {
          throw new ClientError("Each file must be an object");
        }
        const candidate = parseOr(SKILL_FILE_INPUT, item);
        if (!candidate) {
          throw new ClientError("Each file requires path and contentBase64");
        }

        return {
          path: candidate.path,
          bytes: new Uint8Array(Buffer.from(candidate.contentBase64, "base64")),
          ...(typeof candidate.contentType === "string"
            ? { contentType: candidate.contentType }
            : {}),
        };
      });
    }
    case "github":
      return fetchGitHubSkillFiles(record.url);
    default:
      throw new ClientError("source must be one of: json, files, github");
  }
}

async function uploadedSkillFiles(
  ctx: ActionCtx,
  storageId: Id<"_storage">,
  input: unknown,
): Promise<SkillBundleFile[]> {
  const declared = parseInput(UPLOADED_SKILL, input, "").files;
  const blob = await ctx.storage.get(storageId);
  if (!blob) throw new ClientError("Uploaded skill files were not found");
  if (declared.reduce((sum, file) => sum + file.size, 0) !== blob.size) {
    throw new ClientError("Uploaded skill files do not match their sizes");
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let offset = 0;
  const files = declared.map((file): SkillBundleFile => {
    const content = bytes.subarray(offset, offset + file.size);
    offset += file.size;
    if (createHash("sha256").update(content).digest("hex") !== file.sha256) {
      throw new ClientError(
        `Uploaded skill file ${file.path} does not match its sha256`,
      );
    }

    return {
      path: file.path,
      bytes: content,
      ...(file.contentType !== undefined
        ? { contentType: file.contentType }
        : {}),
    };
  });

  return files;
}

async function validatedSkillFiles(
  ctx: ActionCtx,
  input: unknown,
  expectedName: string | undefined,
  filesStorageId?: Id<"_storage">,
): Promise<SkillBundleFile[]> {
  const files =
    filesStorageId === undefined
      ? await resolveSkillBundleFiles(input)
      : await uploadedSkillFiles(ctx, filesStorageId, input);
  const { metadata } = validateSkillBundle(files);
  if (expectedName !== undefined && metadata.name !== expectedName) {
    throw new ClientError(
      "Skill name in SKILL.md must match the requested skill name",
    );
  }

  return files;
}
