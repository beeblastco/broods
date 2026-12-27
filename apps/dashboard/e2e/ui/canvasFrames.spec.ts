import { expect, test, type Locator } from "@playwright/test";
import { openGallery } from "../lib/gallery";

type Box = { height: number; width: number; x: number; y: number };

type Hit = {
  at: DOMPoint;
  control: string | null | undefined;
  edge: string | null | undefined;
  end: boolean;
};

type Point = { x: number; y: number };

const AGENTS = ["support", "coder", "reviewer"];

const SLACK = 1;

const HANDLE_SLACK = 8;

const OVERLAP_DISTANCE = 2;

const OVERLAP_LENGTH = 8;

const HANDLE_OFFSET = 6;

const PATH_STEP = 4;

// Mirror NODE_WIDTH/HEIGHT and the FRAME_* sizes of canvasFrames.ts.
const CARD_SIZE = { height: 120, width: 224 };
const CHIP_HEIGHT = 44;
const OPEN_CHIP_HEIGHT = 96;
const FRAME_HEADER = 28;
const FRAME_GAP = 8;
const FRAME_PADDING = 8;

test("groups of one are cards, chips sit inside frames, a collapsed frame is one card", async ({
  page,
}) => {
  await openGallery(page);
  const fixture = page.locator('[data-fixture="canvas-frames"]');
  const chips = fixture.locator('[data-slot="resource-chip"]');
  const frames = fixture.locator('[data-slot="canvas-frame"]');
  const expanded = fixture.locator(
    '[data-slot="canvas-frame"][data-collapsed="false"]',
  );
  const collapsed = fixture.locator(
    '[data-slot="canvas-frame"][data-collapsed="true"]',
  );

  await expect(chips).toHaveCount(6);
  await expect(expanded).toHaveCount(3);
  await expect(collapsed).toHaveCount(1);
  await expect(collapsed).toContainText("github, linear");
  for (const id of ["internal-sandbox", "search", "blender"]) {
    const card = fixture.locator(`.react-flow__node[data-id="${id}"]`);
    await expect(card).toBeVisible();
    await expect(card.locator('[data-slot="resource-chip"]')).toHaveCount(0);
  }
  const lone = fixture.locator('.react-flow__node[data-id="internal-sandbox"]');
  await expect(lone).toContainText("default");
  await expect(lone).not.toContainText(/\d\s*·\s*default/);
  for (const frame of await frames.all()) {
    const count = Number(
      await frame.locator("span.tabular-nums").first().innerText(),
    );
    expect(count).toBeGreaterThanOrEqual(2);
  }

  const frameBoxes = await Promise.all(
    (await expanded.all()).map(async (frame): Promise<Box> => boxOf(frame)),
  );
  for (const chip of await chips.all()) {
    const box = await boxOf(chip);
    const inside = frameBoxes.some(
      (frame): boolean =>
        box.x >= frame.x - SLACK &&
        box.y >= frame.y - SLACK &&
        box.x + box.width <= frame.x + frame.width + SLACK &&
        box.y + box.height <= frame.y + frame.height + SLACK,
    );
    expect(inside, await chip.innerText()).toBe(true);
  }
});

test("a card names failed runs beside its status, and says nothing when every run worked", async ({
  page,
}) => {
  await openGallery(page);
  const fixture = page.locator('[data-fixture="canvas-frames"]');
  const card = fixture.locator('[data-id="support"] [data-slot="card"]');
  await expect(card).toContainText("3 of 41 failed");
  await expect(card.locator('[data-slot="card-header"]')).toContainText(
    "Last run",
  );
  await expect(fixture.locator('[data-id="coder"]')).not.toContainText(
    "Last run",
  );
  await expect(fixture.locator('[data-id="reviewer"]')).toContainText(
    "Healthy",
  );
  await expect(
    fixture.locator('[data-id="reviewer"] [data-slot="card-failed-runs"]'),
  ).toHaveCount(0);
  await card.scrollIntoViewIfNeeded();
  await expect.poll(() => flowScale(fixture)).toBeLessThan(0.7);
  const [header, runs, status, label, badge] = await Promise.all([
    boxOf(card.locator('[data-slot="card-header"]')),
    boxOf(card.locator('[data-slot="card-failed-runs"]')),
    boxOf(card.locator('[data-slot="card-status"]')),
    boxOf(card.locator('[data-slot="card-status"]').getByText("Healthy")),
    boxOf(card.locator('[title^="Public access"]')),
  ]);

  expect(header.y + header.height).toBeLessThanOrEqual(status.y + 0.1);
  expect(runs.y).toBeGreaterThanOrEqual(status.y);
  expect(runs.y + runs.height).toBeLessThanOrEqual(status.y + status.height);
  expect(label.x + label.width).toBeLessThan(runs.x);
  expect(badge.y + badge.height).toBeLessThanOrEqual(header.y + header.height);
});

