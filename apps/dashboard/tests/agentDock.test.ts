import { describe, expect, spyOn, test } from "bun:test";
import {
  dockPrompt,
  proposalPlan,
  sourcePlan,
  stageProgress,
  streamDockAnswer,
} from "../app/lib/agentDock";
import {
  actionTier,
  applyStatus,
  changeKey,
  dockProposals,
  openProposal,
  proposedNodes,
  settleApplies,
  settleVerified,
  trackDeploy,
} from "../app/lib/copilotActions";
import { withProposal } from "../app/lib/proposedNodes";
import { planFromQuery } from "../app/lib/copilotIntent";
import type { CopilotContext } from "../app/lib/copilotIntent";

const REPO = {
  baseSha: "abc",
  branch: "dev",
  files: [{ content: "a", path: "broods/index.ts" }],
  fullName: "acme/agents",
  omitted: 0,
};

const CONTEXT: CopilotContext = {
  crons: [{ id: "c1", name: "nightly-digest", status: "active" }],
  envNames: ["MAX_RETRIES"],
  items: [
    {
      group: "Go to",
      id: "page:/scheduler",
      target: { href: "/p/scheduler", type: "navigate" },
      title: "Scheduler",
    },
  ],
  liveCommands: new Set(),
};

describe("agent dock", () => {
  test("the monthly limit reads as core says it, plus what Pro changes; another error stays as it is", async (): Promise<void> => {
    const refusal = async (code: string): Promise<unknown> => {
      const fetched = spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json(
          { error: { code: code, message: "You have reached your limit." } },
          { status: 429 },
        ),
      );
      try {
        return await streamDockAnswer(
          {
            agentId: "agent_1",
            expiresAt: 0,
            runtimeKey: "bsk_key",
            url: "https://core.test",
            userToken: "buat_token",
          },
          "chat",
          new AbortController().signal,
          "hi",
        )
          .next()
          .catch((error: unknown) => String(error));
      } finally {
        fetched.mockRestore();
      }
    };

    expect(await refusal("user_run_limit")).toBe(
      "Error: You have reached your limit. Pro has no limit.",
    );
    expect(await refusal("plan_limit_exceeded")).toBe(
      "Error: You have reached your limit.",
    );
  });

  test("the prompt names what is on screen, how it connects and where it deploys from", () => {
    const prompt = dockPrompt("what runs at night?", CONTEXT, {
      codeNodes: ["broods"],
      connections: ["broods → dock"],
      project: "broods",
      repo: "acme/agents (Production from main)",
      stage: "Development",
    });

    expect(prompt).toStartWith("what runs at night?");
    expect(prompt).toContain("Project: broods, stage: Development");
    expect(prompt).toContain("Deploys from GitHub acme/agents");
    expect(prompt).toContain("- Go to: Scheduler");
    expect(prompt).toContain("- Connected: broods → dock");
    expect(prompt).toContain("Env var on this stage: MAX_RETRIES");
    expect(prompt).not.toContain("c1");
  });

  test("proposed steps resolve through the planner, with its before and after", () => {
    const plan = proposalPlan(
      { steps: ["pause nightly-digest"], summary: "Pause the digest." },
      CONTEXT,
    );

    expect(plan?.summary).toBe("Pause the digest.");
    expect(plan?.actions).toMatchObject([
      {
        change: { after: "paused", before: "active" },
        cronId: "c1",
        type: "setCronStatus",
      },
    ]);
  });

  test("a step the planner refuses or cannot find stays visible as blocked", () => {
    const plan = proposalPlan(
      { steps: ["delete nightly-digest", "pause weekly-report"], summary: "" },
      CONTEXT,
    );

    expect(plan?.actions.map((action) => action.type)).toEqual([
      "blocked",
      "blocked",
    ]);
  });

  test("a proposed new node waits for its press instead of landing on the canvas", () => {
    const plan = proposalPlan(
      { steps: ["add an mcp"], summary: "" },
      { ...CONTEXT, liveCommands: new Set(["canvas.addMcp"]) },
    );

    expect(plan?.actions.map(actionTier)).toEqual(["approval"]);
  });

  test("input the tool schema does not allow proposes nothing", () => {
    expect(proposalPlan({ steps: "pause it" }, CONTEXT)).toBeNull();
  });

  const WIRED: CopilotContext = {
    ...CONTEXT,
    items: [
      ...CONTEXT.items,
      {
        detail: "agent",
        group: "Nodes",
        id: "node:1",
        target: { nodeId: "1", type: "openNode" },
        title: "broods",
      },
      {
        detail: "mcp",
        group: "Nodes",
        id: "node:2",
        target: { nodeId: "2", type: "openNode" },
        title: "search",
      },
    ],
  };

  test("connect puts the agent at the source end, whichever way it is asked", () => {
    expect(
      planFromQuery("connect search to broods", WIRED)?.actions,
    ).toMatchObject([
      { source: "broods", target: "search", type: "connectNodes" },
    ]);
  });

  test("an MCP added with its URL is wired to the named agent and waits for Apply", () => {
    const plan = planFromQuery(
      "add mcp firecrawl at https://mcp.firecrawl.dev/mcp to broods",
      WIRED,
    );

    expect(plan?.actions).toMatchObject([
      {
        agent: "broods",
        name: "firecrawl",
        type: "addMcp",
        url: "https://mcp.firecrawl.dev/mcp",
      },
    ]);
    expect(plan?.actions.map(actionTier)).toEqual(["approval"]);
  });

  test("a resource added to an agent lands wired to it, and a code-defined one is refused", () => {
    expect(
      planFromQuery("add a workspace to broods", WIRED)?.actions,
    ).toMatchObject([
      { agent: "broods", nodeType: "workspace", type: "addNode" },
    ]);
    expect(
      planFromQuery("add sandbox to broods", {
        ...WIRED,
        lockedNodes: new Set(["broods"]),
      })?.actions.map((action) => action.type),
    ).toEqual(["blocked"]);
  });

  test("proposed file edits become one commit to the stage's branch", () => {
    const plan = proposalPlan(
      {
        files: [{ content: "a\nb\nc", path: "broods/index.ts" }],
        message: "Add firecrawl",
        summary: "",
      },
      CONTEXT,
      {
        baseSha: "abc",
        branch: "dev",
        files: [{ content: "a", path: "broods/index.ts" }],
        fullName: "acme/agents",
        omitted: 0,
      },
    );

    expect(plan?.actions).toMatchObject([
      {
        label: "Commit to dev: Add firecrawl",
        type: "commitFiles",
        via: { baseSha: "abc", branch: "dev", kind: "github" },
      },
    ]);
    const [action] = plan?.actions ?? [];
    expect(action?.type === "commitFiles" ? action.files[0].patch : []).toEqual(
      ["@@ 1,1 → 1,3", " a", "+b", "+c"],
    );
  });

  test("an edit to a file the agent was not shown is blocked when the read was partial", () => {
    const plan = proposalPlan(
      {
        files: [{ content: "x", path: "broods/other.ts" }],
        message: "",
        summary: "",
      },
      CONTEXT,
      {
        baseSha: "abc",
        branch: "dev",
        files: [{ content: "a", path: "broods/index.ts" }],
        fullName: "acme/agents",
        omitted: 3,
      },
    );

    expect(plan?.actions.map((action) => action.type)).toEqual(["blocked"]);
  });

  test("the agent reads the stage's source, deploy result and drift", () => {
    expect(
      stageProgress(
        {
          commitSha: "abcdef1234",
          origin: "apply",
          revision: 5,
          verification: { error: "CI failure.", phase: "failed" },
        },
        "dev has commits the stored source does not.",
      ),
    ).toBe(
      "Stored source: revision 5, from apply, commit abcdef1, deploy failed: CI failure., out of sync: dev has commits the stored source does not.",
    );
    expect(stageProgress(null, undefined)).toBeUndefined();
  });

  test("a code-defined node says so on its own line of the prompt", () => {
    const prompt = dockPrompt("hi", WIRED, {
      codeNodes: ["broods"],
      connections: [],
    });

    expect(prompt).toContain(
      "- Nodes: broods (agent; defined in code, the canvas cannot change it)",
    );
    expect(prompt).toContain("- Nodes: search (mcp)");
  });

  test("the prompt names the project slug the account tools take, apart from its display name", () => {
    const prompt = dockPrompt("hi", WIRED, {
      codeNodes: [],
      connections: [],
      project: "Tracy",
      projectSlug: "tracy",
      stage: "Development",
    });

    expect(prompt).toContain(
      'For account tools: project "tracy", stage "development"',
    );
  });

  test("a canvas step that touches a code-defined node is refused with the way to do it", () => {
    const plan = planFromQuery("connect search to broods", {
      ...WIRED,
      lockedNodes: new Set(["broods"]),
    });

    expect(plan?.actions).toMatchObject([
      { reason: expect.stringContaining("broods/ files"), type: "blocked" },
    ]);
  });

  test("an MCP aimed at a node that is not an agent is refused, never added blank", () => {
    const plan = planFromQuery(
      "add mcp docs at https://mcp.example.com/mcp to search",
      WIRED,
    );

    expect(plan?.actions).toMatchObject([
      { reason: "search is not an agent on this canvas.", type: "blocked" },
    ]);
  });

  test("each answer with a write is one proposal; dropped files leave its commit", () => {
    const pause = planFromQuery("pause nightly-digest", CONTEXT) ?? undefined;
    const navigate = planFromQuery("go to scheduler", CONTEXT) ?? undefined;
    const commit = proposalPlan(
      {
        files: [
          { content: "a", path: "broods/a.ts" },
          { content: "b", path: "broods/b.ts" },
        ],
        message: "Add a and b",
        summary: "",
      },
      CONTEXT,
      REPO,
    );
    const messages = [
      { id: "a", plan: pause },
      { id: "b", plan: navigate },
      { id: "c", plan: commit ?? undefined },
    ];

    const proposals = dockProposals(
      messages,
      new Set([changeKey("c", 0, "broods/a.ts")]),
      new Set(),
      { a: { phase: "discarded" } },
      [],
    );

    expect([...proposals.keys()]).toEqual(["a", "c"]);
    const open = openProposal(messages, proposals);
    expect(open?.title).toBe("Add a and b");
    expect(
      open?.changes.flatMap(({ action }) =>
        action.type === "commitFiles"
          ? action.files.map((file) => file.path)
          : [],
      ),
    ).toEqual(["broods/b.ts"]);
  });

  test("a proposal's title and branch come from the steps the user kept", () => {
    const commit = proposalPlan(
      {
        files: [{ content: "a", path: "broods/a.ts" }],
        message: "Add retry cron",
        summary: "",
      },
      CONTEXT,
      REPO,
    );
    const plan = {
      actions: [
        {
          change: { after: "1", before: "", field: "RETRIES" },
          label: "Set RETRIES",
          name: "RETRIES",
          type: "setEnvVar" as const,
          value: "1",
        },
        ...(commit?.actions ?? []),
      ],
      summary: "Retry failed runs",
    };

    const proposal = dockProposals(
      [{ id: "m", plan: plan }],
      new Set([changeKey("m", 1, "broods/a.ts")]),
      new Set(),
      {},
      [],
    ).get("m");

    expect(proposal?.title).toBe("Set RETRIES");
    expect(proposal?.branch).toBeUndefined();
  });

  test("a commit follows its GitHub run to deployed or failed, in the chat's words", () => {
    const commit = proposalPlan(
      { files: [{ content: "a", path: "broods/a.ts" }], summary: "" },
      CONTEXT,
      REPO,
    );
    const messages = [{ id: "m", plan: commit ?? undefined }];
    const deploy = {
      branch: "dev",
      priorRunId: 0,
      messageId: "m",
      runUrl: "https://github.test/run/1",
      sha: "8d7ea8b41c",
    };
    const status = (state: "deployed" | "deploying" | "failed"): string => {
      const proposal = dockProposals(
        messages,
        new Set(),
        new Set(),
        { m: { phase: "applying", sha: "8d7ea8b41c", startedAt: 1_000 } },
        [
          {
            ...deploy,
            conclusion: "timed_out",
            finishedAt: 43_000,
            state: state,
          },
        ],
      ).get("m");

      return proposal ? applyStatus(proposal) : "";
    };

    expect(status("deploying")).toBe("Committed 8d7ea8b to dev. Deploying.");
    expect(status("deployed")).toBe("Deployed in 42 s.");
    expect(status("failed")).toBe("Deploy failed: the run timed out.");
    const logged = dockProposals(
      messages,
      new Set(),
      new Set(),
      { m: { phase: "applying", sha: "8d7ea8b41c", startedAt: 1_000 } },
      [{ ...deploy, error: "Error: defineMcp needs a url", state: "failed" }],
    ).get("m");
    expect(logged ? applyStatus(logged) : "").toBe(
      "Deploy failed: Error: defineMcp needs a url",
    );
  });

  test("a commit's deploy is its own run or a later one, never the run before it", () => {
    const commit = {
      branch: "dev",
      messageId: "m",
      priorRunId: 7,
      sha: "new",
    };
    const run = {
      branch: "dev",
      conclusion: "success",
      runId: 7,
      sha: "old",
      status: "completed",
      updatedAt: Date.now() + 60_000,
      url: "https://github.test/run/7",
    };

    expect(trackDeploy(commit, [run]).state).toBe("waiting");
    expect(trackDeploy(commit, [{ ...run, runId: 8 }]).state).toBe("deployed");
    expect(trackDeploy(commit, [{ ...run, sha: "new" }]).state).toBe(
      "deployed",
    );
  });

  test("a finished deploy stays finished when a later push runs on the branch", () => {
    const commit = proposalPlan(
      { files: [{ content: "a", path: "broods/a.ts" }], summary: "" },
      CONTEXT,
      REPO,
    );
    const messages = [{ id: "m", plan: commit ?? undefined }];
    const run = {
      branch: "dev",
      priorRunId: 0,
      messageId: "m",
      runUrl: "https://github.test/run/1",
      sha: "8d7ea8b41c",
    };
    const applying = {
      m: { phase: "applying", sha: "8d7ea8b41c", startedAt: 1_000 } as const,
    };

    const settled =
      settleApplies(applying, [
        { ...run, finishedAt: 43_000, state: "deployed" },
      ]) ?? applying;
    const later = dockProposals(messages, new Set(), new Set(), settled, [
      { ...run, runUrl: "https://github.test/run/2", state: "deploying" },
    ]).get("m");

    expect(later?.apply).toMatchObject({
      finishedAt: 43_000,
      phase: "deployed",
    });
    expect(openProposal(messages, new Map(later ? [["m", later]] : []))).toBe(
      null,
    );
  });

  test("a discard after some steps ran says they stay, and edits clear the drawn nodes", () => {
    const plan = proposalPlan(
      {
        files: [
          { content: "a", path: "broods/a.ts" },
          { content: "b", path: "broods/b.ts" },
        ],
        nodes: [{ change: "add", kind: "mcp", name: "a" }],
        steps: ["pause nightly-digest"],
        summary: "",
      },
      CONTEXT,
      REPO,
    );
    const messages = [{ id: "m", plan: plan ?? undefined }];

    const discarded = dockProposals(
      messages,
      new Set(),
      new Set([changeKey("m", 0)]),
      { m: { phase: "discarded" } },
      [],
    ).get("m");
    const edited = dockProposals(
      messages,
      new Set([changeKey("m", 1, "broods/a.ts")]),
      new Set(),
      {},
      [],
    ).get("m");

    expect(discarded ? applyStatus(discarded) : "").toBe(
      "Discarded. Steps already applied stay.",
    );
    expect(proposedNodes(edited ?? null)).toEqual([]);
  });

  test("a file with null content is deleted, its whole content shown removed", () => {
    const plan = proposalPlan(
      {
        files: [{ content: null, path: "broods/index.ts" }],
        message: "Remove it",
        summary: "",
      },
      CONTEXT,
      REPO,
    );

    const [action] = plan?.actions ?? [];
    expect(action?.type === "commitFiles" ? action.files[0] : null).toEqual({
      content: null,
      patch: ["@@ 1,1 → 1,0", "-a"],
      path: "broods/index.ts",
    });
    expect(
      proposalPlan(
        { files: [{ content: null, path: "broods/gone.ts" }], summary: "" },
        CONTEXT,
        REPO,
      )?.actions.map((step) => step.type),
    ).toEqual(["blocked"]);
  });

  test("proposed nodes draw dashed beside what they connect to, and leave once deployed", () => {
    const plan = proposalPlan(
      {
        files: [{ content: "a", path: "broods/a.ts" }],
        nodes: [
          { change: "add", connectTo: "broods", kind: "mcp", name: "deepwiki" },
          { change: "remove", kind: "workspace", name: "notes" },
        ],
        summary: "",
      },
      CONTEXT,
      REPO,
    );
    const messages = [{ id: "m", plan: plan ?? undefined }];
    const canvas = [
      {
        data: { label: "broods" },
        id: "1",
        position: { x: 0, y: 0 },
        type: "agent",
      },
      {
        data: { label: "notes" },
        id: "2",
        position: { x: 0, y: 200 },
        type: "workspace",
      },
    ];
    const nodesFor = (
      phase: "deployed" | "proposed",
    ): ReturnType<typeof proposedNodes> =>
      proposedNodes(
        dockProposals(
          messages,
          new Set(),
          new Set(),
          phase === "proposed" ? {} : { m: { phase: phase } },
          [],
        ).get("m") ?? null,
      );

    const drawn = withProposal(canvas, [], nodesFor("proposed"), false);
    expect(drawn.nodes.map((node) => [node.id, node.data.proposal])).toEqual([
      ["1", undefined],
      ["2", "remove"],
      ["proposed:deepwiki", undefined],
    ]);
    expect(drawn.edges).toMatchObject([
      { source: "1", target: "proposed:deepwiki" },
    ]);
    expect(nodesFor("deployed")).toEqual([]);
  });

  test("a proposed node can connect to a proposed agent listed after it", () => {
    const drawn = withProposal(
      [],
      [],
      [
        { change: "add", connectTo: "helper", kind: "mcp", name: "search" },
        { change: "add", kind: "agent", name: "helper" },
      ],
      false,
    );

    expect(drawn.edges).toMatchObject([
      { source: "proposed:helper", target: "proposed:search" },
    ]);
  });

  test("an answer still streaming has no proposal to apply", () => {
    const plan = planFromQuery("pause nightly-digest", CONTEXT) ?? undefined;

    expect(
      dockProposals(
        [{ id: "m", pending: true, plan: plan }],
        new Set(),
        new Set(),
        {},
        [],
      ).size,
    ).toBe(0);
  });

  test("a proposal listing one path twice is blocked, never committed", () => {
    const plan = proposalPlan(
      {
        files: [
          { content: null, path: "broods/index.ts" },
          { content: "b", path: "broods/index.ts" },
        ],
        summary: "",
      },
      CONTEXT,
      REPO,
    );

    expect(plan?.actions).toMatchObject([
      { reason: expect.stringContaining("twice"), type: "blocked" },
    ]);
  });

  test("proposed nodes match the canvas by kind and name, in any case", () => {
    const canvas = [
      {
        data: { label: "search" },
        id: "1",
        position: { x: 0, y: 0 },
        type: "workspace",
      },
      {
        data: { label: "notes" },
        id: "2",
        position: { x: 0, y: 200 },
        type: "workspace",
      },
    ];

    const drawn = withProposal(
      canvas,
      [],
      [
        { change: "add", kind: "mcp", name: "search" },
        { change: "remove", kind: "workspace", name: "Notes" },
      ],
      false,
    );

    expect(drawn.nodes.map((node) => [node.id, node.data.proposal])).toEqual([
      ["1", undefined],
      ["2", "remove"],
      ["proposed:search", undefined],
    ]);
  });

  test("a malformed node list drops the nodes, not the proposal", () => {
    const plan = proposalPlan(
      { nodes: [{ kind: "cron", name: "x" }], summary: "Hi." },
      CONTEXT,
    );

    expect(plan).toMatchObject({ actions: [], nodes: [], summary: "Hi." });
  });

  test("proposed files with no readable repo stay visible as blocked", () => {
    const plan = proposalPlan(
      { files: [{ content: "x", path: "broods/index.ts" }], summary: "" },
      CONTEXT,
    );

    expect(plan?.actions).toMatchObject([
      { reason: expect.stringContaining("could not be read"), type: "blocked" },
    ]);
  });
});

