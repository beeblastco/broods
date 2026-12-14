import { describe, expect, test } from "bun:test";
import {
  agentIdsFor,
  agentTokenValue,
  effectiveWindow,
  namedAgent,
  parseQuery,
  splitQueryChips,
  volumeBins,
  withField,
} from "../app/lib/queryTokens";

const FIELDS = ["level", "source"] as const;

describe("parseQuery", () => {
  test("lowercases, keeps known tokens and leaves the rest as text", () => {
    expect(parseQuery("  Level:ERROR foo:bar  hello source: ", FIELDS)).toEqual(
      {
        fields: [{ field: "level", value: "error" }],
        text: "foo:bar hello",
      },
    );
  });
});

describe("splitQueryChips", () => {
  test("a token followed by a space is a chip, the tail stays text", () => {
    expect(splitQueryChips("level:error source:gw time", FIELDS)).toEqual({
      chips: ["level:error", "source:gw"],
      text: "time",
    });
  });

  test("extra spaces between chips are whitespace, not text", () => {
    expect(splitQueryChips("level:error  source:gw tail", FIELDS)).toEqual({
      chips: ["level:error", "source:gw"],
      text: "tail",
    });
  });

  test("a token still being typed, or after free text, is not a chip", () => {
    expect(splitQueryChips("level:err", FIELDS)).toEqual({
      chips: [],
      text: "level:err",
    });
    expect(splitQueryChips("hello level:error ", FIELDS)).toEqual({
      chips: [],
      text: "hello level:error ",
    });
    expect(splitQueryChips("level: foo", FIELDS)).toEqual({
      chips: [],
      text: "level: foo",
    });
  });

  test("a quoted value is one chip", () => {
    expect(splitQueryChips('level:"not yet" source:gw tail', FIELDS)).toEqual({
      chips: ['level:"not yet"', "source:gw"],
      text: "tail",
    });
    expect(parseQuery('Level:"Not Yet" x', FIELDS)).toEqual({
      fields: [{ field: "level", value: "not yet" }],
      text: "x",
    });
  });
});

describe("volumeBins", () => {
  test("counts points into equal bins with their severity; newer ones join the last", () => {
    const bins = volumeBins(
      [
        { ts: -1, severity: "error" },
        { ts: 0, severity: "none" },
        { ts: 5, severity: "error" },
        { ts: 9, severity: "warn" },
        { ts: 10, severity: "none" },
        { ts: 11, severity: "none" },
      ],
      { from: 0, to: 10 },
      2,
    );
    expect(bins).toEqual([
      { start: 0, total: 1, error: 0, warn: 0 },
      { start: 5, total: 4, error: 1, warn: 1 },
    ]);
  });
});

describe("effectiveWindow", () => {
  test("is the selection, else the preset with an open end", () => {
    expect(effectiveWindow({ from: 1, to: 2 }, "1h", 100)).toEqual({
      from: 1,
      to: 2,
    });
    expect(effectiveWindow(null, "1h", 3_600_000 * 2)).toEqual({
      from: 3_600_000,
      to: Number.POSITIVE_INFINITY,
    });
  });
});

describe("agent tokens", () => {
  const agents = [
    { id: "k17aSupport", name: "Support" },
    { id: "k17bIntake", name: "intake" },
  ];

  test("a name or a whole id names one agent, a prefix or two tokens none", () => {
    expect(namedAgent("status:error agent:support", agents)?.id).toBe(
      "k17aSupport",
    );
    expect(namedAgent("agent:k17bintake", agents)?.name).toBe("intake");
    expect(namedAgent("agent:k17", agents)).toBeNull();
    expect(namedAgent("agent:support agent:intake", agents)).toBeNull();
    expect(namedAgent("support", agents)).toBeNull();
  });

  test("a name matches rows by its agent's id, anything else stays as typed", () => {
    const query = parseQuery("agent:support agent:k17b level:error", [
      "agent",
      "level",
    ]);

    expect(agentIdsFor(query, agents).fields).toEqual([
      { field: "agent", value: "k17asupport" },
      { field: "agent", value: "k17b" },
      { field: "level", value: "error" },
    ]);
  });

  test("a picked agent is named by id when its name would read back as another agent", () => {
    const twins = [
      { id: "k17a", name: "Support" },
      { id: "k17b", name: "support" },
      { id: "k17c", name: 'Sales "EU" Team' },
      { id: "k17d", name: "Order Desk" },
    ];

    expect(twins.map((agent) => agentTokenValue(agent, twins))).toEqual([
      "Support",
      "k17b",
      "k17c",
      "Order Desk",
    ]);
  });

  test("picking an agent puts its token first, where the search box makes it a chip", () => {
    expect(withField("", "agent", "support")).toBe("agent:support ");
    expect(
      withField("level:error agent:intake timeout", "agent", "Support"),
    ).toBe("agent:Support level:error timeout");
    expect(withField("timeout agent:intake", "agent", null)).toBe("timeout ");
  });
});
