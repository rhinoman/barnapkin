// Scene-space geometry helpers for reading boards on the server.
// Free of DOM and Excalidraw runtime imports; BoardElement is a type only.
import type { BoardElement } from "./protocol.js";

export interface BBox {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface Point {
  x: number;
  y: number;
}

/** The few fields of an element that geometry needs, read without per-type narrowing. */
interface Shaped {
  x: number;
  y: number;
  width: number;
  height: number;
  angle?: number;
  points?: readonly (readonly [number, number])[];
}

function shaped(e: BoardElement): Shaped {
  return e as unknown as Shaped;
}

/** Absolute scene bounds of the unrotated element (points-based for linear/freedraw). */
function baseBBox(e: Shaped): BBox {
  const pts = e.points;
  if (pts && pts.length > 0) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [px, py] of pts) {
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    return { x: e.x + minX, y: e.y + minY, width: maxX - minX, height: maxY - minY };
  }
  return { x: e.x, y: e.y, width: e.width, height: e.height };
}

/** Rotation pivot: centre of the unrotated bounds (for linear elements, of the points). */
function pivotOf(b: BBox): Point {
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

/**
 * Axis-aligned scene bounding box. Linear/freedraw: from x,y + points. Rotated
 * elements (angle != 0): bounds of the rotated corners about the element centre.
 */
export function elementBBox(e: BoardElement): BBox {
  const s = shaped(e);
  const b = baseBBox(s);
  const angle = s.angle ?? 0;
  if (!angle) return b;
  // Excalidraw rotates about the centre of x,y,width,height; for linear elements
  // that box is what `width`/`height` describe, so use it for the pivot.
  const { x: cx, y: cy } = pivotOf(b);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [px, py] of [
    [b.x, b.y],
    [b.x + b.width, b.y],
    [b.x, b.y + b.height],
    [b.x + b.width, b.y + b.height],
  ] as const) {
    const dx = px - cx;
    const dy = py - cy;
    xs.push(cx + dx * cos - dy * sin);
    ys.push(cy + dx * sin + dy * cos);
  }
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
}

export function intersects(a: BBox, b: BBox): boolean {
  return (
    a.x <= b.x + b.width && b.x <= a.x + a.width && a.y <= b.y + b.height && b.y <= a.y + a.height
  );
}

export function containsBox(outer: BBox, inner: BBox): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

/** Euclidean distance from a point to a box; 0 if inside. */
export function distanceToBox(p: Point, b: BBox): number {
  const dx = Math.max(b.x - p.x, 0, p.x - (b.x + b.width));
  const dy = Math.max(b.y - p.y, 0, p.y - (b.y + b.height));
  return Math.hypot(dx, dy);
}

