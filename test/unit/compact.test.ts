import { describe, expect, it } from "vitest";
import { compactElements } from "../../src/shared/compact.js";
import type { BoardElement } from "../../src/shared/protocol.js";
import { simplifyPoints } from "../../src/shared/simplify.js";

const mk = (o: Record<string, unknown>): BoardElement =>
  ({
    id: "a",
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

describe("simplifyPoints", () => {
  it("keeps the corners of an L-shaped polyline and drops collinear points", () => {
    const pts: [number, number][] = [
      [0, 0],
      [5, 0],
      [10, 0],
      [10, 5],
      [10, 10],
    ];
    expect(simplifyPoints(pts, 0.5)).toEqual([
      [0, 0],
      [10, 0],
      [10, 10],
    ]);
  });
  it("passes through 2-point lines", () => {
    expect(
      simplifyPoints(
        [
          [0, 0],
          [3, 4],
        ],
        1,
      ),
    ).toEqual([
      [0, 0],
      [3, 4],
    ]);
  });
});

describe("compactElements", () => {
  it("skips deleted elements and reports author, dashed, label and boundArrows", () => {
    const out = compactElements([
      mk({
        id: "r",
        customData: { napkin: { author: "agent" } },
        strokeStyle: "dashed",
        boundElements: [
          { id: "t", type: "text" },
          { id: "ar", type: "arrow" },
        ],
      }),
      mk({ id: "t", type: "text", text: "Hello", containerId: "r" }),
      mk({ id: "gone", isDeleted: true }),
    ]);
    expect(out.map((e) => e.id)).toEqual(["r", "t"]);
    expect(out[0]).toMatchObject({
      author: "agent",
      dashed: true,
      label: "Hello",
      boundArrows: ["ar"],
      bbox: [0, 0, 100, 50],
    });
    expect(out[1]).toMatchObject({ author: "user", text: "Hello", containerId: "r" });
    expect(out[1]!.dashed).toBeUndefined();
  });

  it("reports arrow bindings", () => {
    const [a] = compactElements([
      mk({
        id: "ar",
        type: "arrow",
        points: [
          [0, 0],
          [50, 0],
        ],
        startBinding: { elementId: "x" },
        endBinding: { elementId: "y" },
      }),
    ]);
    expect(a).toMatchObject({ start: "x", end: "y" });
  });

  const stroke = (pts: [number, number][]) => mk({ id: "f", type: "freedraw", x: 10, y: 10, points: pts });

  it("honours point detail modes", () => {
    const pts: [number, number][] = [];
    for (let i = 0; i <= 200; i++) pts.push([i, i % 2 ? 3 : 0]);
    const full = compactElements([stroke(pts)], { points: "full" })[0]!;
    expect(full.points).toHaveLength(201);
    expect(full.points![0]).toEqual([10, 10]);
    expect(compactElements([stroke(pts)], { points: "none" })[0]!.points).toBeUndefined();
    const capped = compactElements([stroke(pts)], { points: "simplified", maxPoints: 20 })[0]!;
    expect(capped.points).toHaveLength(20);
    expect(capped.points![0]).toEqual([10, 10]);
    // The last point is (200, 0), offset by the element's position.
    expect(capped.points![19]).toEqual([210, 10]);
  });

  it("flags closed freedraw loops", () => {
    const loop = compactElements([
      stroke([
        [0, 0],
        [100, 0],
        [100, 100],
        [0, 100],
        [2, 3],
      ]),
    ])[0]!;
    expect(loop.isClosed).toBe(true);
    const open = compactElements([
      stroke([
        [0, 0],
        [100, 0],
        [100, 100],
      ]),
    ])[0]!;
    expect(open.isClosed).toBe(false);
    expect(compactElements([mk({})])[0]!.isClosed).toBeUndefined();
  });

  it("auto mode: simplified points for lines/arrows, none for freedraw", () => {
    const out = compactElements(
      [
        mk({
          id: "ar",
          type: "arrow",
          points: [
            [0, 0],
            [50, 0],
            [100, 0],
          ],
        }),
        mk({
          id: "f",
          type: "freedraw",
          points: [
            [0, 0],
            [5, 5],
            [9, 1],
          ],
        }),
      ],
      { points: "auto" },
    );
    expect(out[0]!.points).toEqual([
      [0, 0],
      [100, 0],
    ]);
    expect(out[1]!.points).toBeUndefined();
    expect(out[1]!.isClosed).toBeDefined();
  });

  it("applies rotation to points and reports isClosed for lines", () => {
    const [ar] = compactElements([
      mk({
        id: "ar",
        type: "arrow",
        x: 0,
        y: 0,
        angle: Math.PI,
        points: [
          [0, 0],
          [100, 0],
        ],
      }),
    ]);
    expect(ar!.points).toEqual([
      [100, 0],
      [0, 0],
    ]);
    const els = compactElements([
      mk({
        id: "l1",
        type: "line",
        points: [
          [0, 0],
          [100, 0],
          [100, 100],
          [0, 0],
        ],
      }),
      mk({
        id: "l2",
        type: "line",
        points: [
          [0, 0],
          [100, 0],
          [100, 100],
        ],
      }),
      mk({
        id: "l3",
        type: "line",
        polygon: true,
        points: [
          [0, 0],
          [100, 0],
          [100, 100],
        ],
      }),
    ]);
    expect(els.map((e) => e.isClosed)).toEqual([true, false, true]);
  });
});
