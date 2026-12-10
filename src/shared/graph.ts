// Turns a drawn diagram (shapes + arrows + text) into a node/edge graph and Mermaid text,
// so an agent can use a hand-drawn board as planning input.
import { authorOf } from "./compact.js";
import {
  absolutePoints,
  distanceBoxToPolyline,
  distanceToBox,
  containsBox,
  distanceToOutline,
  elementBBox,
  isClosedLine,
  roundBBox,
} from "./geometry.js";
import type { BBox, Point } from "./geometry.js";
import type { BoardElement } from "./protocol.js";

export type NodeShape = "rectangle" | "ellipse" | "diamond" | "text" | "image" | "frame" | "polygon";
export interface GraphNode {
  id: string;
  label: string | null;
  shape: NodeShape;
  bbox: [number, number, number, number];
  author: "user" | "agent";
}
export type EdgeDirection = "forward" | "backward" | "both" | "none";
export interface GraphEdge {
  id: string;
  from: string | null;
  to: string | null;
  label: string | null;
  direction: EdgeDirection;
  dashed: boolean;
  inferred: boolean;
}
/** Free text that is not part of the diagram structure (titles, annotations). */
export interface GraphNote {
  id: string;
  text: string;
  bbox: [number, number, number, number];
}
export interface DiagramGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  notes: GraphNote[];
  warnings: string[];
}

/** Max distance (scene px) from an arrow end to a node for an unbound end to snap to it. */
const SNAP_DISTANCE = 24;
/** Max distance from an arrow's midpoint to an unbound text for it to count as the label. */
const LABEL_DISTANCE = 30;

const SHAPE_TYPES: ReadonlySet<string> = new Set(["rectangle", "ellipse", "diamond", "image", "frame"]);

interface Loose {
  id: string;
  type: string;
  isDeleted?: boolean;
  text?: string;
  name?: string | null;
  containerId?: string | null;
  startBinding?: { elementId: string } | null;
  endBinding?: { elementId: string } | null;
  startArrowhead?: string | null;
  endArrowhead?: string | null;
  strokeStyle?: string;
  boundElements?: readonly { id: string; type: string }[] | null;
}

interface Item {
  el: Loose;
  box: BBox;
  area: number;
}

const centre = (b: BBox): Point => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
const inside = (p: Point, b: BBox): boolean => distanceToBox(p, b) === 0;

/**
 * Nearest item whose outline is within maxDist of p; ties go to the smallest
 * area. Outline (not box) distance keeps a big enclosing shape from beating the
 * real target just because the point is inside it.
 */
function nearest(p: Point, items: readonly Item[], maxDist: number): Item | null {
  let best: Item | null = null;
  let bestD = Infinity;
  for (const it of items) {
    const d = distanceToOutline(p, it.box);
    if (d > maxDist) continue;
    if (d < bestD || (d === bestD && best && it.area < best.area)) {
      best = it;
      bestD = d;
    }
  }
  return best;
}

/** Smallest-area item whose box contains p. */
function smallestContaining(p: Point, items: readonly Item[]): Item | null {
  let best: Item | null = null;
  for (const it of items) if (inside(p, it.box) && (!best || it.area < best.area)) best = it;
  return best;
}

