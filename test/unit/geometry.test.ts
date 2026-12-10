import { describe, expect, it } from "vitest";
import {
  containsBox,
  distanceToBox,
  elementBBox,
  absolutePoints,
  distanceBoxToPolyline,
  distanceToOutline,
  endpoints,
  isClosedLine,
  intersects,
  roundBBox,
  unionBBox,
} from "../../src/shared/geometry.js";
import type { BoardElement } from "../../src/shared/protocol.js";

const mk = (o: Record<string, unknown>): BoardElement =>
  ({ id: "a", type: "rectangle", x: 0, y: 0, width: 10, height: 10, angle: 0, ...o }) as unknown as BoardElement;

describe("elementBBox", () => {
  it("uses x,y,width,height for plain shapes", () => {
    expect(elementBBox(mk({ x: 5, y: 6, width: 20, height: 30 }))).toEqual({ x: 5, y: 6, width: 20, height: 30 });
  });

  it("bounds the rotated corners about the centre", () => {
    const b = elementBBox(mk({ x: 0, y: 0, width: 100, height: 20, angle: Math.PI / 2 }));
    expect(b.x).toBeCloseTo(40);
    expect(b.y).toBeCloseTo(-40);
    expect(b.width).toBeCloseTo(20);
    expect(b.height).toBeCloseTo(100);
  });

  it("derives linear bounds from points, including negative offsets", () => {
    const b = elementBBox(
      mk({
        type: "arrow",
        x: 100,
        y: 100,
        points: [
          [0, 0],
          [50, -20],
          [80, 30],
        ],
      }),
    );
    expect(b).toEqual({ x: 100, y: 80, width: 80, height: 50 });
  });

  it("derives freedraw bounds from points", () => {
    const b = elementBBox(
      mk({
        type: "freedraw",
        x: 10,
        y: 10,
        points: [
          [0, 0],
          [5, 7],
        ],
      }),
    );
    expect(b).toEqual({ x: 10, y: 10, width: 5, height: 7 });
  });
});

describe("endpoints", () => {
  it("returns absolute first and last points", () => {
    const e = mk({
      type: "arrow",
      x: 10,
      y: 20,
      points: [
        [0, 0],
        [5, 5],
        [30, 40],
      ],
    });
    expect(endpoints(e)).toEqual({ start: { x: 10, y: 20 }, end: { x: 40, y: 60 } });
  });
  it("is null for non-linear elements", () => {
    expect(endpoints(mk({}))).toBeNull();
  });
});

describe("box predicates", () => {
  const a = { x: 0, y: 0, width: 10, height: 10 };
  it("intersects", () => {
    expect(intersects(a, { x: 5, y: 5, width: 10, height: 10 })).toBe(true);
    expect(intersects(a, { x: 11, y: 0, width: 5, height: 5 })).toBe(false);
  });
  it("containsBox", () => {
    expect(containsBox(a, { x: 1, y: 1, width: 2, height: 2 })).toBe(true);
    expect(containsBox(a, { x: 5, y: 5, width: 10, height: 2 })).toBe(false);
  });
  it("distanceToBox", () => {
    expect(distanceToBox({ x: 5, y: 5 }, a)).toBe(0);
    expect(distanceToBox({ x: 13, y: 5 }, a)).toBe(3);
    expect(distanceToBox({ x: 13, y: 14 }, a)).toBe(5);
  });
  it("unionBBox", () => {
    expect(unionBBox([])).toBeNull();
    expect(unionBBox([a, { x: 20, y: -5, width: 5, height: 5 }])).toEqual({ x: 0, y: -5, width: 25, height: 15 });
  });
  it("roundBBox", () => {
    expect(roundBBox({ x: 1.4, y: 1.6, width: 2.5, height: 3.2 })).toEqual([1, 2, 3, 3]);
  });
});

describe("rotated linear elements", () => {
  it("rotates endpoints about the centre of the points' bounds", () => {
    const e = mk({
      type: "arrow",
      x: 0,
      y: 0,
      angle: Math.PI,
      points: [
        [0, 0],
        [100, 0],
      ],
    });
    const { start, end } = endpoints(e)!;
    expect(start.x).toBeCloseTo(100);
    expect(end.x).toBeCloseTo(0);
    expect(start.y).toBeCloseTo(0);
  });
  it("makes a rotated horizontal line vertical, matching its bbox", () => {
    const e = mk({
      type: "line",
      x: 0,
      y: 0,
      angle: Math.PI / 2,
      points: [
        [0, 0],
        [100, 0],
      ],
    });
    const pts = absolutePoints(e);
    expect(pts[0]![0]).toBeCloseTo(pts[1]![0]);
    expect(Math.abs(pts[0]![1] - pts[1]![1])).toBeCloseTo(100);
    expect(elementBBox(e).height).toBeCloseTo(100);
  });
});

describe("outline and polyline distances", () => {
  const b = { x: 0, y: 0, width: 100, height: 100 };
  it("distanceToOutline measures inside points to the nearest edge", () => {
    expect(distanceToOutline({ x: 50, y: 10 }, b)).toBe(10);
    expect(distanceToOutline({ x: 110, y: 50 }, b)).toBe(10);
  });
  it("distanceBoxToPolyline handles crossings and bends", () => {
    expect(
      distanceBoxToPolyline(b, [
        [-50, 50],
        [150, 50],
      ]),
    ).toBe(0);
    expect(
      distanceBoxToPolyline(b, [
        [200, 0],
        [200, 300],
        [150, 300],
      ]),
    ).toBe(100);
    expect(
      distanceBoxToPolyline(b, [
        [110, -50],
        [110, 150],
      ]),
    ).toBe(10);
  });
});

describe("isClosedLine", () => {
  it("detects polygon flag and coinciding ends, not open or 2-point lines", () => {
    const line = (o: Record<string, unknown>) => mk({ type: "line", width: 100, height: 100, ...o });
    expect(
      isClosedLine(
        line({
          polygon: true,
          points: [
            [0, 0],
            [10, 0],
            [10, 10],
          ],
        }),
      ),
    ).toBe(true);
    expect(
      isClosedLine(
        line({
          points: [
            [0, 0],
            [100, 0],
            [100, 100],
            [3, 2],
          ],
        }),
      ),
    ).toBe(true);
    expect(
      isClosedLine(
        line({
          points: [
            [0, 0],
            [100, 0],
            [100, 100],
          ],
        }),
      ),
    ).toBe(false);
    expect(
      isClosedLine(
        line({
          points: [
            [0, 0],
            [0, 0],
          ],
        }),
      ),
    ).toBe(false);
    expect(
      isClosedLine(
        mk({
          type: "arrow",
          points: [
            [0, 0],
            [5, 5],
            [0, 0],
          ],
        }),
      ),
    ).toBe(false);
  });
});
