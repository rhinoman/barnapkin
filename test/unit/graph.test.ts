import { describe, expect, it } from "vitest";
import { extractGraph, toMermaid } from "../../src/shared/graph.js";
import type { DiagramGraph } from "../../src/shared/graph.js";
import type { BoardElement } from "../../src/shared/protocol.js";

const mk = (o: Record<string, unknown>): BoardElement =>
  ({
    type: "rectangle",
    x: 0,
    y: 0,
    width: 100,
    height: 50,
    angle: 0,
    strokeColor: "#000",
    strokeStyle: "solid",
    isDeleted: false,
    boundElements: null,
    ...o,
  }) as unknown as BoardElement;

const box = (id: string, x: number, y: number, extra: Record<string, unknown> = {}) => mk({ id, x, y, ...extra });
const text = (id: string, t: string, x: number, y: number, extra: Record<string, unknown> = {}) =>
  mk({ id, type: "text", text: t, x, y, width: 20, height: 10, ...extra });
const arrow = (id: string, x: number, y: number, pts: [number, number][], extra: Record<string, unknown> = {}) =>
  mk({ id, type: "arrow", x, y, points: pts, startArrowhead: null, endArrowhead: "arrow", ...extra });

describe("extractGraph", () => {
  it("keeps a box's handwritten label when a pen arrow overshoots into the box", () => {
    // Free text inside each box; the arrow starts in A's middle and ends in B's middle, near both labels.
    const g = extractGraph([
      box("a", 0, 0, { width: 200, height: 120 }),
      text("la", "API", 90, 55),
      box("b", 400, 0, { width: 200, height: 120 }),
      text("lb", "DB", 490, 55),
      arrow("e", 120, 60, [
        [0, 0],
        [370, 0],
      ]),
    ]);
    expect(g.nodes.map((n) => [n.id, n.label])).toEqual([
      ["a", "API"],
      ["b", "DB"],
    ]);
    expect(g.edges.map((e) => [e.from, e.to, e.label])).toEqual([["a", "b", null]]);
    expect(g.notes).toEqual([]);
  });

  it("builds nodes and bound edges with bound-text labels", () => {
    const g = extractGraph([
      box("a", 0, 0, {
        boundElements: [
          { id: "ta", type: "text" },
          { id: "e", type: "arrow" },
        ],
      }),
      text("ta", "A", 10, 10, { containerId: "a" }),
      box("b", 300, 0),
      arrow(
        "e",
        100,
        25,
        [
          [0, 0],
          [200, 0],
        ],
        {
          startBinding: { elementId: "a" },
          endBinding: { elementId: "b" },
        },
      ),
    ]);
    expect(g.nodes.map((n) => [n.id, n.label])).toEqual([
      ["a", "A"],
      ["b", null],
    ]);
    expect(g.edges).toEqual([
      { id: "e", from: "a", to: "b", label: null, direction: "forward", dashed: false, inferred: false },
    ]);
    expect(g.warnings).toEqual([]);
  });

  it("infers unbound ends within 24px but not beyond", () => {
    const els = (gap: number) => [
      box("a", 0, 0),
      box("b", 300, 0),
      arrow("e", 100 + gap, 25, [
        [0, 0],
        [200 - 2 * gap, 0],
      ]),
    ];
    const near = extractGraph(els(20));
    expect(near.edges[0]).toMatchObject({ from: "a", to: "b", inferred: true });
    const far = extractGraph(els(30));
    expect(far.edges[0]).toMatchObject({ from: null, to: null, inferred: false });
    expect(far.warnings).toEqual(["arrow e has no node at its start", "arrow e has no node at its end"]);
  });

  it("labels from unbound text inside a shape, smallest containing shape wins, top-to-bottom", () => {
    const g = extractGraph([
      box("big", 0, 0, { width: 400, height: 400 }),
      box("small", 100, 100, { width: 100, height: 100 }),
      text("t2", "second", 120, 150),
      text("t1", "first", 120, 110),
    ]);
    const small = g.nodes.find((n) => n.id === "small")!;
    expect(small.label).toBe("first\nsecond");
    expect(g.nodes.find((n) => n.id === "big")!.label).toBeNull();
  });

  it("uses frame name as label", () => {
    const g = extractGraph([mk({ id: "f", type: "frame", name: "Backend" })]);
    expect(g.nodes[0]).toMatchObject({ shape: "frame", label: "Backend" });
  });

  it("derives direction, dashed, and lines", () => {
    const base = [box("a", 0, 0), box("b", 300, 0)];
    const pts: [number, number][] = [
      [0, 0],
      [200, 0],
    ];
    const g = extractGraph([
      ...base,
      arrow("fwd", 100, 25, pts),
      arrow("bwd", 100, 25, pts, { startArrowhead: "arrow", endArrowhead: null }),
      arrow("both", 100, 25, pts, { startArrowhead: "arrow" }),
      arrow("none", 100, 25, pts, { endArrowhead: null, strokeStyle: "dashed" }),
      mk({ id: "ln", type: "line", x: 100, y: 25, points: pts }),
    ]);
    const dir = Object.fromEntries(g.edges.map((e) => [e.id, e.direction]));
    expect(dir).toEqual({ fwd: "forward", bwd: "backward", both: "both", none: "none", ln: "none" });
    expect(g.edges.find((e) => e.id === "none")!.dashed).toBe(true);
    expect(g.edges.find((e) => e.id === "fwd")!.dashed).toBe(false);
  });

  it("labels edges from bound text or nearby unbound text", () => {
    const g = extractGraph([
      box("a", 0, 0),
      box("b", 300, 0),
      arrow(
        "e1",
        100,
        25,
        [
          [0, 0],
          [200, 0],
        ],
        { boundElements: [{ id: "lt", type: "text" }] },
      ),
      text("lt", "calls", 190, 20, { containerId: "e1" }),
      arrow("e2", 100, 40, [
        [0, 0],
        [200, 0],
      ]),
      text("near", "reads", 190, 50),
      text("far", "ignored", 190, 400),
    ]);
    expect(g.edges.find((e) => e.id === "e1")!.label).toBe("calls");
    expect(g.edges.find((e) => e.id === "e2")!.label).toBe("reads");
    expect(g.nodes).toHaveLength(2);
  });

  it("promotes a standalone text endpoint to a text node and ignores other text", () => {
    const g = extractGraph([
      box("a", 0, 0),
      text("user", "User", 300, 20),
      text("noise", "note", 600, 600),
      arrow("e", 100, 25, [
        [0, 0],
        [195, 0],
      ]),
    ]);
    expect(g.nodes.map((n) => [n.id, n.shape, n.label])).toEqual([
      ["a", "rectangle", null],
      ["user", "text", "User"],
    ]);
    expect(g.edges[0]).toMatchObject({ from: "a", to: "user", inferred: true });
  });

  it("does not snap an unbound end to an enclosing rect or frame", () => {
    const g = extractGraph([
      box("system", 0, 0, { width: 600, height: 300 }),
      mk({ id: "fr", type: "frame", name: "F", x: -50, y: -50, width: 800, height: 400 }),
      box("A", 50, 100),
      box("B", 400, 100),
      arrow("e", 158, 125, [
        [0, 0],
        [234, 0],
      ]),
    ]);
    expect(g.edges[0]).toMatchObject({ from: "A", to: "B", inferred: true });
  });

  it("still honours bindings to a frame", () => {
    const g = extractGraph([
      mk({ id: "fr", type: "frame", name: "F", x: 0, y: 0, width: 300, height: 300 }),
      box("b", 500, 0),
      arrow(
        "e",
        400,
        25,
        [
          [0, 0],
          [100, 0],
        ],
        { startBinding: { elementId: "fr" } },
      ),
    ]);
    expect(g.edges[0]).toMatchObject({ from: "fr", inferred: true });
  });

  it("reports unattached text as notes, and labels edges at the bend of an elbow arrow", () => {
    const g = extractGraph([
      box("a", 0, 0),
      box("b", 300, 300),
      arrow("e", 100, 25, [
        [0, 0],
        [200, 0],
        [200, 275],
      ]),
      text("bend", "bend", 290, 20),
      text("title", "My board", 500, 500),
    ]);
    expect(g.edges[0]!.label).toBe("bend");
    expect(g.notes).toEqual([{ id: "title", text: "My board", bbox: [500, 500, 20, 10] }]);
  });

  it("assigns each label text to one nearest edge only, joining several texts top-to-bottom", () => {
    const g = extractGraph([
      arrow("e1", 0, 0, [
        [0, 0],
        [200, 0],
      ]),
      arrow("e2", 0, 40, [
        [0, 0],
        [200, 0],
      ]),
      text("t1", "later", 90, 20),
      text("t2", "first", 90, 4),
      text("t3", "near e2", 150, 28),
    ]);
    expect(g.edges.find((e) => e.id === "e1")!.label).toBe("first");
    expect(g.edges.find((e) => e.id === "e2")!.label).toBe("later\nnear e2");
  });

  it("treats closed lines and polygons as nodes, with labels, and as arrow targets", () => {
    const tri = (id: string, x: number, extra: Record<string, unknown> = {}) =>
      mk({
        id,
        type: "line",
        x,
        y: 0,
        width: 100,
        height: 100,
        points: [
          [0, 0],
          [100, 0],
          [50, 100],
          [0, 0],
        ],
        ...extra,
      });
    const g = extractGraph([
      tri("p1", 0),
      mk({
        id: "p2",
        type: "line",
        x: 300,
        y: 0,
        width: 100,
        height: 50,
        polygon: true,
        points: [
          [0, 0],
          [100, 0],
          [100, 50],
        ],
      }),
      text("t", "Tri", 40, 40),
      arrow("e", 100, 20, [
        [0, 0],
        [200, 0],
      ]),
    ]);
    expect(g.nodes.map((n) => [n.id, n.shape, n.label])).toEqual([
      ["p1", "polygon", "Tri"],
      ["p2", "polygon", null],
    ]);
    expect(g.edges).toHaveLength(1);
    expect(g.edges[0]).toMatchObject({ from: "p1", to: "p2" });
    expect(toMermaid(g, { direction: "LR" })).toContain('n1["Tri"]');
  });

  it("uses rotated endpoints for edge ends", () => {
    const g = extractGraph([
      box("a", 0, 0),
      box("b", 300, 0),
      arrow(
        "e",
        100,
        25,
        [
          [0, 0],
          [200, 0],
        ],
        { angle: Math.PI },
      ),
    ]);
    expect(g.edges[0]).toMatchObject({ from: "b", to: "a" });
  });

  it("lets a bound arrow's free label text win over the enclosing container", () => {
    const g = extractGraph([
      box("sys", 0, 0, { width: 600, height: 300 }),
      text("title", "System", 270, 10),
      box("A", 50, 100),
      box("B", 400, 100),
      arrow(
        "e",
        150,
        125,
        [
          [0, 0],
          [250, 0],
        ],
        {
          startBinding: { elementId: "A" },
          endBinding: { elementId: "B" },
        },
      ),
      text("calls", "calls", 260, 95),
    ]);
    expect(g.edges[0]!.label).toBe("calls");
    expect(g.nodes.find((n) => n.id === "sys")!.label).toBe("System");
  });

  it("keeps text inside a leaf shape as its label even if an arrow passes close", () => {
    const g = extractGraph([
      box("A", 0, 0),
      box("B", 300, 0),
      text("t", "A text", 40, 20),
      arrow("e", 100, 25, [
        [0, 0],
        [200, 0],
      ]),
    ]);
    expect(g.nodes.find((n) => n.id === "A")!.label).toBe("A text");
    expect(g.edges[0]!.label).toBeNull();
  });

  it("connects unbound ends deep inside shapes, preferring the innermost", () => {
    const g = extractGraph([
      box("A", 0, 0, { width: 200, height: 120 }),
      box("B", 400, 0, { width: 200, height: 120 }),
      arrow("e", 100, 60, [
        [0, 0],
        [400, 0],
      ]),
    ]);
    expect(g.edges[0]).toMatchObject({ from: "A", to: "B", inferred: true });
    expect(g.warnings).toEqual([]);
    const n = extractGraph([
      box("outer", 0, 0, { width: 600, height: 400 }),
      box("inner", 100, 100, { width: 100, height: 100 }),
      arrow("e", 150, 150, [
        [0, 0],
        [250, 150],
      ]),
    ]);
    expect(n.edges[0]).toMatchObject({ from: "inner", to: "outer" });
  });

  it("treats plain lines with fewer than two resolved ends as decoration", () => {
    const lanes = extractGraph([
      text("fe", "Frontend", 10, 10),
      mk({
        id: "div",
        type: "line",
        x: 0,
        y: 140,
        points: [
          [0, 0],
          [500, 0],
        ],
      }),
      text("be", "Backend", 10, 150),
    ]);
    expect(lanes.edges).toEqual([]);
    expect(lanes.nodes).toEqual([]);
    expect(lanes.warnings).toEqual([]);
    expect(lanes.notes.map((n) => n.text).sort()).toEqual(["Backend", "Frontend"]);
    const underline = extractGraph([
      text("ti", "Title", 0, 0),
      mk({
        id: "u",
        type: "line",
        x: -2,
        y: 14,
        points: [
          [0, 0],
          [24, 0],
        ],
      }),
    ]);
    expect(underline.edges).toEqual([]);
    expect(underline.nodes).toEqual([]);
    expect(underline.notes).toHaveLength(1);
  });

  it("maps arrow bindings to absorbed or container-bound text onto the host shape", () => {
    const g = extractGraph([
      box("s", 0, 0),
      text("free", "lbl", 40, 20),
      box("b", 300, 0),
      text("bound", "inner", 10, 10, { containerId: "b" }),
      arrow(
        "e1",
        100,
        25,
        [
          [0, 0],
          [200, 0],
        ],
        { startBinding: { elementId: "free" }, endBinding: { elementId: "bound" } },
      ),
    ]);
    expect(g.edges[0]).toMatchObject({ from: "s", to: "b", inferred: false });
  });

  it("warns about freehand strokes", () => {
    const stroke = mk({
      id: "f",
      type: "freedraw",
      points: [
        [0, 0],
        [5, 5],
      ],
    });
    expect(extractGraph([stroke]).warnings[0]).toMatch(/only freehand strokes.*get_snapshot/);
    expect(extractGraph([stroke, box("a", 0, 0)]).warnings).toEqual(["1 freehand strokes were ignored"]);
  });

  it("ignores deleted elements", () => {
    expect(extractGraph([box("a", 0, 0, { isDeleted: true })]).nodes).toEqual([]);
  });
});