describe("dock source proposals", () => {
  test("a workspace proposal diffs the draft against its seed, deletes included", () => {
    const plan = sourcePlan(
      { summary: "Drop notes", message: "Drop notes" },
      CONTEXT,
      {
        files: [
          { content: "a", path: "broods/index.ts" },
          { content: "n", path: "broods/notes.ts" },
        ],
        revision: 4,
      },
      [{ content: "b", path: "broods/index.ts" }],
    );

    expect(plan?.actions).toMatchObject([
      {
        files: [
          { content: "b", path: "broods/index.ts" },
          { content: null, path: "broods/notes.ts" },
        ],
        type: "commitFiles",
        via: { baseRevision: 4, kind: "source" },
      },
    ]);
  });

  test("a verifying apply settles from the stage source CI ran, matched by sha", () => {
    const applies = {
      m1: { phase: "verifying" as const, sha: "s1", startedAt: 1 },
      m2: { phase: "verifying" as const, sha: "s2", startedAt: 1 },
    };

    expect(
      settleVerified(
        applies,
        {
          commitSha: "s1",
          verification: { error: "CI failure.", phase: "failed" },
        },
        9,
      ),
    ).toEqual({
      m1: {
        error: "CI failure.",
        finishedAt: 9,
        phase: "failed",
        sha: "s1",
        startedAt: 1,
      },
      m2: applies.m2,
    });
    expect(
      settleVerified(
        applies,
        { commitSha: "s1", verification: { phase: "verifying" } },
        9,
      ),
    ).toBeNull();
  });
});
