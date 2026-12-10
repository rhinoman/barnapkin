import { generateNKeysBetween } from "fractional-indexing";
import { describe, expect, it } from "vitest";
import { ARROW_GAP, applyEdit, blockedIds, type Measured } from "../../src/shared/edit.js";
import { outlinePoint } from "../../src/shared/geometry.js";
import type { ApplyParams, BoardElement, LinkEnd, NapkinMeta, NewElement } from "../../src/shared/protocol.js";

// --- Fixtures ---------------------------------------------------------------

type Fields = Record<string, unknown>;
type E = BoardElement & Fields;

function element(type: string, id: string, o: Fields = {}): E {
  return {
    id,
    type,
    x: 0,
    y: 0,
    width: 100,
    height: 50,
    angle: 0,
    strokeColor: "#1e1e1e",
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: null,
    seed: 1,
    version: 3,
    versionNonce: 7,
    index: null,
    isDeleted: false,
    boundElements: null,
    updated: 1,
    link: null,
    locked: false,
    ...o,
  } as unknown as E;
}

const shape = (id: string, o: Fields = {}) => element("rectangle", id, o);
const text = (id: string, o: Fields = {}) =>
  element("text", id, {
    text: "hi",
    originalText: "hi",
    fontSize: 20,
    fontFamily: 5,
    lineHeight: 1.25,
    textAlign: "center",
    verticalAlign: "middle",
    containerId: null,
    autoResize: true,
    width: 20,
    height: 25,
    ...o,
  });
const arrow = (id: string, o: Fields = {}) =>
  element("arrow", id, {
    points: [
      [0, 0],
      [100, 0],
    ],
    startBinding: null,
    endBinding: null,
    startArrowhead: null,
    endArrowhead: "arrow",
    elbowed: false,
    ...o,
  });

/** A scene in z-order with valid fractional indices. */
function scene(...elements: E[]): E[] {
  const keys = generateNKeysBetween(null, null, elements.length);
  return elements.map((e, i) => ({ ...e, index: keys[i] }) as E);
}

const META: NapkinMeta = { author: "agent", op: "add", at: 1 };

function run(
  sceneElements: readonly E[],
  params: Partial<ApplyParams>,
  created: readonly E[] = [],
  measured: ReadonlyMap<string, Measured> = new Map(),
  editing: string | null = null,
) {
  const out = applyEdit({
    scene: sceneElements,
    params: { create: [], update: [], delete: [], toast: "", deadline: 0, ...params },
    created,
    measured,
    editing,
    now: 1000,
    random: () => 0.25,
  });
  const byId = new Map(out.elements.map((e) => [e.id, e as E]));
  const get = (id: string): E => {
    const e = byId.get(id);
    if (!e) throw new Error(`no element ${id}`);
    return e;
  };
  return { ...out, get };
}

/** What the converter makes of a labelled shape: the shape listing its label, and the label. */
function convertedShape(type: string, id: string, box: Fields, label?: string): E[] {
  const container = element(type, id, { ...box, index: "a0", version: 1 });
  if (label === undefined) return [container];
  const t = text(`${id}-label`, {
    text: label,
    originalText: label,
    containerId: id,
    width: 40,
    height: 25,
    index: "a1",
  });
  return [{ ...container, boundElements: [{ id: t.id, type: "text" }] } as E, t];
}

/** A converted arrow with placeholder geometry (and optionally its label). */
function convertedArrow(id: string, label?: string, type = "arrow"): E[] {
  const a = element(type, id, {
    points: [
      [0, 0],
      [100, 0],
    ],
    startBinding: null,
    endBinding: null,
    version: 1,
  });
  if (label === undefined) return [a];
  const t = text(`${id}-label`, { text: label, originalText: label, containerId: id, width: 30, height: 25 });
  return [{ ...a, boundElements: [{ id: t.id, type: "text" }] } as E, t];
}

const newShape = (id: string, x: number, y: number, o: Fields = {}): NewElement =>
  ({ id, type: "rectangle", x, y, width: 100, height: 50, style: {}, meta: META, ...o }) as NewElement;
const newLink = (id: string, start: LinkEnd, end: LinkEnd, o: Fields = {}): NewElement =>
  ({ id, type: "arrow", start, end, style: {}, meta: META, ...o }) as NewElement;

const pathOf = (e: E): [number, number][] => {
  const pts = e.points as [number, number][];
  return pts.map(([px, py]) => [(e.x as number) + px, (e.y as number) + py]);
};
const centreOfBox = (e: E) => ({
  x: (e.x as number) + (e.width as number) / 2,
  y: (e.y as number) + (e.height as number) / 2,
});

