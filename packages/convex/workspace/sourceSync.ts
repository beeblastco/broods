"use node";

import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction } from "../_generated/server";
import { withStorageAccess, workspaceDisk } from "../model/workspaceFs";
import { normalizeWorkspaceConfig } from "../model/workspaceRules";
import {
  MAX_SOURCE_BYTES,
  MAX_SOURCE_FILES,
  pullSource,
} from "../model/workspaceSources";
import { ClientError } from "../model/clientError";

/** Pulls one source into its folder, which then mirrors it: files the source dropped go too. */
export const sync = internalAction({
  args: { workspaceId: v.id("workspaceConfigs"), name: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const found = await ctx.runQuery(internal.workspace.sources.target, args);
    if (!found) return null;
    const config =
      found.config === null ? null : normalizeWorkspaceConfig(found.config);
    const source = config?.sources?.find((entry) => entry.name === args.name);
    if (!config || !source) {
      await ctx.runMutation(internal.workspace.sources.drop, args);

      return null;
    }
    try {
      const token = source.token
        ? await ctx.runQuery(internal.workspace.sources.token, {
            workspaceId: args.workspaceId,
            reference: source.token,
          })
        : undefined;
      const pull = await pullSource(source, token, found.state.etag);
      if (pull.unchanged) {
        await ctx.runMutation(internal.workspace.sources.finish, args);

        return null;
      }
      const disk = await workspaceDisk(
        await withStorageAccess(ctx, {
          accountId: found.state.accountId,
          workspaceId: args.workspaceId,
          storage: config.storage,
        }),
      );
      const written = new Set<string>();
      let bytes = 0;
      for await (const file of pull.files) {
        bytes += file.bytes.byteLength;
        if (written.size >= MAX_SOURCE_FILES || bytes > MAX_SOURCE_BYTES)
          throw new ClientError(
            `The source holds more than ${MAX_SOURCE_FILES} files or ${MAX_SOURCE_BYTES} bytes`,
          );
        const path = `${source.folder}/${file.path}`;
        await disk.write(path, file.bytes);
        written.add(path);
      }
      for (const entry of await disk.list(source.folder))
        if (!entry.isFolder && !written.has(entry.path))
          await disk.unlink(entry.path);
      await ctx.runMutation(internal.workspace.sources.finish, {
        ...args,
        files: written.size,
        ...(pull.etag ? { etag: pull.etag } : {}),
      });
    } catch (error) {
      await ctx.runMutation(internal.workspace.sources.finish, {
        ...args,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    return null;
  },
});