test("card text keeps one size however many rows the card has and however far it is zoomed", async ({
  page,
}) => {
  await openGallery(page);
  const fixture = page.locator('[data-fixture="canvas-frames"]');
  await expect(
    fixture.locator('[data-id="support"] [title^="Deployed "]'),
  ).toBeVisible();
  const opened = await flowScale(fixture);
  expect(await cardTitleSizes(fixture)).toEqual([14]);

  await fixture.locator(".react-flow__pane").hover();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -400);
  await page.keyboard.up("Control");
  await expect.poll(() => flowScale(fixture)).toBeGreaterThan(opened * 1.2);
  expect(await cardTitleSizes(fixture)).toEqual([14]);
});

test("the deploy age shows whole beside a status and gives way to failed runs", async ({
  page,
}) => {
  await openGallery(page);
  const fixture = page.locator('[data-fixture="canvas-frames"]');
  const shown = async (agent: string): Promise<boolean> => {
    const card = fixture.locator(`[data-id="${agent}"]`);
    const [age, status] = await Promise.all([
      boxOf(card.locator('[title^="Deployed "]')),
      boxOf(card.locator('[data-slot="card-status"]')),
    ]);

    return age.width > 0 && age.y + age.height <= status.y + status.height;
  };

  await expect(fixture.locator('[data-id="reviewer"]')).toContainText(
    "Healthy",
  );
  expect(await shown("reviewer")).toBe(true);
  expect(await shown("support")).toBe(false);
  await expect(fixture.locator('[data-id="coder"]')).toContainText(
    "Config missing",
  );
  expect(await shown("coder")).toBe(true);

  await page.keyboard.press("Tab");
  await fixture.locator('[data-id="support"] [title^="Deployed "]').focus();
  expect(await shown("support")).toBe(true);
});

test("every card is one size, every group row another, whatever the card says", async ({
  page,
}) => {
  await openGallery(page);
  const fixture = page.locator('[data-fixture="canvas-frames"]');
  await fixture.getByRole("button", { name: "Expand MCP external" }).click();
  const zoom = await flowScale(fixture);

  const cards = await fixture.locator('[data-slot="card"]').all();
  expect(cards.length).toBeGreaterThan(4);
  for (const card of cards) {
    const box = await boxOf(card);
    expect(
      [round(box.width / zoom), round(box.height / zoom)],
      await card.innerText(),
    ).toEqual([CARD_SIZE.width, CARD_SIZE.height]);
  }

  const chips = await fixture.locator('[data-slot="resource-chip"]').all();
  expect(chips.length).toBeGreaterThan(4);
  for (const chip of chips) {
    const box = await boxOf(chip);
    expect(
      [round(box.width / zoom), round(box.height / zoom)],
      await chip.innerText(),
    ).toEqual([CARD_SIZE.width, CHIP_HEIGHT]);
  }

  const frame = fixture.locator(
    '.react-flow__node[data-id="frame:support:workspace:s3"]',
  );
  await frame.getByRole("button", { name: "Collapse Workspaces" }).click();
  await expect
    .poll(async (): Promise<number[]> => {
      const box = await boxOf(frame);

      return [round(box.width / zoom), round(box.height / zoom)];
    })
    .toEqual([CARD_SIZE.width, CARD_SIZE.height]);
});

