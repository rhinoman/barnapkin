import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  estimateSize,
  itemSchema,
  planAdd,
  planDelete,
  planReplace,
  planUpdate,
  requireDeleteFilter,
  selectDeletions,
  updateSchema,
  type AgentItem,
  type BoardView,
} from "../../src/server/plan-ops.js";
import type { BoardElement, NewElement } from "../../src/shared/protocol.js";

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
    containerId: null,
    ...o,
  }) as unknown as BoardElement;

const box = (id: string, x: number, y: number, extra: Record<string, unknown> = {}) => mk({ id, x, y, ...extra });
const text = (id: string, t: string, x: number, y: number, extra: Record<string, unknown> = {}) =>
  mk({ id, type: "text", text: t, x, y, width: 40, height: 20, ...extra });
/** A rectangle with a bound label. */
const labelled = (id: string, label: string, x: number, y: number): BoardElement[] => [
  box(id, x, y, { boundElements: [{ id: `${id}-t`, type: "text" }] }),
  text(`${id}-t`, label, x + 10, y + 15, { containerId: id }),
];

function ids() {
  let n = 0;
  return () => `n${++n}`;
}
const opts = () => ({ newId: ids(), now: 123 });
const view = (elements: BoardElement[], viewport?: BoardView["viewport"]): BoardView => ({
  elements,
  ...(viewport ? { viewport } : {}),
});
const add = (v: BoardView, elements: AgentItem[], proposal?: boolean) =>
  planAdd(v, { elements, ...(proposal ? { proposal } : {}) }, opts());
const created = (v: BoardView, elements: AgentItem[]) => add(v, elements).params.create;
const at = (e: NewElement | undefined) => (e && "x" in e ? [e.x, e.y] : undefined);
const boxOf = (e: NewElement | undefined) => (e && "width" in e ? [e.x, e.y, e.width, e.height] : undefined);

/** Two labelled boxes and a free note. */
const BOARD = view([
  ...labelled("a", "Alpha", 0, 0),
  ...labelled("b", "Beta Gamma", 300, 0),
  text("note", "todo", 0, 300),
]);

/** The validation messages for an input, joined. */
function problems(schema: z.ZodType, input: unknown): string {
  const r = schema.safeParse(input);
  return r.success ? "" : r.error.issues.map((i) => i.message).join(" | ");
}

describe("input schemas", () => {
  it("accept each item type", () => {
    expect(itemSchema.safeParse({ type: "ellipse", label: "x" }).success).toBe(true);
    expect(itemSchema.safeParse({ type: "text", text: "hi" }).success).toBe(true);
    expect(itemSchema.safeParse({ type: "arrow", from: { text: "a" }, to: { x: 1, y: 2 } }).success).toBe(true);
    expect(problems(itemSchema, { type: "text" })).not.toBe("");
  });

  it("reject unknown keys, naming the field that was meant", () => {
    expect(problems(itemSchema, { type: "rectangle", text: "Cache" })).toBe(
      "rectangle takes label, not text. Its fields: type, ref, label, x, y, width, height, near, style.",
    );
    expect(problems(itemSchema, { type: "text", label: "x", text: "y" })).toMatch(/^text takes text, not label/);
    expect(problems(itemSchema, { type: "arrow", from: { id: "a" }, to: { id: "b" }, end: "x" })).toMatch(
      /arrow takes to, not end/,
    );
    expect(problems(itemSchema, { type: "rectangle", strokeColor: "red", w: 5 })).toMatch(
      /^strokeColor goes inside style; rectangle has no field w\./,
    );
    expect(problems(itemSchema, { type: "rectangle", style: { fontFamily: 5 } })).toMatch(
      /style takes font \(hand, normal or code\), not fontFamily/,
    );
    expect(problems(updateSchema, { id: "a", proposal: false })).toMatch(/update takes accept, not proposal/);
  });

  it("say which forms a reference, an end, a type and a style value take", () => {
    expect(problems(itemSchema, { type: "arrow", from: "Alpha", to: { x: 0, y: 0 } })).toBe(
      "An arrow end is {id} (a board element), {ref} (an item of this call) or {text} (its label), or a point {x, y}.",
    );
    expect(problems(itemSchema, { type: "rectangle", near: { to: 5 } })).toMatch(/^Point at an element with \{id\}/);
    expect(problems(itemSchema, { type: "circle" })).toMatch(
      /^type is "rectangle", "ellipse", "diamond", "text", "arrow" or "line"/,
    );
    expect(problems(itemSchema, { type: "rectangle", style: { strokeWidth: 3 } })).toBe(
      "strokeWidth is 1 (thin), 2 or 4 (bold).",
    );
  });

  it("emit JSON Schema that forbids unknown keys", () => {
    const schema = JSON.stringify(z.toJSONSchema(z.array(itemSchema)));
    expect(schema).toContain('"additionalProperties":false');
    expect(schema).not.toContain('"additionalProperties":{}');
    expect(z.toJSONSchema(updateSchema)).toMatchObject({ additionalProperties: false });
  });
});

