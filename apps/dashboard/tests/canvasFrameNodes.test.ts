import { describe, expect, test } from "bun:test";
import type { Edge, Node, XYPosition } from "@xyflow/react";
import {
  agentEdgePoints,
  crossedBoxIds,
  handlePoint,
  sideEdgePoints,
  type AgentEdgeRoute,
  type SideEdgeRoute,
} from "@broods/convex/model/canvasEdgeRoutes";
import {
  FRAME_CHIP_HEIGHT,
  FRAME_CHIP_WIDTH,
  FRAME_MEMBER_CARD_HEIGHT,
} from "@broods/convex/model/canvasFrames";
import {
  NODE_HEIGHT,
  NODE_WIDTH,
  tidyCanvasLayout,
  type LayoutRect,
} from "@broods/convex/model/canvasLayout";
import {
  agentEdgePath,
  applyFramedNodeChanges,
  buildFramedGraph,
  expandBundleEdgeRemoval,
  flattenFramedNodes,
  serversByNode,
  type StageMcpServer,
} from "../app/lib/canvasFrameNodes";
import deployedStages from "./fixtures/deployedStages.json";

const NONE = new Set<string>();

// Members sit on their slots; wiki inherits cloud, the agent's first sandbox.
const NODES: Node[] = [
  node("agent", "agent", { x: 200, y: 0 }),
  node("cloud", "sandbox", { x: 8, y: 196 }),
  node("spare", "sandbox", { x: 8, y: 248 }),
  node(
    "mac",
    "sandbox",
    { x: 576, y: 168 },
    { config: { provider: "machine" } },
  ),
  node("notes", "workspace", { x: 296, y: 196 }),
  node("wiki", "workspace", { x: 296, y: 248 }),
  node("blender", "mcp", { x: 848, y: 168 }),
];

const EDGES: Edge[] = [
  edge("agent", "cloud"),
  edge("agent", "spare"),
  edge("agent", "mac"),
  edge("agent", "notes"),
  edge("agent", "wiki"),
  edge("agent", "blender"),
  {
    id: "mount:cloud-right-notes-left",
    source: "cloud",
    sourceHandle: "right",
    target: "notes",
    targetHandle: "left",
    type: "mount",
  },
];

const SERVERS: StageMcpServer[] = [
  {
    disabled: false,
    name: "blender",
    nodeId: "blender",
    sandbox: "mac",
    transport: "machine",
  },
];

const CLOUD_FRAME = "frame:agent:sandbox:cloud";
const WORKSPACE_FRAME = "frame:agent:workspace:s3";