test("clicking a chip opens it and pushes the chips under it down", async ({
  page,
}) => {
  await openGallery(page);
  const fixture = page.locator('[data-fixture="canvas-frames"]');
  const zoom = await flowScale(fixture);
  const chipOf = (id: string): Locator =>
    fixture.locator(
      `.react-flow__node[data-id="${id}"] [data-slot="resource-chip"]`,
    );
  const frame = fixture.locator(
    '.react-flow__node[data-id="frame:support:workspace:s3"]',
  );
  const notes = chipOf("notes");
  const repos = chipOf("repos");
  const grown = OPEN_CHIP_HEIGHT - CHIP_HEIGHT;
  const secondSlot = async (): Promise<number[]> => {
    const [box, slot] = [await boxOf(frame), await boxOf(repos)];

    return [
      round((await boxOf(notes)).height / zoom),
      round((slot.y - box.y) / zoom),
      round(box.height / zoom),
    ];
  };
  const before = await secondSlot();

  expect(before).toEqual([
    CHIP_HEIGHT,
    FRAME_HEADER + CHIP_HEIGHT + FRAME_GAP,
    FRAME_HEADER + 2 * CHIP_HEIGHT + FRAME_GAP + FRAME_PADDING,
  ]);
  await notes.click();
  await expect(notes).toHaveAttribute("data-expanded", "true");
  await expect
    .poll(secondSlot)
    .toEqual([OPEN_CHIP_HEIGHT, before[1] + grown, before[2] + grown]);

  await repos.click();
  await expect(notes).toHaveAttribute("data-expanded", "false");
  await expect(repos).toHaveAttribute("data-expanded", "true");
  await expect
    .poll(async (): Promise<number> =>
      round((await boxOf(notes)).height / zoom),
    )
    .toBe(CHIP_HEIGHT);
});

test("the globe names what it shows, and a computer has none", async ({
  page,
}) => {
  await openGallery(page);
  const fixture = page.locator('[data-fixture="canvas-frames"]');
  const nodeOf = (id: string): Locator =>
    fixture.locator(`.react-flow__node[data-id="${id}"]`);

  await expect(
    nodeOf("support").locator('[title^="Public access"]'),
  ).toHaveAttribute("title", "Public access off");
  const internet = nodeOf("internal-sandbox").locator('[title="Internet off"]');
  await expect(internet).toHaveClass(/cursor-help/);

  const laptop = nodeOf("laptop-mac").locator('[data-slot="resource-chip"]');
  await laptop.click();
  await expect(laptop).toHaveAttribute("data-expanded", "true");
  await expect(laptop.locator("svg.lucide-globe")).toHaveCount(0);
});

test("chip names and status lines fit without truncating", async ({ page }) => {
  await openGallery(page);
  const clipped = await page
    .locator(
      '[data-fixture="canvas-frames"] [data-slot="resource-chip"] .truncate',
    )
    .evaluateAll((spans): (string | null)[] =>
      spans
        .filter((span): boolean => span.scrollWidth > span.clientWidth)
        .map((span): string | null => span.textContent),
    );

  expect(clipped).toEqual([]);
});