describe("references", () => {
  it("resolves {id}, and a label's id to its shape", () => {
    const [arrow] = created(BOARD, [{ type: "arrow", from: { id: "a" }, to: { id: "b-t" } }]);
    expect(arrow).toMatchObject({ type: "arrow", start: { id: "a" }, end: { id: "b" } });
  });

  it("passes points through", () => {
    const [line] = created(BOARD, [{ type: "line", from: { x: 1, y: 2 }, to: { id: "a" }, via: [[5, 5]] }]);
    expect(line).toMatchObject({ start: { x: 1, y: 2 }, end: { id: "a" }, via: [[5, 5]] });
  });

  it("reports an unknown id", () => {
    expect(() => created(BOARD, [{ type: "arrow", from: { id: "zz" }, to: { id: "a" } }])).toThrow(
      /no element zz.*get_elements/,
    );
  });

  it("matches {text} on labels and free text, ignoring case and spacing", () => {
    const [arrow] = created(BOARD, [{ type: "arrow", from: { text: "  beta   GAMMA " }, to: { text: "TODO" } }]);
    expect(arrow).toMatchObject({ start: { id: "b" }, end: { id: "note" } });
  });

  it("matches text written inside a hand-drawn shape to the shape", () => {
    const v = view([box("pen", 0, 0, { width: 200, height: 100 }), text("hw", "API", 80, 40), box("c", 400, 0)]);
    const [arrow] = created(v, [{ type: "arrow", from: { text: "api" }, to: { id: "c" } }]);
    expect(arrow).toMatchObject({ start: { id: "pen" } });
  });

  it("lists the candidates when {text} is ambiguous", () => {
    const v = view([...labelled("a", "Cache", 0, 0), ...labelled("b", "cache", 300, 0)]);
    expect(() => created(v, [{ type: "arrow", from: { text: "Cache" }, to: { x: 0, y: 0 } }])).toThrow(
      /matches 2 elements: rectangle a at \[0,0,100,50\]; rectangle b at \[300,0,100,50\]\. Use \{id\} or \{ref\}/,
    );
  });

  it("lists the board's labels when {text} matches nothing", () => {
    expect(() => created(BOARD, [{ type: "arrow", from: { text: "Delta" }, to: { id: "a" } }])).toThrow(
      /no shape or text reads "Delta"\. Labels on the board: "Alpha", "Beta Gamma", "todo"/,
    );
  });

  it("resolves refs to items before and after the arrow", () => {
    const out = add(BOARD, [
      { type: "arrow", ref: "e", from: { ref: "x" }, to: { ref: "y" } },
      { type: "rectangle", ref: "x", label: "X" },
      { type: "ellipse", ref: "y", label: "Y" },
      { type: "arrow", from: { ref: "x" }, to: { id: "a" } },
    ]);
    const [e, x, y, back] = out.params.create;
    expect(e).toMatchObject({ id: "n1", start: { id: "n2" }, end: { id: "n3" } });
    expect(x).toMatchObject({ id: "n2", type: "rectangle", label: "X" });
    expect(y).toMatchObject({ id: "n3", type: "ellipse" });
    expect(back).toMatchObject({ start: { id: "n2" }, end: { id: "a" } });
    expect([...out.refs]).toEqual([
      ["n1", "e"],
      ["n2", "x"],
      ["n3", "y"],
    ]);
  });

  it("matches {text} on the labels of this call's items", () => {
    const [, arrow] = created(BOARD, [
      { type: "rectangle", label: "Cache" },
      { type: "arrow", from: { text: "Alpha" }, to: { text: "cache" } },
    ]);
    expect(arrow).toMatchObject({ start: { id: "a" }, end: { id: "n1" } });
    expect(() =>
      created(BOARD, [
        { type: "text", text: "Alpha" },
        { type: "arrow", from: { text: "alpha" }, to: { x: 0, y: 0 } },
      ]),
    ).toThrow(
      /matches 2 elements: rectangle a at \[0,0,100,50\]; item #1 \(text\) of this call\. Use \{id\} or \{ref\}/,
    );
  });

  it("rejects duplicate and unknown refs", () => {
    expect(() =>
      created(BOARD, [
        { type: "rectangle", ref: "x" },
        { type: "ellipse", ref: "x" },
      ]),
    ).toThrow(/ref "x" is used by two items/);
    expect(() =>
      created(BOARD, [
        { type: "rectangle", ref: "x" },
        { type: "arrow", from: { ref: "y" }, to: { ref: "x" } },
      ]),
    ).toThrow(/no item has ref "y"\. Refs in this call: x/);
  });

  it("rejects arrows to new arrows, labelled lines and arrows from a shape to itself", () => {
    expect(() =>
      created(BOARD, [
        { type: "arrow", ref: "e", from: { id: "a" }, to: { id: "b" } },
        { type: "arrow", from: { ref: "e" }, to: { id: "a" } },
      ]),
    ).toThrow(/not other arrows/);
    expect(() => created(BOARD, [{ type: "line", from: { id: "a" }, to: { id: "b" }, label: "x" }])).toThrow(
      /lines can't carry a label/,
    );
    expect(() => created(BOARD, [{ type: "arrow", from: { id: "a" }, to: { id: "a-t" } }])).toThrow(
      /starts and ends at the same element a/,
    );
  });
});