export function extractGraph(elements: readonly BoardElement[]): DiagramGraph {
  const live = elements.filter((e) => !e.isDeleted);
  const items: Item[] = live.map((e) => {
    const box = elementBBox(e);
    return { el: e as unknown as Loose, box, area: box.width * box.height };
  });
  const byId = new Map(items.map((i) => [i.el.id, i]));
  const isPolygon = (i: Item): boolean => isClosedLine(i.el as unknown as BoardElement);
  const shapes = items.filter((i) => SHAPE_TYPES.has(i.el.type) || isPolygon(i));
  // Frames are containers of other things, so they never absorb text as their label.
  const textHosts = shapes.filter((i) => i.el.type !== "frame");
  const texts = items.filter((i) => i.el.type === "text");
  const arrows = items.filter(
    (i) =>
      (i.el.type === "arrow" || i.el.type === "line") &&
      !isPolygon(i) &&
      absolutePoints(i.el as unknown as BoardElement).length > 0,
  );
  const paths = new Map(arrows.map((a) => [a.el.id, absolutePoints(a.el as unknown as BoardElement)]));
  const freedrawCount = items.filter((i) => i.el.type === "freedraw").length;

  // Text bound to a container (shape or arrow), collected by container id.
  const boundTextOf = new Map<string, string[]>();
  const addBound = (cid: string, t: string): void => {
    const list = boundTextOf.get(cid) ?? [];
    list.push(t);
    boundTextOf.set(cid, list);
  };
  for (const t of texts) if (t.el.containerId) addBound(t.el.containerId, t.el.text ?? "");
  for (const it of items) {
    for (const b of it.el.boundElements ?? []) {
      const t = b.type === "text" ? byId.get(b.id) : undefined;
      if (t && t.el.containerId !== it.el.id) addBound(it.el.id, t.el.text ?? "");
    }
  }

  // Unbound texts sit in the smallest non-frame shape containing their centre;
  // texts in no shape are "strays" (edge ends, edge labels, or notes).
  const hostOf = new Map<string, Item>();
  const strayTexts: Item[] = [];
  for (const t of texts) {
    if (t.el.containerId) continue;
    const host = smallestContaining(centre(t.box), textHosts);
    if (host) hostOf.set(t.el.id, host);
    else strayTexts.push(t);
  }

  const byTopDown = (list: readonly Item[]): string =>
    [...list]
      .sort((a, b) => a.box.y - b.box.y)
      .map((t) => t.el.text ?? "")
      .join("\n");

  // Endpoint resolution. Bindings win (a binding to a text that is some shape's
  // label means that shape); otherwise snap to the nearest shape outline within
  // range, else the smallest shape the point is inside (an end deep in a shape),
  // else a stray text. Frames are never snapped to: they enclose everything.
  const poolIds = new Set([...shapes, ...strayTexts].map((p) => p.el.id));
  const snapShapes = shapes.filter((s) => s.el.type !== "frame");
  const resolve = (bindingId: string | undefined, p: Point): { id: string | null; inferred: boolean } => {
    if (bindingId) {
      if (poolIds.has(bindingId)) return { id: bindingId, inferred: false };
      const absorbed = hostOf.get(bindingId)?.el.id ?? byId.get(bindingId)?.el.containerId;
      if (absorbed && poolIds.has(absorbed)) return { id: absorbed, inferred: false };
    }
    const hit =
      nearest(p, snapShapes, SNAP_DISTANCE) ??
      smallestContaining(p, snapShapes) ??
      nearest(p, strayTexts, SNAP_DISTANCE);
    return hit ? { id: hit.el.id, inferred: true } : { id: null, inferred: false };
  };
  const isText = (id: string | null): boolean => !!id && byId.get(id)?.el.type === "text";

  interface Resolved {
    a: Item;
    from: { id: string | null; inferred: boolean };
    to: { id: string | null; inferred: boolean };
  }
  const resolved: Resolved[] = arrows.map((a) => {
    const pts = paths.get(a.el.id)!;
    const first = pts[0]!;
    const last = pts[pts.length - 1]!;
    const from = resolve(a.el.startBinding?.elementId, { x: first[0], y: first[1] });
    const to = resolve(a.el.endBinding?.elementId, { x: last[0], y: last[1] });
    // Both ends landing on one inferred text is a stroke over that text (an
    // underline), not a connection.
    if (from.id && from.id === to.id && from.inferred && to.inferred && isText(from.id)) {
      from.id = null;
      to.id = null;
    }
    return { a, from, to };
  });
  // A plain line with at most one resolved end is decoration (divider, underline).
  const edgeItems = resolved.filter((r) => r.a.el.type === "arrow" || (r.from.id ? 1 : 0) + (r.to.id ? 1 : 0) === 2);

  const usedTexts = new Set<string>();
  const warnings: string[] = [];
  const edges: GraphEdge[] = edgeItems.map(({ a, from, to }) => {
    const isArrow = a.el.type === "arrow";
    const hasStart = isArrow && !!a.el.startArrowhead;
    const hasEnd = isArrow && !!a.el.endArrowhead;
    for (const r of [from, to]) if (r.id && isText(r.id)) usedTexts.add(r.id);
    if (!from.id) warnings.push(`${a.el.type} ${a.el.id} has no node at its start`);
    if (!to.id) warnings.push(`${a.el.type} ${a.el.id} has no node at its end`);
    return {
      id: a.el.id,
      from: from.id,
      to: to.id,
      label: null,
      direction: hasStart && hasEnd ? "both" : hasEnd ? "forward" : hasStart ? "backward" : "none",
      dashed: (a.el.strokeStyle ?? "solid") !== "solid",
      inferred: from.inferred || to.inferred,
    };
  });

  // Edge labels: bound text, plus each candidate text goes to its single nearest
  // edge within range (distance to the whole polyline, so labels at the bend of
  // an elbow arrow count). Candidates are stray texts and texts inside a
  // container (a shape holding other nodes or edges); a leaf shape keeps the
  // text inside it as its own label. Unclaimed stray texts become notes.
  // One arrow end inside a box is ordinary (pen arrows overshoot into their
  // target), so only a whole edge inside makes a shape a container.
  const isContainer = (s: Item): boolean =>
    textHosts.some((o) => o !== s && o.area < s.area && containsBox(s.box, o.box)) ||
    edgeItems.some(({ a }) => {
      const p = paths.get(a.el.id)!;
      return [p[0]!, p[p.length - 1]!].every((q) => inside({ x: q[0], y: q[1] }, s.box));
    });
  const containerHost = new Map<string, boolean>();
  const hostIsContainer = (h: Item): boolean => {
    let v = containerHost.get(h.el.id);
    if (v === undefined) containerHost.set(h.el.id, (v = isContainer(h)));
    return v;
  };
  const candidates = [
    ...strayTexts.filter((t) => !usedTexts.has(t.el.id)),
    ...texts.filter((t) => {
      const h = hostOf.get(t.el.id);
      return h && hostIsContainer(h);
    }),
  ];
  const labelTexts = new Map<string, Item[]>();
  const insideText = new Map<string, Item[]>();
  const notes: GraphNote[] = [];
  for (const t of candidates) {
    let bestEdge: string | null = null;
    let bestD = LABEL_DISTANCE;
    for (const { a } of edgeItems) {
      const d = distanceBoxToPolyline(t.box, paths.get(a.el.id)!);
      if (d < bestD) {
        bestEdge = a.el.id;
        bestD = d;
      }
    }
    const host = hostOf.get(t.el.id);
    if (bestEdge) labelTexts.set(bestEdge, [...(labelTexts.get(bestEdge) ?? []), t]);
    else if (host) insideText.set(host.el.id, [...(insideText.get(host.el.id) ?? []), t]);
    else notes.push({ id: t.el.id, text: t.el.text ?? "", bbox: roundBBox(t.box) });
  }
  for (const [tid, host] of hostOf) {
    if (!hostIsContainer(host)) insideText.set(host.el.id, [...(insideText.get(host.el.id) ?? []), byId.get(tid)!]);
  }
  for (const e of edges) {
    const parts = [...(boundTextOf.get(e.id) ?? [])];
    const loose = labelTexts.get(e.id);
    if (loose) parts.push(byTopDown(loose));
    e.label = parts.length > 0 ? parts.join("\n") : null;
  }

  const labelOfShape = (s: Item): string | null => {
    if (s.el.type === "frame") return s.el.name ?? null;
    const bound = boundTextOf.get(s.el.id);
    if (bound && bound.length > 0) return bound.join("\n");
    const loose = insideText.get(s.el.id);
    return loose && loose.length > 0 ? byTopDown(loose) : null;
  };

  const nodes: GraphNode[] = [...shapes, ...strayTexts.filter((t) => usedTexts.has(t.el.id))]
    .sort((a, b) => items.indexOf(a) - items.indexOf(b))
    .map((p) => ({
      id: p.el.id,
      label: p.el.type === "text" ? (p.el.text ?? null) : labelOfShape(p),
      shape: (p.el.type === "line" ? "polygon" : p.el.type) as NodeShape,
      bbox: roundBBox(p.box),
      author: authorOf(p.el as unknown as BoardElement),
    }));

  if (freedrawCount > 0) {
    const hasShapes = nodes.some((n) => n.shape !== "text");
    warnings.push(
      hasShapes
        ? `${freedrawCount} freehand strokes were ignored`
        : "The board has only freehand strokes, so there is no graph to extract yet; use get_snapshot to see the drawing.",
    );
  }
  return { nodes, edges, notes, warnings };
}