test("mount, inherited and runs-on edges end on the two resources they join, with arrows", async ({
  page,
}) => {
  await openGallery(page);
  const fixture = page.locator('[data-fixture="canvas-frames"]');

  for (const [id, ends, arrow] of [
    [
      "mount:internal-sandbox-right-notes-left",
      ["internal-sandbox", "notes"],
      true,
    ],
    ["inherits:repos-internal-sandbox", ["repos", "internal-sandbox"], true],
    ["runs-on:blender-laptop-mac", ["blender", "laptop-mac"], false],
  ] as const) {
    const path = fixture.locator(
      `.react-flow__edge[data-id="${id}"] path.react-flow__edge-path`,
    );
    // Count, not visibility: a mount between level handles is a flat line.
    await expect(path, id).toHaveCount(1);
    const endpoints = await path.evaluate(
      (element: SVGPathElement): Point[] => {
        const matrix = element.getScreenCTM();
        if (!matrix) return [];

        return [0, element.getTotalLength()].map((at): Point => {
          const point = element.getPointAtLength(at).matrixTransform(matrix);

          return { x: point.x, y: point.y };
        });
      },
    );
    expect(endpoints).toHaveLength(2);
    expect(
      Math.hypot(
        endpoints[1].x - endpoints[0].x,
        endpoints[1].y - endpoints[0].y,
      ),
      `${id} length`,
    ).toBeGreaterThan(HANDLE_SLACK);
    if (arrow) {
      const marker = await path.evaluate((element: SVGPathElement): boolean => {
        const url = element.getAttribute("marker-end") ?? "";
        const markerId = /url\(#(.+)\)/.exec(url)?.[1];

        return (
          markerId !== undefined && document.getElementById(markerId) !== null
        );
      });
      expect(marker, `${id} arrow`).toBe(true);
    }
    const boxes = await Promise.all(
      ends.map(async (end): Promise<Box> =>
        boxOf(
          fixture.locator(`.react-flow__node[data-id="${end}"] > div`).first(),
        ),
      ),
    );
    const boxAt = endpoints.map((point): number =>
      boxes.findIndex(
        (box): boolean =>
          point.y >= box.y &&
          point.y <= box.y + box.height &&
          (Math.abs(point.x - box.x) <= HANDLE_SLACK ||
            Math.abs(point.x - (box.x + box.width)) <= HANDLE_SLACK),
      ),
    );
    expect(
      [...boxAt].sort((a, b): number => a - b),
      `${id} ends`,
    ).toEqual([0, 1]);
  }
});

test("every agent edge leaves the agent's bottom, enters its target's top and crosses no other box", async ({
  page,
}) => {
  await openGallery(page);
  const fixture = page.locator('[data-fixture="canvas-frames"]');
  await expect(
    fixture.locator('.react-flow__edge[data-id^="bundle:"]'),
  ).toHaveCount(5);

  const problems = await fixture.evaluate(
    (root, options): string[] => {
      const rects = new Map(
        [
          ...root.querySelectorAll<HTMLElement>(
            ".react-flow__node:not(.react-flow__node:has([data-slot='resource-chip']))",
          ),
        ].map((node): [string, DOMRect] => [
          node.dataset.id ?? "",
          node.getBoundingClientRect(),
        ]),
      );
      const edges = [
        ...root.querySelectorAll<SVGGElement>(".react-flow__edge-default"),
      ];

      return edges.flatMap((edge): string[] => {
        const id = edge.dataset.id ?? "";
        const agent = options.agents.find(
          (name) =>
            id.startsWith(`bundle:${name}:`) ||
            id.startsWith(`xy-edge__${name}-`),
        );
        if (!agent) return [`${id}: no agent`];
        const target = id.startsWith("bundle:")
          ? id.slice(`bundle:${agent}:`.length)
          : id.slice(`xy-edge__${agent}-`.length);
        const path = edge.querySelector<SVGPathElement>(
          "path.react-flow__edge-path",
        );
        const matrix = path?.getScreenCTM();
        const source = rects.get(agent);
        const end = rects.get(target);
        if (!path || !matrix || !source || !end) return [`${id}: missing`];
        const length = path.getTotalLength();
        const at = (distance: number): DOMPoint =>
          path.getPointAtLength(distance).matrixTransform(matrix);
        const found: string[] = [];
        // matrix.a is the zoom: screen px per flow px.
        const slack = options.handleOffset * matrix.a + 1;
        const onSide = (point: DOMPoint, y: number, rect: DOMRect): boolean =>
          Math.abs(point.y - y) <= slack &&
          point.x >= rect.left &&
          point.x <= rect.right;
        const inside = (point: DOMPoint, rect: DOMRect): boolean =>
          point.x > rect.left + 1 &&
          point.x < rect.right - 1 &&
          point.y > rect.top + 1 &&
          point.y < rect.bottom - 1;
        if (!onSide(at(0), source.bottom, source)) {
          found.push(`${id} does not leave ${agent}'s bottom`);
        }
        if (!onSide(at(length), end.top, end)) {
          found.push(`${id} does not enter ${target}'s top`);
        }
        for (let distance = 0; distance <= length; distance += options.step) {
          const point = at(distance);
          for (const [boxId, rect] of rects) {
            if (boxId !== agent && boxId !== target && inside(point, rect)) {
              found.push(`${id} crosses ${boxId}`);
            }
          }
        }

        return [...new Set(found)];
      });
    },
    { agents: AGENTS, handleOffset: HANDLE_OFFSET, step: PATH_STEP },
  );

  expect(problems).toEqual([]);
});

test("mount, inherited and runs-on edges cross no box but the ones holding their ends", async ({
  page,
}) => {
  await openGallery(page);
  const fixture = page.locator('[data-fixture="canvas-frames"]');
  await fixture.getByRole("button", { name: "Expand MCP external" }).click();

  const problems = await fixture.evaluate((root, step): string[] => {
    const rects = [
      ...root.querySelectorAll<HTMLElement>(
        ".react-flow__node:not(.react-flow__node:has([data-slot='resource-chip']))",
      ),
    ].map((node) => ({
      id: node.dataset.id ?? "",
      rect: node.getBoundingClientRect(),
    }));
    const inside = (point: DOMPoint, rect: DOMRect, margin: number): boolean =>
      point.x > rect.left + margin &&
      point.x < rect.right - margin &&
      point.y > rect.top + margin &&
      point.y < rect.bottom - margin;
    const paths = [
      ...root.querySelectorAll<SVGPathElement>(
        ".react-flow__edge-mount path.react-flow__edge-path, .react-flow__edge-runsOn path.react-flow__edge-path",
      ),
    ];

    return paths.flatMap((path): string[] => {
      const id =
        path.closest<SVGGElement>(".react-flow__edge")?.dataset.id ?? "";
      const matrix = path.getScreenCTM();
      if (!matrix) return [`${id}: no path`];
      const length = path.getTotalLength();
      const at = (distance: number): DOMPoint =>
        path.getPointAtLength(distance).matrixTransform(matrix);
      const ends = [at(0), at(length)];
      const allowed = new Set(
        rects
          .filter(({ rect }) => ends.some((end) => inside(end, rect, -8)))
          .map(({ id: boxId }) => boxId),
      );
      const hits = new Set<string>();
      for (let distance = 0; distance <= length; distance += step) {
        const point = at(distance);
        for (const { id: boxId, rect } of rects) {
          if (!allowed.has(boxId) && inside(point, rect, 1)) {
            hits.add(`${id} crosses ${boxId}`);
          }
        }
      }

      return [...hits];
    });
  }, PATH_STEP);

  expect(problems).toEqual([]);
});

test("every card draws within the height the tidy layout stacks it at", async ({
  page,
}) => {
  await openGallery(page);
  const overflowing = await page
    .locator('[data-fixture="canvas-frames"] [data-slot="card"]')
    .evaluateAll((cards): string[] =>
      cards.flatMap((card): string[] => {
        const header = card.querySelector<HTMLElement>(
          '[data-slot="card-header"]',
        );
        const status = card.querySelector<HTMLElement>(
          '[data-slot="card-status"]',
        );
        // offsetHeight ignores the canvas zoom, so this is the height at scale 1.
        const drawn = (header?.offsetHeight ?? 0) + (status?.offsetHeight ?? 0);
        const estimate = Number(card.dataset.minHeight);

        return drawn > estimate + 1
          ? [`${card.textContent}: ${drawn} > ${estimate}`]
          : [];
      }),
    );

  expect(overflowing).toEqual([]);
});

test("edges of different agents or kinds never draw over each other", async ({
  page,
}) => {
  await openGallery(page);
  const fixture = page.locator('[data-fixture="canvas-frames"]');
  await fixture.getByRole("button", { name: "Expand MCP external" }).click();

  const { checked, overlaps } = await fixture.evaluate(
    (root, options): { checked: number; overlaps: string[] } => {
      const paths = [
        ...root.querySelectorAll<SVGPathElement>(
          ".react-flow__edge path.react-flow__edge-path",
        ),
      ].map((path) => {
        const id =
          path.closest<SVGGElement>(".react-flow__edge")?.dataset.id ?? "";
        const points: DOMPoint[] = [];
        for (let at = 0; at <= path.getTotalLength(); at += 1) {
          points.push(path.getPointAtLength(at));
        }
        // One agent's edges share a trunk on purpose; any other edge is its own.
        const agent = options.agents.find(
          (name) =>
            id.startsWith(`bundle:${name}:`) ||
            id.startsWith(`xy-edge__${name}-`),
        );

        return { id: id, owner: agent ?? id, points: points };
      });
      const cell = (x: number, y: number): string =>
        `${Math.floor(x / 4)}:${Math.floor(y / 4)}`;
      const found: string[] = [];
      for (const [index, a] of paths.entries()) {
        for (const b of paths.slice(index + 1)) {
          if (a.owner === b.owner) continue;
          const grid = new Map<string, DOMPoint[]>();
          for (const point of b.points) {
            const key = cell(point.x, point.y);
            grid.set(key, [...(grid.get(key) ?? []), point]);
          }
          let run = 0;
          for (const point of a.points) {
            const cx = Math.floor(point.x / 4);
            const cy = Math.floor(point.y / 4);
            let near = false;
            for (let dx = -1; dx <= 1 && !near; dx++) {
              for (let dy = -1; dy <= 1 && !near; dy++) {
                near = (grid.get(`${cx + dx}:${cy + dy}`) ?? []).some(
                  (other) =>
                    Math.hypot(other.x - point.x, other.y - point.y) <
                    options.distance,
                );
              }
            }
            run = near ? run + 1 : 0;
            if (run > options.length) {
              found.push(`${a.id} / ${b.id}`);
              break;
            }
          }
        }
      }

      return { checked: paths.length, overlaps: found };
    },
    { agents: AGENTS, distance: OVERLAP_DISTANCE, length: OVERLAP_LENGTH },
  );

  expect(checked).toBe(13);
  expect(overlaps).toEqual([]);
});

test("a collapsed frame's dot follows its members", async ({ page }) => {
  await openGallery(page);
  const fixture = page.locator('[data-fixture="canvas-frames"]');
  const mcp = fixture.locator(
    '.react-flow__node[data-id="frame:support:mcp:http"]',
  );

  await expect(mcp.locator('[data-slot="frame-status"]')).toHaveClass(
    /bg-muted-foreground/,
  );

  for (const [frameId, label, members] of [
    [
      "frame:support:sandbox:machine",
      "Your computer",
      ["laptop-mac", "office-mac"],
    ],
    ["frame:support:workspace:s3", "Workspaces", ["notes", "repos"]],
    [
      "frame:coder,support:workspace:s3",
      "Workspaces",
      ["handbook", "playbook"],
    ],
  ] as const) {
    const colors = await Promise.all(
      members.map(async (id): Promise<string> =>
        dotColor(
          await fixture
            .locator(
              `.react-flow__node[data-id="${id}"] [data-slot="chip-status"]`,
            )
            .getAttribute("class"),
        ),
      ),
    );
    const expected = colors.reduce((best, color) =>
      colorRank(color) > colorRank(best) ? color : best,
    );
    const frame = fixture.locator(`.react-flow__node[data-id="${frameId}"]`);
    await frame.getByRole("button", { name: `Collapse ${label}` }).click();
    expect(
      dotColor(
        await frame.locator('[data-slot="frame-status"]').getAttribute("class"),
      ),
      frameId,
    ).toBe(expected);
  }
});

test("every edge's line shows one control: a mount word, a trash, or a lock that says why", async ({
  page,
}) => {
  await openGallery(page);
  const fixture = page.locator('[data-fixture="canvas-frames"]');
  await fixture.getByRole("button", { name: "Expand MCP external" }).click();

  expect(await hoverEveryEdge(fixture)).toEqual(
    expect.objectContaining({
      "inherits:repos-internal-sandbox": "mount",
      "mount:internal-sandbox-right-notes-left": "mount",
      "runs-on:blender-laptop-mac": "locked",
      "subagent:coder-right-reviewer-left": "delete",
      "subagent:support-right-coder-left": "locked",
      "xy-edge__support-internal-sandbox": "delete",
    }),
  );
  for (const [id, reason] of [
    ["runs-on:blender-laptop-mac", /runs on this computer/],
    ["subagent:support-right-coder-left", /Managed by broods\/ code/],
  ] as const) {
    await expect(
      fixture.locator(`[data-edge-id="${id}"][data-edge-control="locked"]`),
      id,
    ).toHaveAttribute("title", reason);
  }

  for (const [id, word] of [
    ["inherits:repos-internal-sandbox", "inherited"],
    ["mount:internal-sandbox-right-notes-left", "mounted"],
  ] as const) {
    await expect(
      fixture.locator(`[data-edge-id="${id}"][data-edge-control="mount"]`),
      id,
    ).toHaveText(word);
  }

  const word = fixture.locator(
    '[data-edge-id="inherits:repos-internal-sandbox"] button',
  );
  await word.hover();
  // No alpha in the backing, or the dashed line under the word reads through it.
  await expect(
    word.locator("xpath=.."),
    "the backing behind the mount word",
  ).not.toHaveCSS("background-color", /rgba|\//);

  await word.click();
  const menu = page.locator('[data-slot="dropdown-menu-content"]');
  await expect(menu.getByText("Agent default")).toBeVisible();
  await expect(menu.getByText("No sandbox")).toBeVisible();
  await page.keyboard.press("Escape");

  const frame = fixture.locator(
    '.react-flow__node[data-id="frame:support:workspace:s3"]',
  );
  await frame.getByRole("button", { name: "Collapse Workspaces" }).click();
  const collapsed = Object.entries(await hoverEveryEdge(fixture)).filter(
    ([id]) => id.startsWith("collapsed:"),
  );
  expect(collapsed.length).toBeGreaterThan(0);
  for (const [id, control] of collapsed) {
    expect(control, id).toBe("locked");
    await expect(
      fixture.locator(`[data-edge-id="${id}"][data-edge-control="locked"]`),
    ).toHaveAttribute("title", /Expand the group/);
  }
});

test("a row of cards and frames keeps one gap and one top, agents sit over their column, mounts run level", async ({
  page,
}) => {
  await openGallery(page);
  const fixture = page.locator('[data-fixture="canvas-row"]');
  await expect(fixture.locator('[data-slot="canvas-frame"]')).toHaveCount(5);
  const zoom = await flowScale(fixture);
  const row = (
    await Promise.all(
      [
        ...(await fixture.locator(".react-flow__node-frame").all()),
        ...["mail", "alerts"].map((id) =>
          fixture.locator(`.react-flow__node[data-id="${id}"]`),
        ),
      ].map(async (node): Promise<Box> => boxOf(node)),
    )
  ).sort((a, b): number => a.x - b.x);
  expect(row).toHaveLength(7);

  const gaps = row
    .slice(1)
    .map(
      (box, index): number => (box.x - row[index].x - row[index].width) / zoom,
    );
  expect
    .soft(
      Math.max(...gaps) - Math.min(...gaps),
      `gaps ${gaps.map(round).join(", ")}`,
    )
    .toBeLessThan(SLACK);
  for (const box of row) {
    expect.soft(Math.abs(box.y - row[0].y), "tops").toBeLessThan(SLACK);
  }

  for (const agent of ["support", "triage"]) {
    const box = await boxOf(
      fixture.locator(`.react-flow__node[data-id="${agent}"]`),
    );
    const centre = box.x + box.width / 2;
    const under = row.find(
      (item): boolean => item.x <= centre && centre <= item.x + item.width,
    );
    expect(under, `${agent} has a column`).toBeDefined();
    const offset = under ? centre - (under.x + under.width / 2) : NaN;
    expect
      .soft(Math.abs(offset / zoom), `${agent} off its column`)
      .toBeLessThan(SLACK);
  }

  for (const name of ["main", "browser"]) {
    const id = `mount:${name}-sandbox-right-${name}-workspace-left`;
    const height = await fixture
      .locator(`.react-flow__edge[data-id="${id}"] path.react-flow__edge-path`)
      .evaluate((path: SVGPathElement): number => path.getBBox().height);
    expect.soft(height, `${id} bends`).toBeLessThan(SLACK);
  }
});

async function boxOf(locator: Locator): Promise<Box> {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();

  return box ?? { height: 0, width: 0, x: 0, y: 0 };
}

function colorRank(color: string): number {
  if (color === "bg-destructive") return 3;
  if (color === "bg-warning") return 2;
  if (color === "bg-success" || color === "bg-canvas-mount") return 1;

  return 0;
}

function dotColor(className: string | null): string {
  return (
    (className ?? "").split(" ").find((name) => name.startsWith("bg-")) ?? ""
  );
}

/** The distinct font sizes card titles draw at, with the canvas zoom taken out. */
async function cardTitleSizes(fixture: Locator): Promise<number[]> {
  const zoom = await flowScale(fixture);

  return fixture
    .locator('[data-slot="card"] [data-slot="card-header"] span[title]')
    .evaluateAll((titles, scale): number[] => {
      const sizes = titles.map((title): number => {
        const drawn =
          title.getBoundingClientRect().height /
          (title instanceof HTMLElement ? title.offsetHeight : 0);

        return Math.round(
          (parseFloat(getComputedStyle(title).fontSize) * drawn) / scale,
        );
      });

      return [...new Set(sizes)];
    }, zoom);
}

async function flowScale(fixture: Locator): Promise<number> {
  return fixture
    .locator(".react-flow__viewport")
    .evaluate(
      (viewport): number =>
        new DOMMatrix(getComputedStyle(viewport).transform).a,
    );
}

/**
 * Hovers each edge on its line, not its control (hovering a control reveals it anyway).
 * A line wholly under its control, its agent's trunk or an end card is covered, not failed.
 */
async function hoverEveryEdge(
  fixture: Locator,
): Promise<Record<string, string>> {
  const page = fixture.page();
  await fixture.scrollIntoViewIfNeeded();
  const ids = await fixture
    .locator(".react-flow__edge")
    .evaluateAll((edges): string[] =>
      edges.map((edge) => edge.getAttribute("data-id") ?? ""),
    );
  const controls: Record<string, string> = {};
  const unreachable: string[] = [];
  for (const id of ids) {
    const control = fixture.locator(
      `[data-edge-id="${id}"][data-edge-control]`,
    );
    await expect(control, `${id} control`).toHaveCount(1);
    controls[id] = (await control.getAttribute("data-edge-control")) ?? "";
    const { covered, point } = await fixture
      .locator(`.react-flow__edge[data-id="${id}"] path.react-flow__edge-path`)
      .evaluate(
        (
          path: SVGPathElement,
          options,
        ): { covered: boolean; point: Point | null } => {
          const matrix = path.getScreenCTM();
          if (!matrix) return { covered: false, point: null };
          const ownerOf = (edgeId: string): string | undefined =>
            options.agents.find(
              (name) =>
                edgeId.startsWith(`bundle:${name}:`) ||
                edgeId.startsWith(`xy-edge__${name}-`),
            );
          const owner = ownerOf(options.id);
          const hits = Array.from({ length: 19 }, (_, index): Hit => {
            const at = path
              .getPointAtLength((path.getTotalLength() * (index + 1)) / 20)
              .matrixTransform(matrix);
            const element = document.elementFromPoint(at.x, at.y);

            return {
              at: at,
              control: element
                ?.closest("[data-edge-control]")
                ?.getAttribute("data-edge-id"),
              edge: element
                ?.closest(".react-flow__edge")
                ?.getAttribute("data-id"),
              end:
                (index === 0 || index === 18) &&
                element?.closest(".react-flow__node") != null,
            };
          });
          const found = hits.find((hit): boolean => hit.edge === options.id);

          return {
            covered: hits.every(
              (hit): boolean =>
                hit.end ||
                hit.control === options.id ||
                (owner !== undefined &&
                  [hit.control, hit.edge].some(
                    (other): boolean =>
                      other != null && ownerOf(other) === owner,
                  )),
            ),
            point: found ? { x: found.at.x, y: found.at.y } : null,
          };
        },
        { agents: AGENTS, id: id },
      );
    if (!point) {
      if (!covered) unreachable.push(id);
      continue;
    }
    await page.mouse.move(point.x, point.y);
    await expect(control.locator("> *"), `${id} revealed`).toHaveCSS(
      "opacity",
      "1",
    );
    await page.mouse.move(0, 0);
  }
  expect(unreachable).toEqual([]);

  return controls;
}

function round(value: number): number {
  return Math.round(value);
}