describe("sizes", () => {
  it("fits shapes to their label, within 120..320 wide", () => {
    expect(estimateSize({ type: "rectangle" })).toEqual({ width: 120, height: 70 });
    expect(estimateSize({ type: "rectangle", label: "Hello" })).toEqual({ width: 120, height: 70 });
    // 20 chars × 12 px + 40 padding.
    expect(estimateSize({ type: "rectangle", label: "a".repeat(20) })).toEqual({ width: 280, height: 70 });
    // 30 chars (360 px) wrap onto two lines in a 320 px box.
    expect(estimateSize({ type: "rectangle", label: "a".repeat(30) })).toEqual({ width: 320, height: 80 });
    expect(estimateSize({ type: "rectangle", label: "a\nb\nc" })).toEqual({ width: 120, height: 105 });
  });

  it("makes ellipses and diamonds larger, and lets explicit sizes win", () => {
    expect(estimateSize({ type: "ellipse" })).toEqual({ width: 168, height: 98 });
    expect(estimateSize({ type: "diamond" })).toEqual({ width: 192, height: 112 });
    expect(estimateSize({ type: "diamond", width: 50, height: 40 })).toEqual({ width: 50, height: 40 });
  });

  it("measures text by font size", () => {
    expect(estimateSize({ type: "text", text: "ab\ncd e" })).toEqual({ width: 48, height: 50 });
    expect(estimateSize({ type: "text", text: "abcd", style: { fontSize: 40 } })).toEqual({ width: 96, height: 50 });
  });
});