describe("buildFramedGraph", () => {
  test("puts each frame before its members and flattens back to the flat nodes", () => {
    const { nodes } = buildFramedGraph(NODES, EDGES, SERVERS, NONE, null, null);
    const ids = nodes.map((item) => item.id);

    expect(ids.indexOf(CLOUD_FRAME)).toBeLessThan(ids.indexOf("cloud"));
    expect(nodes.find((item) => item.id === "cloud")).toMatchObject({
      draggable: false,
      parentId: CLOUD_FRAME,
      position: { x: 8, y: 28 },
    });
    expect(nodes.find((item) => item.id === "wiki")).toMatchObject({
      parentId: WORKSPACE_FRAME,
      position: { x: 8, y: 80 },
    });
    expect(flattenFramedNodes(nodes)).toStrictEqual(NODES);
  });

  test("leaves a group of one as a card with its own bottom-to-top edge", () => {
    const { edges, frames, nodes } = buildFramedGraph(
      NODES,
      EDGES,
      SERVERS,
      NONE,
      null,
      null,
    );

    expect(frames.map((frame) => frame.id)).toEqual([
      CLOUD_FRAME,
      WORKSPACE_FRAME,
    ]);
    expect(nodes.find((item) => item.id === "mac")).toBe(NODES[3]);
    expect(
      edges.find((item) => item.id === "xy-edge__agent-mac")?.data,
    ).toMatchObject({ route: { gutter: null } });
  });

  test("the open chip takes a taller slot and pushes the chip under it down", () => {
    const { nodes } = buildFramedGraph(
      NODES,
      EDGES,
      SERVERS,
      NONE,
      "cloud",
      null,
    );
    const frame = nodes.find((item) => item.id === CLOUD_FRAME);

    expect(nodes.find((item) => item.id === "spare")?.position).toEqual({
      x: 8,
      y: 28 + FRAME_MEMBER_CARD_HEIGHT + 8,
    });
    expect(frame?.height).toBe(
      28 + FRAME_MEMBER_CARD_HEIGHT + 8 + FRAME_CHIP_HEIGHT + 8,
    );
  });

  test("dragging a frame with a chip open saves the packed slots", () => {
    const next = applyFramedNodeChanges(
      [{ id: CLOUD_FRAME, position: { x: 0, y: 168 }, type: "position" }],
      NODES,
      EDGES,
      SERVERS,
      NONE,
    );
    const slotY = (id: string): number =>
      next.find((item) => item.id === id)?.position.y ?? 0;

    expect(slotY("spare") - slotY("cloud")).toBe(FRAME_CHIP_HEIGHT + 8);
  });

  test("a moved frame carries its members' absolute positions", () => {
    const { nodes } = buildFramedGraph(NODES, EDGES, SERVERS, NONE, null, null);
    const moved = nodes.map((item) =>
      item.id === CLOUD_FRAME
        ? { ...item, position: { x: item.position.x + 48, y: 24 } }
        : item,
    );

    expect(
      flattenFramedNodes(moved).find((item) => item.id === "cloud")?.position,
    ).toEqual({ x: 56, y: 52 });
  });

  test("bundles an agent's edges into one frame's top and removing it removes each", () => {
    const { bundles, edges: display } = buildFramedGraph(
      NODES,
      EDGES,
      SERVERS,
      NONE,
      null,
      null,
    );
    const bundleId = `bundle:agent:${CLOUD_FRAME}`;
    const bundle = display.filter((item) => item.target === CLOUD_FRAME);

    expect(bundle).toHaveLength(1);
    expect(bundle[0]).toMatchObject({
      id: bundleId,
      source: "agent",
      target: CLOUD_FRAME,
      targetHandle: "top",
    });
    expect(
      expandBundleEdgeRemoval([{ id: bundleId, type: "remove" }], bundles),
    ).toEqual([
      { id: "xy-edge__agent-cloud", type: "remove" },
      { id: "xy-edge__agent-spare", type: "remove" },
    ]);
  });

  test("a bundle is locked when any edge it stands for is", () => {
    const edges = EDGES.map((item) =>
      item.target === "cloud" ? { ...item, deletable: false } : item,
    );
    const { edges: display } = buildFramedGraph(
      NODES,
      edges,
      SERVERS,
      NONE,
      null,
      null,
    );

    expect(
      display.find((item) => item.id === `bundle:agent:${CLOUD_FRAME}`),
    ).toMatchObject({ deletable: false });
  });

  test("draws the mount and the inherited sandbox apart where they share a handle", () => {
    const { edges } = buildFramedGraph(NODES, EDGES, SERVERS, NONE, null, null);
    const sides = edges.filter((item) => item.type === "mount");

    expect(sides.map((item) => [item.id, item.source, item.target])).toEqual([
      ["mount:cloud-right-notes-left", "cloud", "notes"],
      ["inherits:wiki-cloud", "wiki", "cloud"],
    ]);
    expect(sides[1]).toMatchObject({
      data: { drawn: "inherited" },
      deletable: false,
      sourceHandle: "left",
      targetHandle: "right",
    });
    const [mount, inherit] = sides.map((item) => sideRouteOf(item));
    expect(
      Math.abs(mount.sourceFan - inherit.targetFan),
    ).toBeGreaterThanOrEqual(8);
  });

  test("draws a mount from the sides its ends face, whatever handles it was stored with", () => {
    // The CLI stores workspace-left to sandbox-right whatever the layout.
    const nodes = [
      node("agent", "agent", { x: 0, y: 0 }),
      node("docs", "workspace", { x: 0, y: 168 }),
      node("box", "sandbox", { x: 240, y: 168 }),
    ];
    const edges: Edge[] = [
      edge("agent", "docs"),
      edge("agent", "box"),
      {
        id: "mount:docs-left-box-right",
        source: "docs",
        sourceHandle: "left",
        target: "box",
        targetHandle: "right",
        type: "mount",
      },
    ];
    const { edges: display } = buildFramedGraph(
      nodes,
      edges,
      [],
      NONE,
      null,
      null,
    );

    expect(
      display.find((item) => item.id === "mount:docs-left-box-right"),
    ).toMatchObject({ sourceHandle: "right", targetHandle: "left" });
  });

  test("draws one inherited edge per distinct default of the agents sharing a workspace", () => {
    const nodes = [
      node("one", "agent", { x: 0, y: 0 }),
      node("two", "agent", { x: 480, y: 0 }),
      node("a", "sandbox", { x: 0, y: 168 }),
      node("b", "sandbox", { x: 480, y: 168 }),
      node("docs", "workspace", { x: 240, y: 168 }),
    ];
    const edges = [
      edge("one", "a"),
      edge("two", "b"),
      edge("one", "docs"),
      edge("two", "docs"),
    ];
    const { edges: display } = buildFramedGraph(
      nodes,
      edges,
      [],
      NONE,
      null,
      null,
    );

    expect(
      display
        .filter((item) => item.id.startsWith("inherits:"))
        .map((item) => item.id),
    ).toEqual(["inherits:docs-a", "inherits:docs-b"]);
  });

  test("fans runs-on edges of two servers on one computer apart", () => {
    const nodes = [...NODES, node("render", "mcp", { x: 848, y: 312 })];
    const servers: StageMcpServer[] = [
      ...SERVERS,
      {
        disabled: false,
        name: "render",
        nodeId: "render",
        sandbox: "mac",
        transport: "machine",
      },
    ];
    const { edges } = buildFramedGraph(
      nodes,
      [...EDGES, edge("agent", "render")],
      servers,
      NONE,
      null,
      null,
    );
    const fans = edges
      .filter((item) => item.type === "runsOn")
      .map((item) => sideRouteOf(item).targetFan);

    expect(fans).toHaveLength(2);
    expect(Math.abs(fans[0] - fans[1])).toBeGreaterThanOrEqual(8);
  });

  test.each(["support", "supportmac", "macmount", "single", "large"] as const)(
    "the tidy layout of the deployed %s stage draws no edge through a box or over another",
    (stage) => {
      const { edges, mcpServers, nodes } = deployedStages[stage];
      const servers: StageMcpServer[] = mcpServers;
      const flatEdges = edges.map(hydrateEdge);
      const positions = tidyCanvasLayout(
        nodes,
        flatEdges,
        serversByNode(servers),
      );
      const laid: Node[] = nodes.map((item) => ({
        ...item,
        position: positions.get(item.id) ?? item.position,
      }));
      const graph = buildFramedGraph(
        laid,
        flatEdges,
        servers,
        NONE,
        null,
        null,
      );
      const paths = drawnPaths(graph.nodes, graph.edges);
      const shared = paths.flatMap((a, index) =>
        paths
          .slice(index + 1)
          .filter(
            (b) =>
              a.owner !== b.owner && sharedRunLength(a.points, b.points) > 8,
          )
          .map((b) => `${a.id} / ${b.id}`),
      );

      expect(paths.length).toBeGreaterThan(0);
      expect(
        paths.flatMap((path) =>
          crossedBoxIds(path.points, path.boxes, path.ignore).map(
            (box) => `${path.id} crosses ${box}`,
          ),
        ),
      ).toEqual([]);
      expect(shared).toEqual([]);
    },
  );

  test("a collapsed frame keeps its column's centre and a drag moves its members by the drag", () => {
    const centre = (collapsed: ReadonlySet<string>): number => {
      const frame = buildFramedGraph(
        NODES,
        EDGES,
        SERVERS,
        collapsed,
        null,
      ).nodes.find((item) => item.id === CLOUD_FRAME);

      return (frame?.position.x ?? 0) + (frame?.width ?? 0) / 2;
    };
    const collapsed = new Set([CLOUD_FRAME]);
    const before = NODES.find((item) => item.id === "cloud")?.position;
    const after = applyFramedNodeChanges(
      [{ id: CLOUD_FRAME, position: { x: 56, y: 24 }, type: "position" }],
      NODES,
      EDGES,
      SERVERS,
      collapsed,
    ).find((item) => item.id === "cloud")?.position;
    const frameX = buildFramedGraph(
      NODES,
      EDGES,
      SERVERS,
      collapsed,
      null,
    ).nodes.find((item) => item.id === CLOUD_FRAME)?.position.x;

    expect(centre(collapsed)).toBe(centre(NONE));
    expect((after?.x ?? 0) - (before?.x ?? 0)).toBe(56 - (frameX ?? 0));
  });

  test("collapsing hides members and re-points their mount and inheritance to the frame", () => {
    const { nodes, edges } = buildFramedGraph(
      NODES,
      EDGES,
      SERVERS,
      new Set([WORKSPACE_FRAME]),
      null,
    );

    expect(nodes.find((item) => item.id === "notes")?.hidden).toBe(true);
    expect(nodes.find((item) => item.id === WORKSPACE_FRAME)?.height).toBe(120);
    expect(
      edges
        .filter((item) => item.type === "mount")
        .map((item) => [item.id, item.deletable]),
    ).toEqual([
      [`collapsed:cloud-right-${WORKSPACE_FRAME}-left`, false],
      [`inherits:${WORKSPACE_FRAME}-cloud`, false],
    ]);
  });

  test("draws runs-on from a machine server to the sandbox it names", () => {
    const { edges } = buildFramedGraph(NODES, EDGES, SERVERS, NONE, null, null);

    expect(edges.filter((item) => item.type === "runsOn")).toMatchObject([
      {
        deletable: false,
        id: "runs-on:blender-mac",
        reconnectable: false,
        selectable: false,
        source: "blender",
        sourceHandle: "left",
        target: "mac",
        targetHandle: "right",
        type: "runsOn",
      },
    ]);
  });

  test("leaves MCP nodes as cards until the server list has loaded", () => {
    const withGithub = [...NODES, node("github", "mcp", { x: 1120, y: 168 })];
    const { frames } = buildFramedGraph(
      withGithub,
      [...EDGES, edge("agent", "github")],
      undefined,
      NONE,
      null,
      null,
    );

    expect(frames.some((frame) => frame.kind === "mcp")).toBe(false);
  });

  test("hands back the previous objects for frames and edges that did not change", () => {
    const first = buildFramedGraph(NODES, EDGES, SERVERS, NONE, null, null);
    const same = buildFramedGraph(NODES, EDGES, SERVERS, NONE, null, first);
    // Lanes are relative to the agent's handles, so moving it redraws no edge.
    const dragged = NODES.map((item) =>
      item.id === "agent" ? { ...item, position: { x: 240, y: 0 } } : item,
    );
    const afterDrag = buildFramedGraph(
      dragged,
      EDGES,
      SERVERS,
      NONE,
      null,
      first,
    );

    expect(same.nodes).toBe(first.nodes);
    expect(same.edges).toBe(first.edges);
    expect(afterDrag.edges).toBe(first.edges);
    expect(afterDrag.nodes.find((item) => item.id === CLOUD_FRAME)).toBe(
      first.nodes.find((item) => item.id === CLOUD_FRAME),
    );
  });

  test("rebuilds only the edge whose gutter flips when the agent crosses its target", () => {
    // A skill under the cloud frame takes a gutter on the agent's side.
    const nodes = [...NODES, node("deep", "skill", { x: 0, y: 384 })];
    const edges = [...EDGES, edge("agent", "deep")];
    const first = buildFramedGraph(nodes, edges, SERVERS, NONE, null, null);
    const dragged = nodes.map((item) =>
      item.id === "agent" ? { ...item, position: { x: -240, y: 0 } } : item,
    );
    const afterDrag = buildFramedGraph(
      dragged,
      edges,
      SERVERS,
      NONE,
      null,
      first,
    );
    const gutterOf = (graph: typeof first): number | undefined =>
      (
        graph.edges.find((item) => item.id === "xy-edge__agent-deep")?.data as
          | { route: AgentEdgeRoute }
          | undefined
      )?.route.gutter?.x;
    const rebuilt = afterDrag.edges
      .filter((item) => !first.edges.includes(item))
      .map((item) => item.id);

    expect(gutterOf(first)).toBeGreaterThan(224);
    expect(gutterOf(afterDrag)).toBeLessThan(0);
    expect(rebuilt).toEqual(["xy-edge__agent-deep"]);
  });
});

