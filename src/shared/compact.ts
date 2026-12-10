// Compact per-element view for the get_elements MCP tool: just what an agent
// needs to understand a board, without Excalidraw's styling and version noise.
import { absolutePoints, elementBBox, isClosedLine, isClosedPath, roundBBox } from "./geometry.js";
import type { BoardElement } from "./protocol.js";
import { simplifyPoints } from "./simplify.js";

/** "auto": simplified points for line/arrow, none for freedraw (pen strokes are huge). */
export type PointDetail = "none" | "simplified" | "full" | "auto";

export interface CompactElement {
  id: string;
  type: string;
  bbox: [number, number, number, number];
  author: "user" | "agent";
  strokeColor: string;
  text?: string;
  label?: string;
  containerId?: string;
  start?: string;
  end?: string;
  boundArrows?: string[];
  dashed?: true;
  isClosed?: boolean;
  points?: [number, number][];
}

export interface CompactOptions {
  points?: PointDetail;
  /** Cap per element after simplification. */
  maxPoints?: number;
}

const DEFAULT_MAX_POINTS = 64;

/** Loose view of an element; fields are optional because they differ per type. */
interface Loose {
  id: string;
  type: string;
  x: number;
  y: number;
  isDeleted?: boolean;
  strokeColor?: string;
  strokeStyle?: string;
  text?: string;
  containerId?: string | null;
  startBinding?: { elementId: string } | null;
  endBinding?: { elementId: string } | null;
  boundElements?: readonly { id: string; type: string }[] | null;
  points?: readonly (readonly [number, number])[];
  customData?: { napkin?: { author?: string } } | null;
}

export function authorOf(e: BoardElement): "user" | "agent" {
  return (e as unknown as Loose).customData?.napkin?.author === "agent" ? "agent" : "user";
}

/** Evenly pick `max` points, always keeping first and last. */
function subsample<T>(items: readonly T[], max: number): T[] {
  if (items.length <= max || max < 2) return items.slice();
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(items[Math.round((i * (items.length - 1)) / (max - 1))]!);
  return out;
}

/**
 * Live (non-deleted) elements only, in input order. Bound text elements are
 * still listed (with containerId) so nothing is hidden. "simplified": RDP with
 * tolerance = max(1, 1% of the bbox diagonal), then evenly subsampled to
 * maxPoints. "full": all points, no cap.
 */
export function compactElements(
  elements: readonly BoardElement[],
  options: CompactOptions = {},
): CompactElement[] {
  const detail = options.points ?? "simplified";
  const maxPoints = options.maxPoints ?? DEFAULT_MAX_POINTS;
  const live = elements.filter((e) => !e.isDeleted);
  const byId = new Map(live.map((e) => [e.id, e as unknown as Loose]));

  return live.map((el) => {
    const e = el as unknown as Loose;
    const box = elementBBox(el);
    const out: CompactElement = {
      id: e.id,
      type: e.type,
      bbox: roundBBox(box),
      author: authorOf(el),
      strokeColor: e.strokeColor ?? "",
    };
    if (e.type === "text") {
      out.text = e.text ?? "";
      if (e.containerId) out.containerId = e.containerId;
    } else {
      const textRef = e.boundElements?.find((b) => b.type === "text");
      const label = textRef ? byId.get(textRef.id)?.text : undefined;
      if (label !== undefined) out.label = label;
    }
    if (e.type === "arrow" || e.type === "line") {
      if (e.startBinding) out.start = e.startBinding.elementId;
      if (e.endBinding) out.end = e.endBinding.elementId;
    } else {
      const arrows = e.boundElements?.filter((b) => b.type === "arrow").map((b) => b.id);
      if (arrows && arrows.length > 0) out.boundArrows = arrows;
    }
    if (e.strokeStyle && e.strokeStyle !== "solid") out.dashed = true;

    const rel = e.points;
    if (rel && rel.length > 0 && (e.type === "line" || e.type === "arrow" || e.type === "freedraw")) {
      const abs = absolutePoints(el);
      if (e.type === "freedraw") out.isClosed = isClosedPath(abs, box);
      else if (e.type === "line") out.isClosed = isClosedLine(el);
      const mode = detail === "auto" ? (e.type === "freedraw" ? "none" : "simplified") : detail;
      if (mode !== "none") {
        let pts = abs;
        if (mode === "simplified") {
          pts = simplifyPoints(abs, Math.max(1, 0.01 * Math.hypot(box.width, box.height)));
          pts = subsample(pts, maxPoints);
        }
        out.points = pts.map((p): [number, number] => [Math.round(p[0]) + 0, Math.round(p[1]) + 0]);
      }
    }
    return out;
  });
}
