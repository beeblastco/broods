import { z } from "zod/mini";

/** What `broods deploy` says about itself; its presence is what makes a sync a deploy. */
export const stageDeployInfoSchema = z.object({
  title: z.optional(z.string().check(z.maxLength(200))),
  commitSha: z.optional(z.string().check(z.regex(/^[0-9a-f]{40}$/))),
  branch: z.optional(z.string().check(z.maxLength(200))),
  dirty: z.optional(z.boolean()),
  ci: z.optional(z.boolean()),
});
