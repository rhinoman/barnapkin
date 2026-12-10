// Renders the board (or part of it) to a PNG for the daemon's get_snapshot
// tool. Excalidraw's exporter needs the browser, so this runs in the primary
// board window. Numbered tags and frame names, when drawn, exist only in the
// exported image: they are never added to the scene.
import { convertToExcalidrawElements, exportToBlob, getCommonBounds } from "@excalidraw/excalidraw";
import type { ExcalidrawElementSkeleton } from "@excalidraw/excalidraw/data/transform";
import type { NonDeletedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { SnapshotParams, SnapshotResult } from "../shared/protocol";

/** Excalidraw's default export padding, in scene units. */
const EXPORT_PADDING = 10;
const TAG_SIZE = 20;
const TAG_FILL = "#ffec99";
const TAG_STROKE = "#e03131";
/** Beyond this many, tags would bury the drawing; shapes and arrows are tagged before pen strokes. */
const MAX_TAGS = 200;
const FRAME_NAME_GAP = 4;

type Element = NonDeletedExcalidrawElement;

export async function takeSnapshot(api: ExcalidrawImperativeAPI, params: SnapshotParams): Promise<SnapshotResult> {
  const live = api.getSceneElements();
  let elements: readonly Element[] = live;
  if (params.ids) {
    const wanted = new Set(params.ids);
    // A label is a separate text element; keep it with its shape or arrow.
    elements = live.filter(
      (e) => wanted.has(e.id) || (e.type === "text" && e.containerId && wanted.has(e.containerId)),
    );
  }
  if (elements.length === 0) throw new Error("There is nothing to draw: no elements match.");

  const extras = frameNames(elements);
  let legend: Record<string, string> | undefined;
  let untagged: number | undefined;
  if (params.labels) {
    const tagged = tags(elements);
    legend = tagged.legend;
    untagged = tagged.untagged;
    extras.push(...tagged.elements);
  }

  const blob = await exportToBlob({
    elements: [...elements, ...extras],
    appState: {
      exportBackground: true,
      viewBackgroundColor: api.getAppState().viewBackgroundColor,
      exportWithDarkMode: false,
      // Frame names are drawn by frameNames() instead, so the image area is known exactly.
      frameRendering: { enabled: true, name: false, outline: true, clip: true },
    },
    files: api.getFiles(),
    maxWidthOrHeight: params.maxSize,
    exportPadding: EXPORT_PADDING,
  });
  const image = await createImageBitmap(blob);
  const { width, height } = image;
  image.close();

  // The exporter sizes the image to the "root" elements: a frame's children
  // are clipped to the frame, so only the frame itself counts.
  const [minX, minY, maxX, maxY] = getCommonBounds([...rootElements(elements), ...extras]);
  return {
    data: await toBase64(blob),
    width,
    height,
    sceneBox: {
      x: minX - EXPORT_PADDING,
      y: minY - EXPORT_PADDING,
      width: maxX - minX + 2 * EXPORT_PADDING,
      height: maxY - minY + 2 * EXPORT_PADDING,
    },
    ...(legend ? { legend } : {}),
    ...(untagged ? { untagged } : {}),
  };
}

/** Elements not inside a frame that is also being drawn (mirrors Excalidraw's getRootElements). */
function rootElements(elements: readonly Element[]): Element[] {
  const frames = new Set(elements.filter(isFrame).map((e) => e.id));
  return elements.filter((e) => !e.frameId || !frames.has(e.frameId));
}

function isFrame(e: Element): boolean {
  return e.type === "frame" || e.type === "magicframe";
}

/** A frame's name, drawn above it as the board shows it. */
function frameNames(elements: readonly Element[]): Element[] {
  const labels: Element[] = [];
  for (const frame of elements) {
    if (!isFrame(frame) || !("name" in frame) || !frame.name) continue;
    const [label] = convertToExcalidrawElements([
      { type: "text", x: frame.x, y: frame.y, text: frame.name, fontSize: 14, strokeColor: "#868e96" },
    ]) as Element[];
    if (!label) continue;
    // Its height is known only once measured, so it is lifted into place afterwards.
    labels.push({ ...label, y: frame.y - FRAME_NAME_GAP - label.height } as Element);
  }
  return labels;
}

/** Numbered tags for the elements, and the tag → id legend. */
function tags(elements: readonly Element[]): { elements: Element[]; legend: Record<string, string>; untagged: number } {
  // Labels inside a shape or on an arrow belong to it; they get no tag of their own.
  const taggable = elements.filter((e) => !(e.type === "text" && e.containerId));
  const ordered = [...taggable.filter((e) => e.type !== "freedraw"), ...taggable.filter((e) => e.type === "freedraw")];
  const chosen = ordered.slice(0, MAX_TAGS);
  const legend: Record<string, string> = {};
  const skeletons: ExcalidrawElementSkeleton[] = chosen.map((e, i) => {
    const tag = String(i + 1);
    legend[tag] = e.id;
    const at = tagPosition(e);
    return {
      type: "rectangle",
      x: at.x - TAG_SIZE / 2,
      y: at.y - TAG_SIZE / 2,
      width: TAG_SIZE,
      height: TAG_SIZE,
      strokeColor: TAG_STROKE,
      backgroundColor: TAG_FILL,
      fillStyle: "solid",
      strokeWidth: 1,
      roughness: 0,
      roundness: null,
      label: { text: tag, fontSize: 14, strokeColor: TAG_STROKE },
    };
  });
  return {
    elements: convertToExcalidrawElements(skeletons) as Element[],
    legend,
    untagged: ordered.length - chosen.length,
  };
}

/**
 * Where an element's tag is centred: on a shape's top-left corner, so it sits
 * on the outline rather than over the content; halfway along an arrow or line
 * (measured along its path, so curved and elbow arrows get it on their ink),
 * since its x,y is its start and often touches the shape it leaves.
 */
function tagPosition(e: Element): { x: number; y: number } {
  if ((e.type === "arrow" || e.type === "line") && e.points.length > 1) {
    const [px, py] = halfwayAlong(e.points);
    return { x: e.x + px, y: e.y + py };
  }
  return { x: e.x, y: e.y };
}

function halfwayAlong(points: readonly (readonly [number, number])[]): [number, number] {
  const lengths = points.slice(1).map((p, i) => Math.hypot(p[0] - points[i]![0], p[1] - points[i]![1]));
  let remaining = lengths.reduce((a, b) => a + b, 0) / 2;
  for (let i = 0; i < lengths.length; i++) {
    const length = lengths[i]!;
    if (remaining <= length && length > 0) {
      const t = remaining / length;
      const [a, b] = [points[i]!, points[i + 1]!];
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    }
    remaining -= length;
  }
  const last = points[points.length - 1]!;
  return [last[0], last[1]];
}

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the exported image"));
    reader.readAsDataURL(blob);
  });
}
