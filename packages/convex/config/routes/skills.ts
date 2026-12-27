import { type ActionCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import { type AuditActor } from "../../model/auditEvents";
import {
  json,
  jsonError,
  methodNotAllowed,
  paginated,
  writeAudit,
} from "./shared";

export async function handleSkillRoute(
  ctx: ActionCtx,
  req: Request,
  accountId: Id<"accounts">,
  actor: AuditActor,
  name?: string,
): Promise<Response> {
  if (!name) {
    if (req.method === "GET") {
      const skills = await ctx.runAction(internal.aws.skills.list, {
        accountId: accountId,
      });

      return paginated("skills", skills, req);
    }
    if (req.method === "POST") {
      const skill = (
        await ctx.runAction(internal.aws.skills.createSkill, {
          accountId: accountId,
          skills: [{ input: await req.json() }],
        })
      )[0]!;
      await writeAudit(ctx, {
        accountId: accountId,
        actor: actor,
        action: "created",
        resource: { kind: "skill", id: skill.path, name: skill.name },
        summary: "Skill created",
      });

      return json(skill, 201);
    }

    return methodNotAllowed(["GET", "POST"]);
  }

  if (req.method === "GET") {
    const skill = await ctx.runAction(internal.aws.skills.get, {
      accountId: accountId,
      skillName: name,
    });

    return skill ? json(skill) : jsonError(404, "Skill not found");
  }
  if (req.method === "PUT") {
    const skill = (
      await ctx.runAction(internal.aws.skills.createSkill, {
        accountId: accountId,
        skills: [{ input: await req.json(), expectedName: name }],
      })
    )[0]!;
    await writeAudit(ctx, {
      accountId: accountId,
      actor: actor,
      action: "updated",
      resource: { kind: "skill", id: name, name: name },
      summary: "Skill updated",
    });

    return json(skill);
  }
  if (req.method === "DELETE") {
    await ctx.runMutation(internal.cli.sync.forgetSkill, {
      accountId: accountId,
      name: name,
    });
    const deleted = await ctx.runAction(internal.aws.skills.remove, {
      accountId: accountId,
      skillName: name,
    });
    if (deleted) {
      await writeAudit(ctx, {
        accountId: accountId,
        actor: actor,
        action: "deleted",
        resource: { kind: "skill", id: name, name: name },
        summary: "Skill deleted",
      });
    }

    return deleted
      ? json({ deleted: true })
      : jsonError(404, "Skill not found");
  }

  return methodNotAllowed(["GET", "PUT", "DELETE"]);
}