describe("applyFramedNodeChanges", () => {
  // extra, a third cloud sandbox, is off its slot.
  const legacy = [...NODES, node("extra", "sandbox", { x: 30, y: 400 })];
  const legacyEdges = [...EDGES, edge("agent", "extra")];

  test("a measurement moves no member onto its slot", () => {
    const next = applyFramedNodeChanges(
      [
        {
          dimensions: { height: 44, width: 184 },
          id: "extra",
          type: "dimensions",
        },
      ],
      legacy,
      legacyEdges,
      SERVERS,
      NONE,
    );

    expect(next.map((item) => item.position)).toEqual(
      legacy.map((item) => item.position),
    );
  });

  test("a drag writes every member's slot", () => {
    const next = applyFramedNodeChanges(
      [{ id: "agent", position: { x: 240, y: 0 }, type: "position" }],
      legacy,
      legacyEdges,
      SERVERS,
      NONE,
    );

    expect(next.find((item) => item.id === "extra")?.position).toEqual({
      x: 8,
      y: 300,
    });
  });
});

describe("agentEdgePath", () => {
  test("drops to its bus and straight into the target's top", () => {
    const [path, labelX, labelY] = agentEdgePath(
      { x: 100, y: 96 },
      { x: 300, y: 144 },
      { busDrop: 12, gutter: null, targetFan: 0 },
    );

    expect(path).toBe(
      "M100 96 L100 102 Q100 108 106 108 L292 108 Q300 108 300 116 L300 144",
    );
    expect([labelX, labelY]).toEqual([300, 126]);
  });

  test("runs down its gutter and across the gap above the target", () => {
    const [path, labelX, labelY] = agentEdgePath(
      { x: 100, y: 96 },
      { x: 340, y: 432 },
      { busDrop: 20, gutter: { rise: 12, x: 232 }, targetFan: 0 },
    );

    expect(path).toBe(
      "M100 96 L100 108 Q100 116 108 116 L224 116 Q232 116 232 124 L232 412 Q232 420 240 420 L334 420 Q340 420 340 426 L340 432",
    );
    expect([labelX, labelY]).toEqual([232, 268]);
  });
});