export function unionBBox(boxes: readonly BBox[]): BBox | null {
  if (boxes.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const b of boxes) {
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.width);
    maxY = Math.max(maxY, b.y + b.height);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * Absolute scene coords of a linear/freedraw element's points, rotated by the
 * element's angle about the same pivot elementBBox uses.
 */
export function absolutePoints(e: BoardElement): [number, number][] {
  const s = shaped(e);
  const pts = s.points ?? [];
  const abs = pts.map((p): [number, number] => [s.x + p[0], s.y + p[1]]);
  const angle = s.angle ?? 0;
  if (!angle || abs.length === 0) return abs;
  const { x: cx, y: cy } = pivotOf(baseBBox(s));
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return abs.map(([px, py]) => [
    cx + (px - cx) * cos - (py - cy) * sin,
    cy + (px - cx) * sin + (py - cy) * cos,
  ]);
}

/** Scene coords of a linear/freedraw element's first and last point. */
export function endpoints(e: BoardElement): { start: Point; end: Point } | null {
  const pts = absolutePoints(e);
  const first = pts[0];
  const last = pts[pts.length - 1];
  if (!first || !last) return null;
  return { start: { x: first[0], y: first[1] }, end: { x: last[0], y: last[1] } };
}

/** True if the path's ends meet (within 10% of the bbox diagonal): a loop. */
export function isClosedPath(abs: readonly (readonly [number, number])[], box: BBox): boolean {
  const first = abs[0];
  const last = abs[abs.length - 1];
  if (!first || !last) return false;
  return Math.hypot(first[0] - last[0], first[1] - last[1]) <= 0.1 * Math.hypot(box.width, box.height);
}

/** A closed line (Excalidraw `polygon: true`, or a ≥3-point line whose ends meet): a shape, not an edge. */
export function isClosedLine(e: BoardElement): boolean {
  if (e.type !== "line") return false;
  if ((e as unknown as { polygon?: boolean }).polygon === true) return true;
  const abs = absolutePoints(e);
  return abs.length >= 3 && isClosedPath(abs, elementBBox(e));
}

/**
 * Distance from p to the box outline: inside, to the nearest edge; outside,
 * distanceToBox. Ranks "which shape is this point at the edge of" correctly
 * when shapes are nested.
 */
export function distanceToOutline(p: Point, b: BBox): number {
  const d = distanceToBox(p, b);
  if (d > 0) return d;
  return Math.min(p.x - b.x, b.x + b.width - p.x, p.y - b.y, b.y + b.height - p.y);
}

type Seg = readonly [Point, Point];

function cross(o: Point, a: Point, b: Point): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

function segmentsCross(s: Seg, t: Seg): boolean {
  const d1 = cross(t[0], t[1], s[0]);
  const d2 = cross(t[0], t[1], s[1]);
  const d3 = cross(s[0], s[1], t[0]);
  const d4 = cross(s[0], s[1], t[1]);
  return d1 * d2 <= 0 && d3 * d4 <= 0 && !(d1 === 0 && d2 === 0 && d3 === 0 && d4 === 0);
}

function distanceToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Distance from a box to a polyline (0 if they touch). A single point counts as a degenerate segment. */
export function distanceBoxToPolyline(b: BBox, pts: readonly (readonly [number, number])[]): number {
  const corners: Point[] = [
    { x: b.x, y: b.y },
    { x: b.x + b.width, y: b.y },
    { x: b.x + b.width, y: b.y + b.height },
    { x: b.x, y: b.y + b.height },
  ];
  const edges: Seg[] = corners.map((c, i) => [c, corners[(i + 1) % 4]!]);
  let best = Infinity;
  for (let i = 0; i < Math.max(1, pts.length - 1); i++) {
    const p = pts[i];
    const q = pts[i + 1] ?? p;
    if (!p || !q) continue;
    const a = { x: p[0], y: p[1] };
    const c = { x: q[0], y: q[1] };
    if (edges.some((ed) => segmentsCross([a, c], ed))) return 0;
    best = Math.min(
      best,
      distanceToBox(a, b),
      distanceToBox(c, b),
      ...corners.map((k) => distanceToSegment(k, a, c)),
    );
  }
  return best;
}

/** [x, y, w, h] rounded to integers, for compact output. */
export function roundBBox(b: BBox): [number, number, number, number] {
  return [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)];
}

/** Centre of an element (rotation keeps it in place). */
export function centreOf(e: BoardElement): Point {
  const b = elementBBox(e);
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

/**
 * Where a ray from the element's centre toward `toward` crosses its outline:
 * exact for rectangles, ellipses and diamonds (rotation included), the
 * bounding box for anything else. `toward` may lie inside the element; the
 * centre itself is returned when `toward` is the centre.
 */
export function outlinePoint(e: BoardElement, toward: Point): Point {
  const s = shaped(e);
  const linear = s.points !== undefined;
  const box = linear ? elementBBox(e) : { x: s.x, y: s.y, width: s.width, height: s.height };
  const angle = linear ? 0 : (s.angle ?? 0);
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  // Work in the element's own (unrotated) frame, centred on the origin.
  const [dx, dy] = rotate(toward.x - cx, toward.y - cy, -angle);
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const rx = ratio(dx, box.width / 2);
  const ry = ratio(dy, box.height / 2);
  // How far along (dx, dy) the outline is: 1 / its "radius" in that direction.
  const scale = e.type === "ellipse" ? Math.hypot(rx, ry) : e.type === "diamond" ? rx + ry : Math.max(rx, ry);
  const [ox, oy] = rotate(dx / scale, dy / scale, angle);
  return { x: cx + ox, y: cy + oy };
}

/** |d| / half, where a zero-size side makes any movement along it infinite. */
function ratio(d: number, half: number): number {
  return d === 0 ? 0 : Math.abs(d) / half;
}

function rotate(x: number, y: number, angle: number): [number, number] {
  if (!angle) return [x, y];
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return [x * cos - y * sin, x * sin + y * cos];
}

/** Whether p lies inside (or on) the element's outline, as outlinePoint draws it. */
export function insideOutline(e: BoardElement, p: Point): boolean {
  const c = centreOf(e);
  const edge = outlinePoint(e, p);
  return Math.hypot(p.x - c.x, p.y - c.y) <= Math.hypot(edge.x - c.x, edge.y - c.y);
}