describe("placement", () => {
  const target = view([box("t", 0, 0)]); // 100 × 50
  const nearT = (side?: "right" | "left" | "above" | "below", gap?: number) =>
    at(
      created(target, [
        {
          type: "rectangle",
          near: { to: { id: "t" }, ...(side ? { side } : {}), ...(gap !== undefined ? { gap } : {}) },
        },
      ])[0],
    );

  it("uses explicit x and y", () => {
    expect(boxOf(created(BOARD, [{ type: "rectangle", x: 5, y: 6, width: 10, height: 20 }])[0])).toEqual([
      5, 6, 10, 20,
    ]);
    expect(at(created(BOARD, [{ type: "text", text: "hi", x: 5, y: 6 }])[0])).toEqual([5, 6]);
  });

  it("requires x and y together, and not with near", () => {
    expect(() => created(BOARD, [{ type: "rectangle", x: 5 }])).toThrow(/both x and y/);
    expect(() => created(BOARD, [{ type: "rectangle", x: 5, y: 5, near: { to: { id: "a" } } }])).toThrow(
      /x and y, or near/,
    );
  });

  it("places beside the target, centred on it, on each side", () => {
    // New box 120 × 70; target centre (50, 25); default gap 80.
    expect(nearT()).toEqual([180, -10]);
    expect(nearT("right")).toEqual([180, -10]);
    expect(nearT("left")).toEqual([-200, -10]);
    expect(nearT("above")).toEqual([-10, -150]);
    expect(nearT("below")).toEqual([-10, 130]);
    // The target itself never pushes the new shape away, even with no gap.
    expect(nearT("right", 0)).toEqual([100, -10]);
  });

  it("steps further out while the spot is taken", () => {
    const v = view([box("t", 0, 0), box("busy", 200, 0)]);
    const [first, second] = created(v, [
      { type: "rectangle", near: { to: { id: "t" } } },
      { type: "rectangle", near: { to: { id: "t" } } },
    ]);
    // 180 overlaps "busy" (200..300, plus 20 clearance); next spot is 180 + 120 + 80.
    expect(at(first)).toEqual([380, -10]);
    expect(at(second)).toEqual([580, -10]);
  });

  it("places an item near one later in the list", () => {
    const [a, b] = created(view([]), [
      { type: "rectangle", near: { to: { ref: "b" }, side: "below" } },
      { type: "rectangle", ref: "b", x: 1000, y: 1000 },
    ]);
    expect(at(b)).toEqual([1000, 1000]);
    expect(at(a)).toEqual([1000, 1150]);
  });

  it("reports items placed near each other in a circle", () => {
    expect(() =>
      created(view([]), [
        { type: "rectangle", ref: "a", near: { to: { ref: "b" } } },
        { type: "rectangle", ref: "b", near: { to: { ref: "a" } } },
      ]),
    ).toThrow(/placed near itself/);
  });

  it("centres in the user's viewport, then steps right", () => {
    const v = view([], { x: 0, y: 0, width: 1000, height: 800 });
    const out = created(v, [{ type: "rectangle" }, { type: "rectangle" }]);
    expect(out.map(at)).toEqual([
      [440, 365],
      [640, 365],
    ]);
  });

  it("avoids what is already in the viewport", () => {
    const v = view([box("mid", 450, 380)], { x: 0, y: 0, width: 1000, height: 800 });
    expect(at(created(v, [{ type: "rectangle" }])[0])).toEqual([640, 365]);
  });

  it("starts at the origin of an empty board, in rows of five", () => {
    const out = created(
      view([]),
      Array.from({ length: 6 }, () => ({ type: "rectangle" as const })),
    );
    expect(out.map(at)).toEqual([
      [0, 0],
      [200, 0],
      [400, 0],
      [600, 0],
      [800, 0],
      [0, 150],
    ]);
  });

  it("places into frames and other enclosing shapes", () => {
    const vp = { x: 0, y: 0, width: 1000, height: 800 };
    const frame = mk({ id: "f", type: "frame", x: -500, y: -500, width: 4000, height: 3000 });
    const outline = box("big", 0, 0, { width: 1000, height: 800 });
    for (const container of [frame, outline]) {
      expect(created(view([container], vp), [{ type: "rectangle" }, { type: "rectangle" }]).map(at)).toEqual([
        [440, 365],
        [640, 365],
      ]);
    }
  });

  it("treats a shape only a little larger than the spot as in the way, not as a container", () => {
    const v = view([box("same", 440, 365, { width: 130, height: 80 })], { x: 0, y: 0, width: 1000, height: 800 });
    expect(at(created(v, [{ type: "rectangle" }])[0])).toEqual([640, 365]);
  });

  it("places near a target inside a frame or outline", () => {
    const els = [
      mk({ id: "f", type: "frame", x: -500, y: -500, width: 4000, height: 3000 }),
      box("outline", 0, 0, { width: 600, height: 300 }),
      ...labelled("api", "API", 100, 100),
    ];
    expect(at(created(view(els), [{ type: "rectangle", near: { to: { text: "API" } } }])[0])).toEqual([280, 90]);
  });

  it("judges pen strokes and arrows by their path, not their bounds", () => {
    // A diagonal stroke whose bbox covers the spot right of t, but whose path passes far from it.
    const stroke = mk({
      id: "s",
      type: "freedraw",
      x: 150,
      y: -400,
      width: 600,
      height: 600,
      points: [
        [0, 0],
        [600, 600],
      ],
    });
    expect(at(created(view([box("t", 0, 0), stroke]), [{ type: "rectangle", near: { to: { id: "t" } } }])[0])).toEqual([
      180, -10,
    ]);
    // One that crosses the spot pushes the shape further out.
    const across = mk({
      id: "s",
      type: "freedraw",
      x: 150,
      y: 25,
      width: 200,
      height: 0,
      points: [
        [0, 0],
        [200, 0],
      ],
    });
    expect(at(created(view([box("t", 0, 0), across]), [{ type: "rectangle", near: { to: { id: "t" } } }])[0])).toEqual([
      380, -10,
    ]);
  });

  it("gives every item its own spot on a crowded board", () => {
    // Small boxes every 100 px over 8000 × 8000: no spot is clear of them.
    const crowd = Array.from({ length: 6400 }, (_, i) =>
      box(`c${i}`, (i % 80) * 100, Math.floor(i / 80) * 100, { width: 20, height: 20 }),
    );
    const out = created(
      view(crowd, { x: 0, y: 0, width: 1000, height: 800 }),
      Array.from({ length: 12 }, () => ({ type: "rectangle" as const })),
    );
    const boxes = out.map((e) => boxOf(e)!);
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const [a, b] = [boxes[i]!, boxes[j]!];
        const apart =
          a[0]! + a[2]! <= b[0]! || b[0]! + b[2]! <= a[0]! || a[1]! + a[3]! <= b[1]! || b[1]! + b[3]! <= a[1]!;
        expect(apart).toBe(true);
      }
    }
    // No spot in view is clear, so they go right of all content (which ends at 7920), in rows.
    expect(out.slice(0, 6).map(at)).toEqual([
      [8000, 0],
      [8200, 0],
      [8400, 0],
      [8600, 0],
      [8800, 0],
      [8000, 150],
    ]);
  });

  it("ignores far-out or broken elements instead of hanging on them", () => {
    const far = [box("far", 1e19, 0), box("nan", Number.NaN, 0), box("t", 0, 0)];
    expect(at(created(view(far), [{ type: "rectangle", near: { to: { id: "t" } } }])[0])).toEqual([180, -10]);
    // Right of the content within reach only.
    expect(at(created(view(far), [{ type: "rectangle" }])[0])).toEqual([180, 0]);
    // Near something far out: placed beside it, without walking the grid.
    expect(at(created(view(far), [{ type: "rectangle", near: { to: { id: "far" } } }])[0])![0]).toBeGreaterThan(1e18);
  });

  it("goes right of all content when no window is open", () => {
    const v = view([box("p", 0, 0), box("q", 200, 100)]);
    expect(at(created(v, [{ type: "text", text: "hi" }])[0])).toEqual([380, 0]);
  });
});