function edge(source: string, target: string): Edge {
  return { id: `xy-edge__${source}-${target}`, source: source, target: target };
}

function node(
  id: string,
  type: string,
  position: { x: number; y: number },
  data: Record<string, unknown> = {},
): Node {
  return {
    data: { label: id, ...data },
    id: id,
    position: position,
    type: type,
  };
}

// Sizes as drawn: frames as set, cards at the minimum, chips at their slot.
function drawnPaths(
  nodes: readonly Node[],
  edges: readonly Edge[],
): {
  boxes: Map<string, LayoutRect>;
  id: string;
  ignore: Set<string>;
  owner: string;
  points: XYPosition[];
}[] {
  const byId = new Map(nodes.map((item) => [item.id, item]));
  const boxes = new Map<string, LayoutRect>();
  const handles = new Map<string, { box: LayoutRect; outer: string }>();
  for (const item of nodes) {
    if (item.hidden) continue;
    const parent =
      item.parentId === undefined ? undefined : byId.get(item.parentId);
    if (!parent) {
      const box = {
        ...item.position,
        height: item.height ?? NODE_HEIGHT,
        width: item.width ?? NODE_WIDTH,
      };
      boxes.set(item.id, box);
      handles.set(item.id, { box: box, outer: item.id });
      continue;
    }
    handles.set(item.id, {
      box: {
        height: FRAME_CHIP_HEIGHT,
        width: FRAME_CHIP_WIDTH,
        x: parent.position.x + item.position.x,
        y: parent.position.y + item.position.y,
      },
      outer: parent.id,
    });
  }

  return edges.flatMap((item) => {
    const source = handles.get(item.source);
    const target = handles.get(item.target);
    const route: unknown = item.data?.route;
    if (!source || !target || typeof route !== "object" || route === null) {
      return [];
    }
    const points =
      "busDrop" in route
        ? agentEdgePoints(
            handlePoint(source.box, "bottom"),
            handlePoint(target.box, "top"),
            agentRouteOf(item),
          )
        : sideEdgePoints(
            handlePoint(
              source.box,
              item.sourceHandle === "left" ? "left" : "right",
            ),
            handlePoint(
              target.box,
              item.targetHandle === "left" ? "left" : "right",
            ),
            sideRouteOf(item),
          );

    return [
      {
        boxes: boxes,
        id: item.id,
        ignore: new Set([source.outer, target.outer]),
        owner: item.source,
        points: points,
      },
    ];
  });
}

