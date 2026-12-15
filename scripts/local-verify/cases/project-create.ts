import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import {
  adminRun,
  assertStep,
  cliLogin,
  convexResult,
  SELF_HOST_IDENTITY,
  type VerifyContext,
} from "../harness.ts";

/** `broods mcp` create-project's call through the edge: a new project, then the same name again. */
export async function projectCreate(context: VerifyContext): Promise<void> {
  const asAdmin = (fn: string, args: Record<string, unknown>): unknown =>
    convexResult(
      context,
      fn,
      args,
      `${fn} answers the admin`,
      SELF_HOST_IDENTITY,
    );
  asAdmin("user:ensureSynced", {});
  const previous = asAdmin("dashboardReads:activeOrg", {}) as {
    _id: string;
  } | null;
  const orgId = String(
    asAdmin("org/orgs:create", { name: `project-create-${context.runId}` }),
  );
  try {
    asAdmin("org/orgs:setActive", { orgId: orgId });
    context.convex(adminRun("org/lifecycle:provision", { orgId: orgId }));
    const cli = new BroodsSyncClient({
      baseUrl: context.edgeUrl,
      token: await cliLogin(context),
    });
    const name = `sandbox-test-${context.runId}`;
    const created = await context.measure(
      "create a project with a broods login",
      (): ReturnType<typeof cli.createProject> => cli.createProject(name),
    );
    assertStep(
      "create-project makes the project with its Development stage",
      created.created &&
        created.project.name === name &&
        created.project.stageCount === 1 &&
        created.stageId !== null,
      JSON.stringify(created),
    );
    const scope = { projectId: created.project.id, stageId: created.stageId };
    const refused = await context.convexAsync(
      adminRun("mcp:saveForNode", {
        ...scope,
        nodeId: "1",
        nodeLabel: "offline",
        url: "https://offline.invalid/mcp",
        token: "fixture-token",
      }),
    );
    assertStep(
      "a failed dashboard MCP probe leaves the new stage empty",
      !refused.ok &&
        refused.output.includes("Could not verify the server") &&
        JSON.stringify(asAdmin("environmentVariables:list", scope)) === "[]" &&
        asAdmin("mcp:getByNode", { ...scope, nodeId: "1" }) == null,
      "Expected a rejected probe with no variable or MCP server.",
    );
    asAdmin("environmentVariables:set", {
      ...scope,
      name: "UNLINKED_TOKEN",
      value: "fixture-token",
    });
    const unlinked = { ...scope, nodeId: "2" };
    asAdmin("mcp:saveForNode", {
      ...unlinked,
      nodeLabel: "unlinked",
      url: "https://offline.invalid/mcp",
      headers: { Authorization: "Bearer ${UNLINKED_TOKEN}" },
    });
    const listing = await context.convexAsync(
      adminRun("mcp:listTools", unlinked),
    );
    assertStep(
      "a header reference alone cannot grant an unlinked server a stage token",
      !listing.ok &&
        listing.output.includes("Check the server URL and stage token"),
      "Expected an unbound token refusal.",
    );
    const listed = await cli.listProjects();
    assertStep(
      "list-projects shows it",
      listed.some(({ id }) => id === created.project.id),
      JSON.stringify(listed),
    );
    const again = await cli.createProject(name);
    assertStep(
      "the same name again returns that project",
      !again.created && again.project.id === created.project.id,
      JSON.stringify(again),
    );
    const stage = await cli.createStage(name, "qa");
    assertStep(
      "create-stage works on the new project",
      stage.stage.name === "qa",
      JSON.stringify(stage),
    );
  } finally {
    if (previous) asAdmin("org/orgs:setActive", { orgId: previous._id });
    asAdmin("org/orgs:remove", { orgId: orgId });
  }
}
