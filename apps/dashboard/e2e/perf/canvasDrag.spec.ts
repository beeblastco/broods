import { test } from "@playwright/test";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import type { api } from "../../../../packages/convex/_generated/api";
import type { Id } from "../../../../packages/convex/_generated/dataModel";
import { idOf, run, STACK_ADMIN } from "../lib/localStack";
import { checkPerfBaseline } from "../lib/perfBaseline";
import { probeAccount, SIGNED_IN_CONTEXT } from "../lib/session";
import { waitForReady } from "../lib/timing";

const AGENTS = 6;
const COLUMN_PX = 260;
const DRAG_FRAMES = 20;
const RENDER_MARK = "e2e-node-render";
const SETTLE_MS = 1_000;

test.skip(
  !probeAccount.adminKey,
  "Seeds its own canvas, so it needs a self-hosted stack's E2E_ADMIN_KEY",
);

test("dragging one canvas card leaves the other cards alone", async ({
  browser,
}) => {
  const projectId = idOf(
    run(STACK_ADMIN, "project:create", { name: "canvas-drag-probe" }),
  );
  const context = await browser.newContext(SIGNED_IN_CONTEXT);
  try {
    const scope: FunctionArgs<typeof api.agent.deployments.ensureForStage> = {
      projectId: projectId as Id<"projects">,
      stageId: stageOf(projectId),
    };
    for (let index = 0; index < AGENTS; index++) {
      const agent: FunctionArgs<typeof api.agent.config.create> = {
        ...scope,
        name: `drag-probe-${index}`,
        position: { x: index * COLUMN_PX, y: 0 },
      };
      run(STACK_ADMIN, "agent/config:create", agent);
    }

    const page = await context.newPage();
    // The DevTools hook sees each commit's fibers; a node body that ran has a new alternate.
    await page.addInitScript((mark) => {
      interface Fiber {
        alternate: Fiber | null;
        child: Fiber | null;
        flags: number;
        sibling: Fiber | null;
        tag: number;
      }
      const PERFORMED_WORK = 1;
      const COMPONENT_TAGS = new Set([0, 11, 15]);
      const count = (first: Fiber | null): number => {
        let total = 0;
        for (let fiber = first; fiber; fiber = fiber.sibling) {
          const previous = fiber.alternate;
          if (COMPONENT_TAGS.has(fiber.tag) && fiber.flags & PERFORMED_WORK)
            total += 1;
          if (!previous || previous.child !== fiber.child)
            total += count(fiber.child);
        }

        return total;
      };
      Object.assign(window, {
        __REACT_DEVTOOLS_GLOBAL_HOOK__: {
          supportsFiber: true,
          renderers: new Map(),
          inject: () => 1,
          checkDCE: () => {},
          onCommitFiberUnmount: () => {},
          onPostCommitFiberRoot: () => {},
          onCommitFiberRoot: (_id: number, root: { current: Fiber }) => {
            performance.mark(mark, { detail: count(root.current.child) });
          },
        },
      });
    }, RENDER_MARK);
    await page.goto(`/${projectId}`);
    const card = page.locator(".react-flow__node-agent").first();
    await waitForReady(card);
    await page.waitForTimeout(SETTLE_MS);
    const box = await card.boundingBox();
    if (!box) throw new Error("The card has no box");
    const start = { x: box.x + box.width / 2, y: box.y + box.height / 3 };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    // The first moves start the drag, which renders once whatever moves.
    await page.mouse.move(start.x + 8, start.y + 8, { steps: 4 });
    await page.waitForTimeout(SETTLE_MS);
    const from = await page.evaluate(() => performance.now());
    for (let frame = 1; frame <= DRAG_FRAMES; frame++) {
      await page.mouse.move(start.x + 8 + frame * 2, start.y + 8 + frame);
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(resolve)),
      );
    }
    const renders = await page.evaluate(
      ({ mark, since }) =>
        performance
          .getEntriesByName(mark)
          .filter((entry) => entry.startTime >= since)
          .map((entry) => (entry as PerformanceMark).detail as number),
      { mark: RENDER_MARK, since: from },
    );
    await page.mouse.up();

    // The median frame: a save or a Convex update landing mid-drag is not the drag's cost.
    const sorted = renders.toSorted((a, b) => a - b);
    checkPerfBaseline("canvas drag", {
      "canvas-drag.rendersPerFrame": {
        value: sorted[Math.floor(sorted.length / 2)],
        gate: "blocking",
        maxRegressionPct: 20,
      },
    });
  } finally {
    await context.close();
    run(STACK_ADMIN, "project:remove", { projectId: projectId });
  }
});

function stageOf(projectId: string): Id<"stages"> {
  const stages = run(STACK_ADMIN, "dashboardReads:stages", {
    projectId: projectId,
  }) as FunctionReturnType<typeof api.dashboardReads.stages>;
  const stage = stages.find((candidate) => candidate.isDefault);
  if (!stage) throw new Error("A new project has no default stage");

  return stage._id;
}