function agentRouteOf(item: Edge): AgentEdgeRoute {
  return (item.data as { route: AgentEdgeRoute }).route;
}

function hydrateEdge(item: {
  id: string;
  source: string;
  target: string;
}): Edge {
  if (!item.id.startsWith("mount:")) return item;
  const rest = item.id.slice(`mount:${item.source}-`.length);
  const marker = `-${item.target}-`;
  const at = rest.indexOf(marker);

  return {
    ...item,
    sourceHandle: rest.slice(0, at),
    targetHandle: rest.slice(at + marker.length),
    type: "mount",
  };
}

function sideRouteOf(item: Edge): SideEdgeRoute {
  return (item.data as { route: SideEdgeRoute }).route;
}

function sharedRunLength(
  a: readonly XYPosition[],
  b: readonly XYPosition[],
): number {
  let longest = 0;
  for (let i = 1; i < a.length; i++) {
    for (let j = 1; j < b.length; j++) {
      const [p, q, r, t] = [a[i - 1], a[i], b[j - 1], b[j]];
      const horizontal = p.y === q.y && r.y === t.y && Math.abs(p.y - r.y) <= 2;
      const vertical = p.x === q.x && r.x === t.x && Math.abs(p.x - r.x) <= 2;
      if (!horizontal && !vertical) continue;
      const [from1, to1, from2, to2] = horizontal
        ? [p.x, q.x, r.x, t.x]
        : [p.y, q.y, r.y, t.y];
      longest = Math.max(
        longest,
        Math.min(Math.max(from1, to1), Math.max(from2, to2)) -
          Math.max(Math.min(from1, to1), Math.min(from2, to2)),
      );
    }
  }

  return longest;
}