function expectIndicesOrdered(elements: readonly BoardElement[]): void {
  const indices = elements.map((e) => e.index);
  for (const index of indices) expect(index).toBeTypeOf("string");
  for (let i = 1; i < indices.length; i++) expect(indices[i]! > indices[i - 1]!).toBe(true);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

// --- Tests ------------------------------------------------------------------

describe("outlinePoint", () => {
  it("crosses a rectangle's side or corner", () => {
    const r = shape("r", { x: 0, y: 0, width: 100, height: 50 });
    expect(outlinePoint(r, { x: 500, y: 25 })).toEqual({ x: 100, y: 25 });
    expect(outlinePoint(r, { x: 50, y: -100 })).toEqual({ x: 50, y: 0 });
    expect(outlinePoint(r, { x: 150, y: 75 })).toEqual({ x: 100, y: 50 });
    expect(outlinePoint(r, { x: 100, y: 75 })).toEqual({ x: 75, y: 50 });
  });

  it("is exact for ellipses and diamonds", () => {
    const ellipse = element("ellipse", "e", { width: 100, height: 100 });
    const p = outlinePoint(ellipse, { x: 200, y: 200 });
    expect(Math.hypot(p.x - 50, p.y - 50)).toBeCloseTo(50);
    const diamond = element("diamond", "d", { width: 100, height: 100 });
    const q = outlinePoint(diamond, { x: 200, y: 200 });
    expect(q.x).toBeCloseTo(75);
    expect(q.y).toBeCloseTo(75);
  });

  it("works for points inside the shape, rotated shapes and the centre itself", () => {
    const r = shape("r", { width: 100, height: 50 });
    expect(outlinePoint(r, { x: 60, y: 25 })).toEqual({ x: 100, y: 25 });
    expect(outlinePoint(r, { x: 50, y: 25 })).toEqual({ x: 50, y: 25 });
    // Turned a quarter, the 100-wide rectangle is 100 tall: its top edge is 50 above the centre.
    const turned = shape("t", { width: 100, height: 50, angle: Math.PI / 2 });
    const p = outlinePoint(turned, { x: 50, y: -500 });
    expect(p.x).toBeCloseTo(50);
    expect(p.y).toBeCloseTo(-25);
  });

  it("uses the bounding box for other elements", () => {
    const pen = element("freedraw", "f", {
      x: 10,
      y: 10,
      points: [
        [0, 0],
        [40, 20],
      ],
    });
    expect(outlinePoint(pen, { x: 100, y: 20 })).toEqual({ x: 50, y: 20 });
  });
});

describe("applyEdit: create", () => {
  it("binds an arrow between two new shapes on both sides", () => {
    const create = [newShape("A", 0, 0, { label: "a" }), newShape("B", 300, 0), newLink("L", { id: "A" }, { id: "B" })];
    const created = [
      ...convertedShape("rectangle", "A", { x: 0, y: 0, width: 100, height: 50 }, "a"),
      ...convertedShape("rectangle", "B", { x: 300, y: 0, width: 100, height: 50 }),
      ...convertedArrow("L"),
    ];
    const { get, result } = run([], { create }, created);

    const link = get("L");
    expect(link.startBinding).toEqual({ elementId: "A", focus: 0, gap: ARROW_GAP });
    expect(link.endBinding).toEqual({ elementId: "B", focus: 0, gap: ARROW_GAP });
    expect(pathOf(link)).toEqual([
      [106, 25],
      [294, 25],
    ]);
    expect(link.points).toEqual([
      [0, 0],
      [188, 0],
    ]);
    expect([link.width, link.height]).toEqual([188, 0]);
    expect(get("A").boundElements).toEqual([
      { id: "A-label", type: "text" },
      { id: "L", type: "arrow" },
    ]);
    expect(get("B").boundElements).toEqual([{ id: "L", type: "arrow" }]);
    expect(result.created.map((c) => c.id)).toEqual(["A", "B", "L"]);
    expect(result.created[2]).toEqual({ id: "L", type: "arrow", bbox: [106, 25, 188, 0] });
  });

  it("binds to shapes that come later in the list", () => {
    const create = [newLink("L", { id: "A" }, { id: "B" }), newShape("A", 0, 0), newShape("B", 0, 300)];
    const created = [
      ...convertedArrow("L"),
      ...convertedShape("rectangle", "A", { x: 0, y: 0, width: 100, height: 50 }),
      ...convertedShape("rectangle", "B", { x: 0, y: 300, width: 100, height: 50 }),
    ];
    const { get } = run([], { create }, created);
    expect(pathOf(get("L"))).toEqual([
      [50, 56],
      [50, 294],
    ]);
    expect(get("L").endBinding).toMatchObject({ elementId: "B" });
  });

  it("puts arrow ends on ellipse and diamond outlines, the gap outside", () => {
    const create = [
      { ...newShape("E", 0, 0), type: "ellipse", width: 100, height: 100 } as NewElement,
      { ...newShape("D", 200, 200), type: "diamond", width: 100, height: 100 } as NewElement,
      newLink("L", { id: "E" }, { id: "D" }),
    ];
    const created = [
      ...convertedShape("ellipse", "E", { x: 0, y: 0, width: 100, height: 100 }),
      ...convertedShape("diamond", "D", { x: 200, y: 200, width: 100, height: 100 }),
      ...convertedArrow("L"),
    ];
    const { get } = run([], { create }, created);
    const [start, end] = pathOf(get("L"));
    const diagonal = ARROW_GAP / Math.SQRT2;
    expect(start![0]).toBeCloseTo(50 + 50 / Math.SQRT2 + diagonal);
    expect(start![1]).toBeCloseTo(50 + 50 / Math.SQRT2 + diagonal);
    expect(end![0]).toBeCloseTo(225 - diagonal);
    expect(end![1]).toBeCloseTo(225 - diagonal);
  });

  it("binds an arrow to an existing user shape", () => {
    const user = shape("U", { x: 0, y: 0, width: 100, height: 100 });
    const before = scene(user);
    const { get } = run(before, { create: [newLink("L", { x: 50, y: 300 }, { id: "U" })] }, convertedArrow("L"));
    const link = get("L");
    expect(pathOf(link)).toEqual([
      [50, 300],
      [50, 106],
    ]);
    expect(link.startBinding).toBeNull();
    expect(link.endBinding).toEqual({ elementId: "U", focus: 0, gap: ARROW_GAP });
    expect(get("U").boundElements).toEqual([{ id: "L", type: "arrow" }]);
    expect(get("U").version).toBe(4);
  });

  it("routes line ends to outlines but does not bind them", () => {
    const user = shape("U", { x: 0, y: 0, width: 100, height: 100 });
    const before = scene(user);
    const create = [newLink("L", { id: "U" }, { x: 300, y: 50 }, { type: "line" })];
    const { get } = run(before, { create }, convertedArrow("L", undefined, "line"));
    expect(pathOf(get("L"))).toEqual([
      [106, 50],
      [300, 50],
    ]);
    expect(get("L").startBinding).toBeNull();
    expect(get("U")).toBe(before[0]);
  });

  it("attaches to a pen stroke's bounding box without binding", () => {
    const pen = element("freedraw", "P", {
      x: 0,
      y: 0,
      points: [
        [0, 0],
        [100, 100],
      ],
      width: 100,
      height: 100,
    });
    const before = scene(pen);
    const { get } = run(before, { create: [newLink("L", { x: 300, y: 50 }, { id: "P" })] }, convertedArrow("L"));
    expect(pathOf(get("L"))).toEqual([
      [300, 50],
      [106, 50],
    ]);
    expect(get("L").endBinding).toBeNull();
    expect(get("P")).toBe(before[0]);
  });

  it("passes through via points, each end aiming at its neighbour", () => {
    const create = [
      newShape("A", 0, 0),
      newShape("B", 300, 0),
      newLink(
        "L",
        { id: "A" },
        { id: "B" },
        {
          via: [
            [50, 200],
            [350, 200],
          ],
        },
      ),
    ];
    const created = [
      ...convertedShape("rectangle", "A", { x: 0, y: 0, width: 100, height: 50 }),
      ...convertedShape("rectangle", "B", { x: 300, y: 0, width: 100, height: 50 }),
      ...convertedArrow("L"),
    ];
    const { get } = run([], { create }, created);
    expect(pathOf(get("L"))).toEqual([
      [50, 56],
      [50, 200],
      [350, 200],
      [350, 56],
    ]);
    expect(get("L").points).toEqual([
      [0, 0],
      [0, 144],
      [300, 144],
      [300, 0],
    ]);
    expect([get("L").width, get("L").height]).toEqual([300, 144]);
  });

  it("centres labels in their shape and on the arrow's midpoint", () => {
    const create = [newShape("A", 0, 0, { label: "a" }), newLink("L", { id: "A" }, { x: 306, y: 25 }, { label: "go" })];
    const created = [
      ...convertedShape("rectangle", "A", { x: 0, y: 0, width: 100, height: 50 }, "a").map((e) =>
        e.id === "A-label" ? ({ ...e, x: 999, y: 999 } as E) : e,
      ),
      ...convertedArrow("L", "go"),
    ];
    const { get } = run([], { create }, created);
    expect(centreOfBox(get("A-label"))).toEqual({ x: 50, y: 25 });
    // From (106, 25) to (306, 25): midpoint (206, 25).
    expect(centreOfBox(get("L-label"))).toEqual({ x: 206, y: 25 });
    // Three points: the label sits on the middle one.
    const bent = run(
      [],
      { create: [newLink("M", { x: 0, y: 0 }, { x: 200, y: 0 }, { via: [[100, 80]], label: "x" })] },
      convertedArrow("M", "x"),
    );
    expect(centreOfBox(bent.get("M-label"))).toEqual({ x: 100, y: 80 });
  });

  it("tags elements and labels with BarNapkin meta and applies the style", () => {
    const create = [newShape("A", 0, 0, { label: "a", style: { strokeColor: "#1971c2", fontSize: 28, roughness: 0 } })];
    const { get } = run([], { create }, convertedShape("rectangle", "A", { x: 0, y: 0, width: 100, height: 50 }, "a"));
    expect(get("A").customData).toEqual({ napkin: META });
    expect(get("A-label").customData).toEqual({ napkin: META });
    expect(get("A")).toMatchObject({ strokeColor: "#1971c2", roughness: 0, strokeStyle: "solid", opacity: 100 });
    expect(get("A").fontSize).toBeUndefined();
    expect(get("A-label")).toMatchObject({ strokeColor: "#1971c2", fontSize: 28 });
  });

  it("draws proposals dashed and faded, labels faded", () => {
    const meta: NapkinMeta = { ...META, proposal: true };
    const create = [newShape("A", 0, 0, { label: "a", meta })];
    const { get } = run([], { create }, convertedShape("rectangle", "A", { x: 0, y: 0, width: 100, height: 50 }, "a"));
    expect(get("A")).toMatchObject({ strokeStyle: "dashed", opacity: 60 });
    expect(get("A-label")).toMatchObject({ strokeStyle: "solid", opacity: 60 });
    // Each remembers its own look, for when the proposal is accepted.
    expect(get("A").customData).toEqual({ napkin: { ...meta, unproposed: { strokeStyle: "solid", opacity: 100 } } });
    expect(get("A-label").customData).toEqual({
      napkin: { ...meta, unproposed: { strokeStyle: "solid", opacity: 100 } },
    });
  });

  it("restores a proposal's own look when it is accepted", () => {
    const meta: NapkinMeta = { ...META, proposal: true };
    const create = [newShape("A", 0, 0, { label: "a", meta, style: { strokeStyle: "dotted", opacity: 80 } })];
    const created = convertedShape("rectangle", "A", { x: 0, y: 0, width: 100, height: 50 }, "a");
    const proposed = run([], { create }, created);
    expect(proposed.get("A")).toMatchObject({ strokeStyle: "dashed", opacity: 60 });
    const accepted = run(proposed.elements as E[], { update: [{ id: "A", accept: true }] });
    expect(accepted.get("A")).toMatchObject({ strokeStyle: "dotted", opacity: 80, customData: { napkin: META } });
    expect(accepted.get("A-label")).toMatchObject({ strokeStyle: "solid", opacity: 80, customData: { napkin: META } });
  });

  it("appends new elements after the scene's last index, each label after its container", () => {
    const before = scene(shape("U1"), shape("U2"), shape("U3", { isDeleted: true }));
    const create = [newShape("A", 0, 0, { label: "a" }), newShape("B", 300, 0, { label: "b" })];
    const created = [
      ...convertedShape("rectangle", "A", { x: 0, y: 0, width: 100, height: 50 }, "a"),
      ...convertedShape("rectangle", "B", { x: 300, y: 0, width: 100, height: 50 }, "b"),
    ];
    const { elements } = run(before, { create }, created);
    expect(elements.map((e) => e.id)).toEqual(["U1", "U2", "U3", "A", "A-label", "B", "B-label"]);
    expectIndicesOrdered(elements);
    expect(elements[3]!.index! > before[2]!.index!).toBe(true);
  });

  it("skips an arrow whose target is gone and reports it missing", () => {
    // K points at L, which is left out, so K is left out too.
    const create = [
      newShape("A", 0, 0),
      newLink("K", { id: "A" }, { id: "L" }),
      newLink("L", { id: "A" }, { id: "gone" }),
    ];
    const created = [
      ...convertedShape("rectangle", "A", { x: 0, y: 0, width: 100, height: 50 }),
      ...convertedArrow("K"),
      ...convertedArrow("L"),
    ];
    const { elements, result } = run([], { create }, created);
    expect(elements.map((e) => e.id)).toEqual(["A"]);
    expect(result.missing).toEqual(["K", "L"]);
    expect(result.created.map((c) => c.id)).toEqual(["A"]);
  });
});

describe("applyEdit: delete", () => {
  function diagram(): E[] {
    return scene(
      shape("F", { type: "frame", x: -50, y: -50, width: 600, height: 300, name: "f" }),
      shape("A", {
        boundElements: [
          { id: "A-label", type: "text" },
          { id: "L", type: "arrow" },
        ],
        frameId: "F",
      }),
      text("A-label", { containerId: "A", frameId: "F" }),
      shape("B", { x: 300, boundElements: [{ id: "L", type: "arrow" }], frameId: "F" }),
      arrow("L", {
        x: 106,
        y: 25,
        points: [
          [0, 0],
          [188, 0],
        ],
        startBinding: { elementId: "A", focus: 0, gap: 6 },
        endBinding: { elementId: "B", focus: 0, gap: 6 },
        boundElements: [{ id: "L-label", type: "text" }],
      }),
      text("L-label", { containerId: "L" }),
      shape("C", { x: 0, y: 400 }),
    );
  }

  it("deletes a shape with its label and detaches its arrows", () => {
    const before = diagram();
    const { get, result } = run(before, { delete: ["A"] });
    expect(result.deleted).toEqual(["A", "A-label"]);
    expect(get("A").isDeleted).toBe(true);
    expect(get("A-label").isDeleted).toBe(true);
    const link = get("L");
    expect(link.isDeleted).toBe(false);
    expect(link.startBinding).toBeNull();
    expect(link.endBinding).toEqual({ elementId: "B", focus: 0, gap: 6 });
    expect(link.points).toEqual([
      [0, 0],
      [188, 0],
    ]);
    expect(get("C")).toBe(before[6]);
  });

  it("deletes an arrow with its label and removes it from its shapes", () => {
    const { get, result } = run(diagram(), { delete: ["L"] });
    expect(result.deleted).toEqual(["L", "L-label"]);
    expect(get("A").boundElements).toEqual([{ id: "A-label", type: "text" }]);
    expect(get("B").boundElements).toEqual([]);
  });

  it("removes a deleted label from its container", () => {
    const { get } = run(diagram(), { delete: ["A-label"] });
    expect(get("A").boundElements).toEqual([{ id: "L", type: "arrow" }]);
  });

  it("frees a deleted frame's children", () => {
    const { get } = run(diagram(), { delete: ["F"] });
    expect(get("A").frameId).toBeNull();
    expect(get("B").frameId).toBeNull();
    expect(get("A-label").frameId).toBeNull();
  });

  it("reports ids that are absent or already deleted", () => {
    const before = scene(shape("A", { isDeleted: true }));
    const { elements, result } = run(before, { delete: ["A", "nope"] });
    expect(result.missing).toEqual(["A", "nope"]);
    expect(result.deleted).toEqual([]);
    expect(elements[0]).toBe(before[0]);
  });
});

describe("applyEdit: update", () => {
  function linked(): E[] {
    return scene(
      shape("A", {
        x: 0,
        y: 0,
        width: 100,
        height: 50,
        boundElements: [
          { id: "A-label", type: "text" },
          { id: "L", type: "arrow" },
          { id: "M", type: "arrow" },
        ],
      }),
      text("A-label", { containerId: "A", x: 40, y: 12.5 }),
      shape("B", { x: 300, y: 0, width: 100, height: 50, boundElements: [{ id: "L", type: "arrow" }] }),
      arrow("L", {
        x: 106,
        y: 25,
        points: [
          [0, 0],
          [188, 0],
        ],
        startBinding: { elementId: "A", focus: 0.3, gap: 2 },
        endBinding: { elementId: "B", focus: -0.2, gap: 3 },
      }),
      // A user's bent arrow from A down to a free point.
      arrow("M", {
        x: 50,
        y: 56,
        points: [
          [0, 0],
          [0, 100],
          [200, 100],
        ],
        startBinding: { elementId: "A", focus: 0, gap: 6 },
      }),
      shape("C", { x: 0, y: 400 }),
    );
  }

  it("moves a shape's label with it and re-routes the arrows bound to it", () => {
    const before = linked();
    const { get, result } = run(before, { update: [{ id: "A", y: 200 }] });
    expect(get("A")).toMatchObject({ x: 0, y: 200 });
    expect(get("A-label")).toMatchObject({ x: 40, y: 212.5 });
    // L now runs from A's centre (50, 225) toward B's centre (350, 25).
    const [start, end] = pathOf(get("L"));
    const slope = (y: number, x: number) => (y - 225) / (x - 50);
    expect(slope(start![1], start![0])).toBeCloseTo(-200 / 300);
    expect(slope(end![1], end![0])).toBeCloseTo(-200 / 300);
    expect(get("L").startBinding).toEqual({ elementId: "A", focus: 0, gap: ARROW_GAP });
    expect(get("L").endBinding).toEqual({ elementId: "B", focus: 0, gap: ARROW_GAP });
    // M keeps its inner and free points; its start aims at its second point (50, 156).
    expect(pathOf(get("M"))).toEqual([
      [50, 194],
      [50, 156],
      [250, 156],
    ]);
    expect((get("M").points as number[][])[0]).toEqual([0, 0]);
    expect(get("C")).toBe(before[5]);
    expect(get("B")).toBe(before[2]);
    expect(result.updated).toEqual([{ id: "A", type: "rectangle", bbox: [0, 200, 100, 50] }]);
  });

  it("re-routes a user's arrow whose end is a free point", () => {
    const before = scene(
      shape("A", { x: 0, y: 0, width: 100, height: 100, boundElements: [{ id: "L", type: "arrow" }] }),
      arrow("L", {
        x: 106,
        y: 50,
        points: [
          [0, 0],
          [194, 0],
        ],
        startBinding: { elementId: "A", focus: 0, gap: 6 },
      }),
    );
    const { get } = run(before, { update: [{ id: "A", x: 400, y: 0 }] });
    // The free end stays at (300, 50); the start now leaves A's left side.
    expect(pathOf(get("L"))).toEqual([
      [394, 50],
      [300, 50],
    ]);
  });

  it("resizes a labelled shape with the measured label, growing it to fit", () => {
    const measuredLabel = text("tmp", { text: "a\nb", originalText: "a b", width: 20, height: 50 });
    const measured = new Map([["A", { text: measuredLabel, containerHeight: 80 }]]);
    const { get } = run(linked(), { update: [{ id: "A", width: 40, height: 60 }] }, [], measured);
    expect(get("A")).toMatchObject({ width: 40, height: 80 });
    expect(get("A-label")).toMatchObject({ text: "a\nb", originalText: "a b", width: 20, height: 50, x: 10, y: 15 });
    expect(get("A-label").id).toBe("A-label");
  });

  it("re-centres an existing label on resize when nothing was measured", () => {
    const { get } = run(linked(), { update: [{ id: "A", width: 200, height: 100 }] });
    expect(centreOfBox(get("A-label"))).toEqual({ x: 100, y: 50 });
  });

  it("replaces a text element's content with the measured text", () => {
    const before = scene(text("T", { x: 10, y: 10, textAlign: "left" }));
    const measured = new Map([
      ["T", { text: text("tmp", { text: "hello", originalText: "hello", width: 55, height: 25 }) }],
    ]);
    const { get, result } = run(before, { update: [{ id: "T", text: "hello" }] }, [], measured);
    expect(get("T")).toMatchObject({
      text: "hello",
      originalText: "hello",
      width: 55,
      height: 25,
      x: 10,
      y: 10,
      version: 4,
    });
    expect(result.updated).toEqual([{ id: "T", type: "text", bbox: [10, 10, 55, 25] }]);
  });

  it("replaces an existing label, keeping its id", () => {
    const measured = new Map([
      ["A", { text: text("tmp", { text: "new", originalText: "new", width: 36, height: 25 }), containerHeight: 35 }],
    ]);
    const { get } = run(linked(), { update: [{ id: "A", text: "new" }] }, [], measured);
    expect(get("A-label")).toMatchObject({ text: "new", width: 36, version: 4, containerId: "A" });
    expect(centreOfBox(get("A-label"))).toEqual({ x: 50, y: 25 });
    expect(get("A").height).toBe(50);
  });

  it("adds a label to an unlabelled shape, right above it", () => {
    const before = scene(shape("A", { opacity: 60 }), shape("B"));
    const measured = new Map([
      ["A", { text: text("new-label", { text: "hey", originalText: "hey", width: 30, height: 25 }) }],
    ]);
    const { elements, get } = run(before, { update: [{ id: "A", text: "hey" }] }, [], measured);
    expect(elements.map((e) => e.id)).toEqual(["A", "new-label", "B"]);
    expectIndicesOrdered(elements);
    expect(get("A").boundElements).toEqual([{ id: "new-label", type: "text" }]);
    expect(get("new-label")).toMatchObject({ containerId: "A", opacity: 60, isDeleted: false });
    expect(centreOfBox(get("new-label"))).toEqual({ x: 50, y: 25 });
  });

  it("labels an arrow at its midpoint", () => {
    const before = scene(
      arrow("L", {
        x: 0,
        y: 0,
        points: [
          [0, 0],
          [200, 100],
        ],
      }),
    );
    const measured = new Map([["L", { text: text("lbl", { text: "go", originalText: "go", width: 20, height: 25 }) }]]);
    const { get } = run(before, { update: [{ id: "L", text: "go" }] }, [], measured);
    expect(centreOfBox(get("lbl"))).toEqual({ x: 100, y: 50 });
    expect(get("lbl").angle).toBe(0);
  });

  it('removes a label with text ""', () => {
    const { get, result } = run(linked(), { update: [{ id: "A", text: "" }] });
    expect(get("A-label").isDeleted).toBe(true);
    expect(get("A").boundElements).toEqual([
      { id: "L", type: "arrow" },
      { id: "M", type: "arrow" },
    ]);
    expect(result.deleted).toEqual(["A-label"]);
    expect(result.updated.map((u) => u.id)).toEqual(["A"]);
  });

  it("refuses text it has no measurement for", () => {
    expect(() => run(linked(), { update: [{ id: "A", text: "x" }] })).toThrow(/text of rectangle A/);
  });

  it("styles a shape and its label", () => {
    const { get } = run(linked(), {
      update: [{ id: "A", style: { strokeColor: "#e03131", backgroundColor: "#ffc9c9", fontSize: 28 } }],
    });
    expect(get("A")).toMatchObject({ strokeColor: "#e03131", backgroundColor: "#ffc9c9" });
    expect(get("A").fontSize).toBeUndefined();
    expect(get("A-label")).toMatchObject({ strokeColor: "#e03131", fontSize: 28, backgroundColor: "transparent" });
  });

  it("accepts a proposal without a remembered look: solid, opaque, no longer marked", () => {
    const meta = { napkin: { ...META, proposal: true } };
    const before = scene(
      shape("A", {
        strokeStyle: "dashed",
        opacity: 60,
        customData: meta,
        boundElements: [{ id: "A-label", type: "text" }],
      }),
      text("A-label", { containerId: "A", opacity: 60, customData: meta }),
    );
    const { get } = run(before, { update: [{ id: "A", accept: true }] });
    expect(get("A")).toMatchObject({ strokeStyle: "solid", opacity: 100, customData: { napkin: META } });
    expect(get("A-label")).toMatchObject({ opacity: 100, customData: { napkin: META } });
  });

  it("leaves an element that is not a proposal alone on accept", () => {
    const before = scene(shape("A", { strokeStyle: "dashed", opacity: 50, customData: { napkin: META } }));
    const { get } = run(before, { update: [{ id: "A", accept: true }] });
    expect(get("A")).toBe(before[0]);
  });

  it("ignores resizes of arrows, lines, pen strokes and text", () => {
    const before = scene(
      arrow("L"),
      element("freedraw", "P", {
        points: [
          [0, 0],
          [5, 5],
        ],
      }),
      text("T"),
    );
    const { get, result } = run(before, {
      update: [
        { id: "L", width: 50 },
        { id: "P", width: 300 },
        { id: "T", width: 300, height: 90 },
      ],
    });
    expect(get("L")).toBe(before[0]);
    expect(get("P")).toBe(before[1]);
    expect(get("T")).toBe(before[2]);
    expect(result.updated.map((u) => u.id)).toEqual(["L", "P", "T"]);
  });

  it("reports missing ids and leaves everything else alone", () => {
    const before = linked();
    const { elements, result } = run(before, { update: [{ id: "nope", x: 1 }] });
    expect(result.missing).toEqual(["nope"]);
    expect(result.updated).toEqual([]);
    elements.forEach((e, i) => expect(e).toBe(before[i]));
  });
});

describe("applyEdit: versions and purity", () => {
  it("bumps version, versionNonce and updated once per changed element", () => {
    const before = scene(
      shape("A", { boundElements: [{ id: "A-label", type: "text" }] }),
      text("A-label", { containerId: "A" }),
      shape("B"),
    );
    const measured = new Map([["A", { text: text("tmp", { text: "x", originalText: "x" }) }]]);
    const { get } = run(
      before,
      { update: [{ id: "A", x: 10, style: { strokeColor: "#000" }, text: "x" }] },
      [],
      measured,
    );
    for (const id of ["A", "A-label"]) {
      expect(get(id).version).toBe(4);
      expect(get(id).versionNonce).toBe(Math.floor(0.25 * 2 ** 31));
      expect(get(id).updated).toBe(1000);
    }
    expect(get("B")).toBe(before[2]);
  });

  it("never mutates the scene, the converted elements or the measurements", () => {
    const before = deepFreeze(
      scene(
        shape("A", {
          boundElements: [
            { id: "A-label", type: "text" },
            { id: "L", type: "arrow" },
          ],
        }),
        text("A-label", { containerId: "A" }),
        arrow("L", { x: 106, y: 25, startBinding: { elementId: "A", focus: 0, gap: 6 } }),
        shape("D", { y: 300 }),
      ),
    );
    const created = deepFreeze([
      ...convertedShape("rectangle", "N", { x: 500, y: 0, width: 100, height: 50 }, "n"),
      ...convertedArrow("K", "k"),
    ]);
    const measured = deepFreeze(
      new Map([["A", { text: text("tmp", { text: "y", originalText: "y" }), containerHeight: 70 }]]),
    );
    const copy = structuredClone([before, created]);
    const params: Partial<ApplyParams> = {
      delete: ["D"],
      update: [{ id: "A", x: 20, width: 120, text: "y", accept: true }],
      create: [newShape("N", 500, 0, { label: "n" }), newLink("K", { id: "A" }, { id: "N" }, { label: "k" })],
    };
    expect(() => run(before, params, created, measured)).not.toThrow();
    expect(structuredClone([before, created])).toEqual(copy);
    const { elements } = run(before, params, created, measured);
    expectIndicesOrdered(elements);
  });
});

describe("applyEdit: text anchoring and re-routing", () => {
  const measuredText = (width: number, o: Fields = {}) =>
    new Map([
      ["T", { text: text("tmp", { text: "longer text", originalText: "longer text", width, height: 25, ...o }) }],
    ]);

  it("keeps a centred text's centre and a right-aligned text's right edge", () => {
    const centred = run(
      scene(text("T", { x: 100, width: 40 })),
      { update: [{ id: "T", text: "longer text" }] },
      [],
      measuredText(120),
    );
    expect(centred.get("T")).toMatchObject({ x: 60, width: 120 });
    const right = run(
      scene(text("T", { x: 100, width: 40, textAlign: "right" })),
      { update: [{ id: "T", text: "longer text" }] },
      [],
      measuredText(120),
    );
    expect(right.get("T")).toMatchObject({ x: 20, width: 120 });
  });

  it("keeps the width of text that wraps at a fixed width", () => {
    const before = scene(text("T", { x: 100, width: 80, autoResize: false, textAlign: "left" }));
    const measured = new Map([
      ["T", { text: text("tmp", { text: "longer\ntext", originalText: "longer text", width: 70, height: 50 }) }],
    ]);
    const { get } = run(before, { update: [{ id: "T", text: "longer text" }] }, [], measured);
    expect(get("T")).toMatchObject({
      x: 100,
      width: 80,
      height: 50,
      text: "longer\ntext",
      originalText: "longer text",
    });
  });

  it("re-routes arrows bound to a text element whose text changes size", () => {
    const before = scene(
      text("T", { x: 0, y: 0, width: 20, height: 25, textAlign: "left", boundElements: [{ id: "L", type: "arrow" }] }),
      shape("R", { x: 300, y: 0, width: 100, height: 25, boundElements: [{ id: "L", type: "arrow" }] }),
      arrow("L", {
        x: 26,
        y: 12.5,
        points: [
          [0, 0],
          [268, 0],
        ],
        startBinding: { elementId: "T", focus: 0, gap: 6 },
        endBinding: { elementId: "R", focus: 0, gap: 6 },
      }),
    );
    const { get } = run(before, { update: [{ id: "T", text: "longer text" }] }, [], measuredText(260));
    expect(pathOf(get("L"))).toEqual([
      [266, 12.5],
      [294, 12.5],
    ]);
  });
});

describe("applyEdit: moves", () => {
  it("moves relative to the live position; dx/dy win over x/y", () => {
    const before = scene(shape("A", { x: 10, y: 20 }));
    const { get } = run(before, { update: [{ id: "A", dx: 5, dy: -5, x: 999 }] });
    expect(get("A")).toMatchObject({ x: 15, y: 15 });
  });

  it("moves lines and pen strokes, x/y being their top-left corner", () => {
    const before = scene(
      element("line", "N", {
        x: 0,
        y: 0,
        points: [
          [0, 0],
          [50, -20],
        ],
      }),
      element("freedraw", "P", {
        x: 0,
        y: 0,
        points: [
          [0, 0],
          [5, 5],
        ],
      }),
    );
    const { get } = run(before, {
      update: [
        { id: "N", x: 100, y: 100 },
        { id: "P", dx: 10, dy: 20 },
      ],
    });
    expect(pathOf(get("N"))).toEqual([
      [100, 120],
      [150, 100],
    ]);
    expect(get("P")).toMatchObject({
      x: 10,
      y: 20,
      points: [
        [0, 0],
        [5, 5],
      ],
    });
  });

  it("moves a bound arrow with its label and detaches it from its shapes", () => {
    const before = scene(
      shape("A", { boundElements: [{ id: "L", type: "arrow" }] }),
      arrow("L", {
        x: 106,
        y: 25,
        startBinding: { elementId: "A", focus: 0, gap: 6 },
        boundElements: [{ id: "L-label", type: "text" }],
      }),
      text("L-label", { containerId: "L", x: 146, y: 12.5 }),
    );
    const { get } = run(before, { update: [{ id: "L", dx: 0, dy: 100 }] });
    expect(get("L")).toMatchObject({ x: 106, y: 125, startBinding: null });
    expect(get("L-label")).toMatchObject({ x: 146, y: 112.5 });
    expect(get("A").boundElements).toEqual([]);
  });

  it("moves a frame's children (and their labels) and re-routes arrows bound to them", () => {
    const before = scene(
      shape("F", { type: "frame", x: 0, y: 0, width: 400, height: 300, name: null }),
      shape("C", {
        x: 50,
        y: 50,
        frameId: "F",
        boundElements: [
          { id: "C-label", type: "text" },
          { id: "L", type: "arrow" },
        ],
      }),
      text("C-label", { containerId: "C", x: 90, y: 62.5, frameId: "F" }),
      shape("Out", { x: 600, y: 50, boundElements: [{ id: "L", type: "arrow" }] }),
      arrow("L", {
        x: 156,
        y: 75,
        points: [
          [0, 0],
          [438, 0],
        ],
        startBinding: { elementId: "C", focus: 0, gap: 6 },
        endBinding: { elementId: "Out", focus: 0, gap: 6 },
      }),
    );
    const { get } = run(before, { update: [{ id: "F", dx: 0, dy: 500 }] });
    expect(get("F")).toMatchObject({ x: 0, y: 500 });
    expect(get("C")).toMatchObject({ x: 50, y: 550, frameId: "F" });
    expect(get("C-label")).toMatchObject({ x: 90, y: 562.5 });
    // L now runs from C's centre (100, 575) toward Out's centre (650, 75).
    const [start, end] = pathOf(get("L"));
    expect((start![1] - 575) / (start![0] - 100)).toBeCloseTo(-500 / 550);
    expect((end![1] - 575) / (end![0] - 100)).toBeCloseTo(-500 / 550);
    expect(get("Out")).toMatchObject({ x: 600, y: 50 });
  });

  it("takes an element out of its frame when it is moved outside it", () => {
    const frame = shape("F", { type: "frame", x: 0, y: 0, width: 400, height: 300, name: null });
    const child = shape("C", { x: 50, y: 50, frameId: "F", boundElements: [{ id: "C-label", type: "text" }] });
    const label = text("C-label", { containerId: "C", frameId: "F" });
    const inside = run(scene(frame, child, label), { update: [{ id: "C", x: 300, y: 200 }] });
    expect(inside.get("C").frameId).toBe("F");
    const outside = run(scene(frame, child, label), { update: [{ id: "C", x: 900, y: 900 }] });
    expect(outside.get("C").frameId).toBeNull();
    expect(outside.get("C-label").frameId).toBeNull();
  });

  it("leaves elbow arrows' geometry and bindings alone", () => {
    const elbow = arrow("E", {
      elbowed: true,
      x: 100,
      y: 25,
      points: [
        [0, 0],
        [100, 0],
        [100, 200],
        [200, 200],
      ],
      startBinding: { elementId: "A", focus: 0, gap: 0, fixedPoint: [1, 0.5] },
      endBinding: { elementId: "B", focus: 0, gap: 0, fixedPoint: [0, 0.5] },
    });
    const before = scene(
      shape("A", { boundElements: [{ id: "E", type: "arrow" }] }),
      shape("B", { x: 300, y: 200, boundElements: [{ id: "E", type: "arrow" }] }),
      elbow,
    );
    const { get } = run(before, { update: [{ id: "B", y: 400 }] });
    expect(get("E")).toBe(before[2]);
    // Both shapes moved alike: the elbow arrow moves along, bindings untouched.
    const both = run(before, {
      update: [
        { id: "A", dx: 50, dy: 10 },
        { id: "B", dx: 50, dy: 10 },
      ],
    });
    expect(both.get("E")).toMatchObject({ x: 150, y: 35, points: elbow.points, startBinding: elbow.startBinding });
    // Moved alike but one also resized: left alone.
    const resized = run(before, {
      update: [
        { id: "A", dx: 50 },
        { id: "B", dx: 50, width: 300 },
      ],
    });
    expect(resized.get("E")).toBe(before[2]);
  });

  it("moves an elbow arrow with the frame that holds its shapes, once", () => {
    const before = scene(
      shape("F", { type: "frame", x: -50, y: -50, width: 600, height: 400, name: null }),
      shape("A", { frameId: "F", boundElements: [{ id: "E", type: "arrow" }] }),
      shape("B", { x: 300, y: 200, frameId: "F", boundElements: [{ id: "E", type: "arrow" }] }),
      arrow("E", {
        elbowed: true,
        x: 100,
        y: 25,
        points: [
          [0, 0],
          [200, 200],
        ],
        startBinding: { elementId: "A", focus: 0, gap: 0 },
        endBinding: { elementId: "B", focus: 0, gap: 0 },
      }),
      arrow("E2", {
        elbowed: true,
        frameId: "F",
        x: 100,
        y: 25,
        points: [
          [0, 0],
          [200, 200],
        ],
        startBinding: { elementId: "A", focus: 0, gap: 0 },
        endBinding: { elementId: "B", focus: 0, gap: 0 },
      }),
    );
    const { get } = run(before, { update: [{ id: "F", dx: 100 }] });
    expect(get("E")).toMatchObject({ x: 200, y: 25 });
    expect(get("E2")).toMatchObject({ x: 200, y: 25 });
  });

  it("applies frame moves before their children's, whatever the order", () => {
    const before = scene(
      shape("F", { type: "frame", width: 1000, height: 600, name: null }),
      shape("C", { x: 50, y: 50, frameId: "F" }),
    );
    const childFirst = run(before, {
      update: [
        { id: "C", x: 500, y: 50 },
        { id: "F", dx: 100 },
      ],
    });
    const frameFirst = run(before, {
      update: [
        { id: "F", dx: 100 },
        { id: "C", x: 500, y: 50 },
      ],
    });
    expect(childFirst.get("C").x).toBe(500);
    expect(frameFirst.get("C").x).toBe(500);
    expect(childFirst.result.updated.map((u) => u.id)).toEqual(["C", "F"]);
  });
});

describe("applyEdit: nested and degenerate links", () => {
  const outer = shape("O", { x: 0, y: 0, width: 400, height: 300 });
  const link = (start: LinkEnd, end: LinkEnd) =>
    run(
      scene(outer, shape("I", { x: 150, y: 125, width: 100, height: 50 })),
      { create: [newLink("L", start, end)] },
      convertedArrow("L"),
    );

  it("runs from a centred inner shape straight up to the outer one", () => {
    const { get } = link({ id: "O" }, { id: "I" });
    expect(pathOf(get("L"))).toEqual([
      [200, 6],
      [200, 119],
    ]);
    expect(get("L").startBinding).toMatchObject({ elementId: "O" });
    expect(get("L").endBinding).toMatchObject({ elementId: "I" });
    // And the same the other way round.
    expect(pathOf(link({ id: "I" }, { id: "O" }).get("L"))).toEqual([
      [200, 119],
      [200, 6],
    ]);
  });

  it("runs away from the outer centre for an off-centre inner shape", () => {
    const before = scene(outer, shape("I", { x: 250, y: 125, width: 100, height: 50 }));
    const { get } = run(before, { create: [newLink("L", { id: "O" }, { id: "I" })] }, convertedArrow("L"));
    expect(pathOf(get("L"))).toEqual([
      [394, 150],
      [356, 150],
    ]);
  });

  it("routes between overlapping shapes without pointing backwards", () => {
    const before = scene(
      shape("A", { x: 0, y: 0, width: 100, height: 50 }),
      shape("B", { x: 60, y: 10, width: 100, height: 50 }),
    );
    for (const [from, to] of [
      ["A", "B"],
      ["B", "A"],
    ] as const) {
      const { get } = run(before, { create: [newLink("L", { id: from }, { id: to })] }, convertedArrow("L"));
      const [start, end] = pathOf(get("L"));
      const towards = from === "A" ? 1 : -1; // B's centre is to the right of A's
      expect((end![0] - start![0]) * towards).toBeGreaterThan(0);
    }
  });

  it("gives a shape linked to itself a visible arrow", () => {
    const { get } = link({ id: "I" }, { id: "I" });
    const [start, end] = pathOf(get("L"));
    expect(start).toEqual([256, 150]);
    expect(end).toEqual([200, 119]);
  });

  it("never draws a zero-length arrow to a point on the outline or at the centre", () => {
    for (const point of [
      { x: 200, y: 150 },
      { x: 406, y: 150 },
    ]) {
      const { get } = link({ id: "O" }, point);
      expect(get("L").width + get("L").height).toBeGreaterThan(0);
    }
  });
});

describe("applyEdit: the user is typing", () => {
  function typing(): E[] {
    return scene(
      shape("A", { boundElements: [{ id: "A-label", type: "text" }] }),
      text("A-label", { containerId: "A", x: 40, y: 12.5 }),
      shape("B", { x: 300 }),
    );
  }

  it("leaves the text being edited and its container alone and reports them busy", () => {
    const before = typing();
    const { get, result } = run(
      before,
      {
        delete: ["A"],
        update: [
          { id: "A-label", text: "x" },
          { id: "A", dx: 10 },
          { id: "B", dx: 10 },
        ],
      },
      [],
      new Map(),
      "A-label",
    );
    expect(get("A")).toBe(before[0]);
    expect(get("A-label")).toBe(before[1]);
    expect(get("B").x).toBe(310);
    expect(result.busy).toEqual(["A", "A-label"]);
    expect(result.deleted).toEqual([]);
    expect(result.updated.map((u) => u.id)).toEqual(["B"]);
  });

  it("still binds new arrows to the container, without touching the text", () => {
    const before = typing();
    const { get, result } = run(
      before,
      { create: [newLink("L", { id: "B" }, { id: "A" })] },
      convertedArrow("L"),
      new Map(),
      "A-label",
    );
    expect(get("L").endBinding).toMatchObject({ elementId: "A" });
    expect(get("A").boundElements).toEqual([
      { id: "A-label", type: "text" },
      { id: "L", type: "arrow" },
    ]);
    expect(get("A-label")).toBe(before[1]);
    expect(result.busy).toEqual([]);
  });

  it("does not move the frame that holds the text being edited", () => {
    const before = scene(
      shape("F", { type: "frame", width: 400, height: 300, name: null }),
      shape("A", { frameId: "F", boundElements: [{ id: "A-label", type: "text" }] }),
      text("A-label", { containerId: "A", frameId: "F" }),
      shape("G", { type: "frame", x: 500, width: 400, height: 300, name: null }),
    );
    const { elements, result } = run(
      before,
      {
        update: [
          { id: "F", dx: 100 },
          { id: "F", style: { strokeColor: "#000" } },
          { id: "G", dx: 100 },
        ],
      },
      [],
      new Map(),
      "A-label",
    );
    expect(result.busy).toEqual(["F"]);
    expect(elements.slice(0, 3).every((e, i) => e === before[i])).toBe(true);
    expect(elements[3]!.x).toBe(600);
    // The same check tells the browser whether to keep waiting for the user to finish typing.
    expect(
      blockedIds(before, { create: [], update: [{ id: "G", dx: 1 }], delete: [], toast: "", deadline: 0 }, "A-label"),
    ).toEqual([]);
    expect(blockedIds(before, { create: [], update: [], delete: ["A"], toast: "", deadline: 0 }, "A-label")).toEqual([
      "A",
    ]);
  });

  it("routes a new arrow to the text being edited without binding that end", () => {
    const before = scene(text("T", { x: 0, y: 0, width: 40, height: 25, textAlign: "left" }), shape("R", { x: 300 }));
    const { get } = run(
      before,
      { create: [newLink("L", { id: "R" }, { id: "T" })] },
      convertedArrow("L"),
      new Map(),
      "T",
    );
    expect(get("L").startBinding).toMatchObject({ elementId: "R" });
    expect(get("L").endBinding).toBeNull();
    expect(get("T")).toBe(before[0]);
    expect(pathOf(get("L"))[1]![0]).toBeCloseTo(46);
  });
});