describe("style and meta", () => {
  it("draws agent additions in blue unless styled, mapping fonts to Excalidraw ids", () => {
    const [a, b] = created(BOARD, [
      { type: "rectangle", label: "x" },
      { type: "text", text: "y", style: { strokeColor: "#e03131", font: "code", fontSize: 28, roughness: 0 } },
    ]);
    expect(a!.style).toEqual({ strokeColor: "#1971c2" });
    expect(b!.style).toEqual({ strokeColor: "#e03131", fontFamily: 8, fontSize: 28, roughness: 0 });
  });

  it("tags elements as the agent's, and proposals as such", () => {
    const plain = add(BOARD, [{ type: "rectangle" }, { type: "rectangle" }]);
    expect(plain.params.create[0]!.meta).toEqual({ author: "agent", op: "add", at: 123 });
    expect(plain.params.toast).toBe("An agent added 2 elements");
    expect(plain.params).toMatchObject({ update: [], delete: [] });

    const proposal = add(BOARD, [{ type: "rectangle" }], true);
    expect(proposal.params.create[0]!.meta).toEqual({ author: "agent", op: "add", at: 123, proposal: true });
    expect(proposal.params.toast).toBe("An agent suggested 1 element");
  });

  it("uses plain black for replacements", () => {
    const out = planReplace(BOARD, ["note"], [{ type: "text", text: "x" }], opts());
    expect(out.params.create[0]!.style).toEqual({ strokeColor: "#1e1e1e" });
    expect(out.params.create[0]!.meta).toEqual({ author: "agent", op: "replace", at: 123 });
  });

  it("generates 20-character url-safe ids by default", () => {
    const [e] = planAdd(BOARD, { elements: [{ type: "rectangle" }] }).params.create;
    expect(e!.id).toMatch(/^[A-Za-z0-9_-]{20}$/);
  });
});