describe("toMermaid", () => {
  const three = [
    box("aaaaaaaa", 0, 0, { boundElements: [{ id: "t1", type: "text" }] }),
    text("t1", "Client", 10, 10, { containerId: "aaaaaaaa" }),
    box("bbbbbbbb", 300, 0, { type: "ellipse", boundElements: [{ id: "t2", type: "text" }] }),
    text("t2", "API", 310, 10, { containerId: "bbbbbbbb" }),
    box("cccccccc", 600, 0, { type: "diamond" }),
    arrow(
      "e1",
      100,
      25,
      [
        [0, 0],
        [200, 0],
      ],
      { startBinding: { elementId: "aaaaaaaa" }, endBinding: { elementId: "bbbbbbbb" } },
    ),
    arrow(
      "e2",
      400,
      25,
      [
        [0, 0],
        [200, 0],
      ],
      {
        strokeStyle: "dashed",
        boundElements: [{ id: "l", type: "text" }],
        startBinding: { elementId: "bbbbbbbb" },
        endBinding: { elementId: "cccccccc" },
      },
    ),
    text("l", 'say "hi"', 480, 20, { containerId: "e2" }),
  ];

  it("renders a 3-node diagram exactly (auto LR)", () => {
    expect(toMermaid(extractGraph(three))).toBe(
      [
        "flowchart LR",
        '  n1["Client"]',
        '  n2(["API"])',
        '  n3{"cccccc"}',
        "  n1 --> n2",
        '  n2 -.->|"say #quot;hi#quot;"| n3',
      ].join("\n"),
    );
  });

  it("picks TD for vertical layouts and when there are no edges", () => {
    const vertical = [
      box("a", 0, 0),
      box("b", 0, 300),
      arrow("e", 50, 50, [
        [0, 0],
        [0, 250],
      ]),
    ];
    expect(toMermaid(extractGraph(vertical)).split("\n")[0]).toBe("flowchart TD");
    expect(toMermaid(extractGraph([box("a", 0, 0)])).split("\n")[0]).toBe("flowchart TD");
    expect(toMermaid(extractGraph(three), { direction: "TD" }).split("\n")[0]).toBe("flowchart TD");
  });

  it("renders shapes, directions and omits unresolved edges", () => {
    const g: DiagramGraph = {
      nodes: [
        { id: "1", label: "multi\nline", shape: "text", bbox: [0, 0, 1, 1], author: "user" },
        { id: "2", label: "img", shape: "image", bbox: [0, 0, 1, 1], author: "user" },
        { id: "3", label: null, shape: "frame", bbox: [0, 0, 1, 1], author: "user" },
      ],
      edges: [
        { id: "e1", from: "1", to: "2", label: null, direction: "backward", dashed: false, inferred: false },
        { id: "e2", from: "2", to: "3", label: null, direction: "both", dashed: true, inferred: false },
        { id: "e3", from: "1", to: "3", label: null, direction: "none", dashed: false, inferred: false },
        { id: "e4", from: "1", to: null, label: null, direction: "forward", dashed: false, inferred: false },
      ],
      notes: [],
      warnings: [],
    };
    expect(toMermaid(g, { direction: "LR" })).toBe(
      [
        "flowchart LR",
        '  n1>"multi<br/>line"]',
        '  n2[/"img"/]',
        '  n3["3"]',
        "  n2 --> n1",
        "  n2 <-.-> n3",
        "  n1 --- n3",
      ].join("\n"),
    );
  });
});