export interface MermaidOptions {
  direction?: "LR" | "TD";
}

const esc = (s: string): string => `"${s.replace(/"/g, "#quot;").replace(/\r?\n/g, "<br/>")}"`;

function autoDirection(graph: DiagramGraph): "LR" | "TD" {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  let horizontal = 0;
  let total = 0;
  for (const e of graph.edges) {
    const a = e.from ? byId.get(e.from) : undefined;
    const b = e.to ? byId.get(e.to) : undefined;
    if (!a || !b) continue;
    const dx = Math.abs(a.bbox[0] + a.bbox[2] / 2 - (b.bbox[0] + b.bbox[2] / 2));
    const dy = Math.abs(a.bbox[1] + a.bbox[3] / 2 - (b.bbox[1] + b.bbox[3] / 2));
    total++;
    if (dx > dy) horizontal++;
  }
  return total > 0 && horizontal * 2 > total ? "LR" : "TD";
}

export function toMermaid(graph: DiagramGraph, options: MermaidOptions = {}): string {
  const lines = [`flowchart ${options.direction ?? autoDirection(graph)}`];
  const ref = new Map<string, string>();
  graph.nodes.forEach((n, i) => {
    const id = `n${i + 1}`;
    ref.set(n.id, id);
    const label = esc(n.label ?? n.id.slice(0, 6));
    const decl: Record<NodeShape, string> = {
      rectangle: `${id}[${label}]`,
      frame: `${id}[${label}]`,
      polygon: `${id}[${label}]`,
      ellipse: `${id}([${label}])`,
      diamond: `${id}{${label}}`,
      text: `${id}>${label}]`,
      image: `${id}[/${label}/]`,
    };
    lines.push(`  ${decl[n.shape]}`);
  });
  for (const e of graph.edges) {
    const from = e.from ? ref.get(e.from) : undefined;
    const to = e.to ? ref.get(e.to) : undefined;
    if (!from || !to) continue;
    const [a, b] = e.direction === "backward" ? [to, from] : [from, to];
    const arrow =
      e.direction === "both"
        ? e.dashed
          ? "<-.->"
          : "<-->"
        : e.direction === "none"
          ? e.dashed
            ? "-.-"
            : "---"
          : e.dashed
            ? "-.->"
            : "-->";
    const lab = e.label ? `|${esc(e.label)}|` : "";
    lines.push(`  ${a} ${arrow}${lab} ${b}`);
  }
  return lines.join("\n");
}