describe("planUpdate", () => {
  const v = view([
    ...labelled("a", "Alpha", 10, 20),
    box("prop", 400, 0, { customData: { napkin: { author: "agent", proposal: true } } }),
    box("b", 600, 0),
    mk({
      id: "arr",
      type: "arrow",
      points: [
        [0, 0],
        [100, 0],
      ],
      startBinding: null,
      endBinding: null,
    }),
    mk({
      id: "bound",
      type: "arrow",
      points: [
        [0, 0],
        [100, 0],
      ],
      startBinding: { elementId: "a" },
      endBinding: { elementId: "b" },
    }),
    mk({
      id: "half",
      type: "arrow",
      points: [
        [0, 0],
        [100, 0],
      ],
      startBinding: null,
      endBinding: { elementId: "b" },
    }),
    mk({
      id: "pen",
      type: "freedraw",
      points: [
        [0, 0],
        [5, 5],
      ],
    }),
    mk({
      id: "poly",
      type: "line",
      polygon: true,
      points: [
        [0, 0],
        [50, 0],
        [50, 50],
        [0, 0],
      ],
    }),
    mk({ id: "frame", type: "frame" }),
    text("t", "note", 0, 300),
  ]);

  it("passes dx/dy through as relative moves and label/text as text", () => {
    const p = planUpdate(v, [
      { id: "a", dx: 5, dy: -5, label: "New" },
      { id: "t", x: 7, text: "edited", style: { font: "normal" } },
    ]);
    expect(p.update).toEqual([
      { id: "a", dx: 5, dy: -5, text: "New" },
      { id: "t", x: 7, text: "edited", style: { fontFamily: 6 } },
    ]);
    expect(p.toast).toBe("An agent updated 2 elements");
    expect(p).toMatchObject({ create: [], delete: [] });
  });

  it("allows relabelling and restyling arrows, and accepting proposals", () => {
    expect(planUpdate(v, [{ id: "bound", label: "calls", style: { strokeStyle: "dashed" } }]).update).toEqual([
      { id: "bound", text: "calls", style: { strokeStyle: "dashed" } },
    ]);
    expect(planUpdate(v, [{ id: "prop", accept: true, label: "" }]).update).toEqual([
      { id: "prop", text: "", accept: true },
    ]);
  });

  it("refuses to accept what is not a proposal", () => {
    expect(() => planUpdate(v, [{ id: "a", accept: true }])).toThrow(/a is not a proposal/);
  });

  it("treats a label's id as its shape", () => {
    expect(planUpdate(v, [{ id: "a-t", width: 300 }]).update).toEqual([{ id: "a", width: 300 }]);
  });

  it("moves lines, polygons, pen strokes, frames and unattached arrows", () => {
    expect(
      planUpdate(
        v,
        ["arr", "pen", "poly", "frame"].map((id) => ({ id, dx: 10 })),
      ).update,
    ).toEqual(["arr", "pen", "poly", "frame"].map((id) => ({ id, dx: 10 })));
    expect(planUpdate(v, [{ id: "pen", x: 1, y: 2 }]).update).toEqual([{ id: "pen", x: 1, y: 2 }]);
  });

  it("refuses to move attached arrows or resize lines, strokes and text", () => {
    expect(() => planUpdate(v, [{ id: "bound", dx: 5 }])).toThrow(
      /arrow attached to a and b: .*move those shapes instead/,
    );
    expect(() => planUpdate(v, [{ id: "half", x: 5 }])).toThrow(/attached to b/);
    expect(() => planUpdate(v, [{ id: "pen", width: 5 }])).toThrow(/pen stroke, which can't be resized/);
    expect(() => planUpdate(v, [{ id: "arr", height: 5 }])).toThrow(/an arrow, which can't be resized/);
    expect(() => planUpdate(v, [{ id: "t", width: 300 }])).toThrow(
      /sized by its content: change style.fontSize instead/,
    );
  });

  it("explains mistakes", () => {
    expect(() => planUpdate(v, [{ id: "zz", x: 1 }])).toThrow(/no element zz/);
    expect(() => planUpdate(v, [{ id: "a", x: 1, dx: 1 }])).toThrow(/x or dx/);
    expect(() => planUpdate(v, [{ id: "a", label: "x", text: "y" }])).toThrow(/give one/);
    expect(() => planUpdate(v, [{ id: "a" }])).toThrow(/changes nothing/);
    expect(() =>
      planUpdate(v, [
        { id: "a", dx: 1 },
        { id: "a-t", dy: 1 },
      ]),
    ).toThrow(/updated twice/);
    expect(() => planUpdate(v, [{ id: "frame", label: "x" }])).toThrow(/a frame, which has no text/);
    expect(() => planUpdate(v, [{ id: "poly", label: "x" }])).toThrow(/a line, which has no text/);
    expect(() => planUpdate(v, [{ id: "t", text: "" }])).toThrow(/delete_elements/);
  });
});

describe("deleting", () => {
  const els = [
    ...labelled("a", "Alpha", 0, 0),
    box("agentBox", 300, 0, { customData: { napkin: { author: "agent" } } }),
    mk({
      id: "pen",
      type: "freedraw",
      points: [
        [0, 0],
        [5, 5],
      ],
    }),
  ];

  it("requires a filter, accepting scope all as a deliberate clear", () => {
    expect(() => requireDeleteFilter({})).toThrow(/Say what to delete/);
    expect(() => requireDeleteFilter({ scope: "all" })).not.toThrow();
    expect(() => requireDeleteFilter({ types: ["freedraw"] })).not.toThrow();
  });

  it("narrows by type and author and leaves labels to go with their shape", () => {
    expect(selectDeletions(els, { scope: "all" })).toEqual(["a", "agentBox", "pen"]);
    expect(selectDeletions(els, { types: ["freedraw"] })).toEqual(["pen"]);
    expect(selectDeletions(els, { author: "agent" })).toEqual(["agentBox"]);
    // Only the label: deleted on its own.
    expect(selectDeletions(els, { types: ["text"] })).toEqual(["a-t"]);
  });

  it("plans a delete with a toast", () => {
    expect(planDelete(["a", "pen"])).toEqual({
      create: [],
      update: [],
      delete: ["a", "pen"],
      toast: "An agent deleted 2 elements",
    });
  });
});

describe("planReplace", () => {
  const strokes = [
    mk({
      id: "s1",
      type: "freedraw",
      x: 0,
      y: 0,
      width: 100,
      height: 60,
      points: [
        [0, 0],
        [100, 60],
      ],
    }),
    mk({
      id: "s2",
      type: "freedraw",
      x: 300,
      y: 0,
      width: 100,
      height: 60,
      points: [
        [0, 0],
        [100, 60],
      ],
    }),
    text("hw", "Cache", 20, 20),
    ...labelled("keep", "Cache", 0, 400),
    ...labelled("old", "Old", 600, 0),
  ];
  const v = view(strokes);

  it("deletes and creates in one step", () => {
    const out = planReplace(
      v,
      ["s1", "s2", "hw"],
      [
        { type: "rectangle", ref: "c", label: "Cache", x: 0, y: 0, width: 100, height: 60 },
        { type: "rectangle", ref: "d", label: "DB", x: 300, y: 0, width: 100, height: 60 },
        { type: "arrow", from: { ref: "c" }, to: { ref: "d" } },
      ],
      opts(),
    );
    expect(out.params.delete).toEqual(["s1", "s2", "hw"]);
    expect(out.params.create.map((e) => e.type)).toEqual(["rectangle", "rectangle", "arrow"]);
    expect(out.params.toast).toBe("An agent tidied 3 strokes into 3 elements");
    expect(out.params.create[0]!.meta).toEqual({ author: "agent", op: "replace", at: 123 });
  });

  it("refuses references to elements it deletes", () => {
    const go = (from: AgentItem & { type: "arrow" }) => () => planReplace(v, ["s1", "old"], [from], opts());
    expect(go({ type: "arrow", from: { id: "s1" }, to: { id: "keep" } })).toThrow(
      /s1 is deleted by this call.*\{ref\}/,
    );
    // The label of a deleted shape, by id or by text.
    expect(go({ type: "arrow", from: { id: "old-t" }, to: { id: "keep" } })).toThrow(/old-t is deleted by this call/);
    expect(go({ type: "arrow", from: { text: "old" }, to: { id: "keep" } })).toThrow(/"old" is deleted by this call/);
  });

  it("resolves {text} among the elements that stay", () => {
    // "Cache" is both handwriting being deleted and a shape that stays.
    const out = planReplace(v, ["hw"], [{ type: "arrow", from: { text: "cache" }, to: { x: 0, y: 0 } }], opts());
    expect(out.params.create[0]).toMatchObject({ start: { id: "keep" } });
  });

  it("places new items over the space the deleted ones free", () => {
    const only = view([box("s", 0, 0, { width: 400, height: 400 })], { x: 0, y: 0, width: 400, height: 400 });
    const out = planReplace(only, ["s"], [{ type: "rectangle" }], opts());
    expect(at(out.params.create[0])).toEqual([140, 165]);
  });

  it("refuses a replace whose delete matched nothing", () => {
    expect(() => planReplace(v, [], [{ type: "rectangle" }], opts())).toThrow(/matched no elements/);
  });
});
