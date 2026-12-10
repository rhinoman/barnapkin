// Applies an agent write in the board's primary window (the daemon's "apply"
// request). The daemon has already planned it; this window measures text with
// Excalidraw's converter (text metrics need the browser and its fonts), runs
// the shared edit engine against its live scene, and commits the result as ONE
// undoable scene update, so the user can take back any agent change with Ctrl+Z.
import { CaptureUpdateAction, FONT_FAMILY, convertToExcalidrawElements } from "@excalidraw/excalidraw";
import type { ExcalidrawElementSkeleton } from "@excalidraw/excalidraw/data/transform";
import type { ExcalidrawElement, ExcalidrawTextElement, FontFamilyValues } from "@excalidraw/excalidraw/element/types";
import type { AppState, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { applyEdit, blockedIds, type Measured } from "../shared/edit";
import { centreOf } from "../shared/geometry";
import type { ApplyParams, ApplyResult, ElementStyle, ElementUpdate, LinkEnd, NewElement } from "../shared/protocol";

/** Don't apply while the user is mid-gesture, but don't keep an agent waiting long either. */
const IDLE_WAIT_MS = 3000;
const IDLE_POLL_MS = 100;
/** While the user types in what a write changes, wait until this long before the daemon gives up, then apply around it. */
const DEADLINE_MARGIN_MS = 1000;
const TOAST_MS = 3000;
/** Excalidraw's defaults for text without a font. */
const DEFAULT_FONT_FAMILY = FONT_FAMILY.Excalifont;
const DEFAULT_FONT_SIZE = 20;
/** Excalidraw's padding between a container and its label. */
const BOUND_TEXT_PADDING = 5;

/** Applies writes one at a time, in the order they arrive. */
export function createApplier(api: ExcalidrawImperativeAPI): (params: ApplyParams) => Promise<ApplyResult> {
  let queue: Promise<unknown> = Promise.resolve();
  return (params) => {
    const run = queue.then(() => apply(api, params));
    queue = run.catch(() => undefined);
    return run;
  };
}

async function apply(api: ExcalidrawImperativeAPI, params: ApplyParams): Promise<ApplyResult> {
  checkDeadline(params);
  await whenIdle(api, params);
  const scene = api.getSceneElementsIncludingDeleted();
  const skeletons = params.create.map((item) => skeleton(item, params.create, scene));
  const measurements = measurementsFor(scene, params.update);
  await loadFonts([...skeletons, ...measurements.map((m) => m.skeleton)]);
  // Waiting for fonts may have taken a while; the scene is read again below.
  checkDeadline(params);
  const measured = new Map<string, Measured>();
  for (const { id, skeleton, container } of measurements) {
    const converted = convertToExcalidrawElements([skeleton]);
    const text = converted.find((e) => e.type === "text");
    const box = converted.find((e) => e.type !== "text");
    if (text) measured.set(id, { text, ...(container && box ? { containerHeight: box.height } : {}) });
  }
  const { elements, result } = applyEdit({
    scene: api.getSceneElementsIncludingDeleted(),
    params,
    created: convertToExcalidrawElements(skeletons, { regenerateIds: false }),
    measured,
    editing: api.getAppState().editingTextElement?.id ?? null,
    now: Date.now(),
    random: Math.random,
  });
  api.updateScene({ elements, captureUpdate: CaptureUpdateAction.IMMEDIATELY });
  if (params.toast) api.setToast({ message: params.toast, duration: TOAST_MS });
  return result;
}

/** Nothing is applied once the daemon has stopped waiting for it: the agent was told it failed. */
function checkDeadline(params: ApplyParams): void {
  if (Date.now() > params.deadline) throw new Error("The daemon stopped waiting for this change; it was not applied.");
}

/**
 * Waits for the user to finish a gesture or their typing, at most IDLE_WAIT_MS.
 * If the write changes the text being typed in (or its container or frame),
 * it waits for the typing until shortly before the deadline instead; the
 * engine then leaves those alone and reports them busy.
 */
async function whenIdle(api: ExcalidrawImperativeAPI, params: ApplyParams): Promise<void> {
  const started = Date.now();
  for (;;) {
    const state = api.getAppState();
    const now = Date.now();
    const editing = state.editingTextElement?.id;
    const blocking =
      editing !== undefined && blockedIds(api.getSceneElementsIncludingDeleted(), params, editing).length > 0;
    if (blocking ? now >= params.deadline - DEADLINE_MARGIN_MS : !isBusy(state) || now - started >= IDLE_WAIT_MS)
      return;
    await new Promise((resolve) => setTimeout(resolve, IDLE_POLL_MS));
  }
}

/** Drawing, typing, dragging, resizing or rotating. */
function isBusy(s: AppState): boolean {
  return Boolean(
    s.newElement ||
    s.editingTextElement ||
    s.resizingElement ||
    s.multiElement ||
    s.selectedElementsAreBeingDragged ||
    s.isResizing ||
    s.isRotating,
  );
}

// --- Fonts ------------------------------------------------------------------------

/**
 * Loads the font faces the texts will be measured in. Excalidraw registers its
 * fonts with the document but loads a face (and each unicode-range subset of
 * it) only once something is drawn in it; measuring before that measures a
 * fallback font, and the text ends up the wrong size.
 */
async function loadFonts(skeletons: readonly ExcalidrawElementSkeleton[]): Promise<void> {
  const texts = skeletons.flatMap((s): { fontFamily?: number; fontSize?: number; text: string }[] => {
    if (s.type === "text") return [s];
    return "label" in s && s.label ? [s.label] : [];
  });
  await Promise.all(
    texts.map((t) =>
      document.fonts
        .load(fontString(t.fontFamily ?? DEFAULT_FONT_FAMILY, t.fontSize ?? DEFAULT_FONT_SIZE), t.text)
        .catch(() => []),
    ),
  );
}

const FONT_NAMES = new Map<number, string>(Object.entries(FONT_FAMILY).map(([name, id]) => [id, name]));

/** The CSS font Excalidraw measures and draws with (its getFontString, fallbacks included). */
function fontString(fontFamily: number, fontSize: number): string {
  const name = FONT_NAMES.get(fontFamily);
  const fallbacks = fontFamily === FONT_FAMILY.Excalifont ? ["Xiaolai", "Segoe UI Emoji"] : ["Segoe UI Emoji"];
  return `${fontSize}px ${name ? [name, ...fallbacks].join(", ") : "Segoe UI Emoji"}`;
}

// --- Skeletons for new elements ---------------------------------------------------

/**
 * A converter skeleton for a new element. Arrows and lines get placeholder
 * geometry and no start/end: the edit engine routes and binds them. The
 * placeholder is about as wide as the arrow will be, because Excalidraw wraps
 * an arrow's label to a share of the arrow's width.
 */
function skeleton(
  item: NewElement,
  create: readonly NewElement[],
  scene: readonly ExcalidrawElement[],
): ExcalidrawElementSkeleton {
  const { id, style } = item;
  const look = lookOf(style);
  switch (item.type) {
    case "text":
      return { type: "text", id, x: item.x, y: item.y, text: item.text, ...look, ...fontOf(style) };
    case "arrow":
    case "line": {
      const xs = [endX(item.start, create, scene), ...(item.via ?? []).map(([x]) => x), endX(item.end, create, scene)];
      const known = xs.filter((x) => x !== undefined);
      const width = Math.max(1, Math.max(...known) - Math.min(...known));
      // Excalidraw 0.18 labels arrows only.
      const label = item.type === "arrow" && item.label ? { label: labelOf(item.label, style) } : {};
      return { type: item.type, id, x: 0, y: 0, width, ...look, ...label };
    }
    default: {
      const { type, x, y, width, height, label } = item;
      return { type, id, x, y, width, height, ...look, ...(label ? { label: labelOf(label, style) } : {}) };
    }
  }
}

/** Roughly where a link end is, horizontally: a point, or the centre of the element it attaches to. */
function endX(end: LinkEnd, create: readonly NewElement[], scene: readonly ExcalidrawElement[]): number | undefined {
  if (!("id" in end)) return end.x;
  const item = create.find((c) => c.id === end.id);
  if (item) return "width" in item ? item.x + item.width / 2 : "x" in item ? item.x : undefined;
  const live = scene.find((e) => e.id === end.id && !e.isDeleted);
  return live ? centreOf(live).x : undefined;
}

/** The style fields that apply to shapes and lines. */
function lookOf(style: ElementStyle) {
  const { fontSize: _size, fontFamily: _family, ...look } = style;
  return look;
}

function fontOf(style: { fontSize?: number; fontFamily?: number }) {
  return {
    ...(style.fontSize ? { fontSize: style.fontSize } : {}),
    ...(style.fontFamily ? { fontFamily: style.fontFamily as FontFamilyValues } : {}),
  };
}

function labelOf(text: string, style: { fontSize?: number; fontFamily?: number; strokeColor?: string }) {
  return { text, ...fontOf(style), ...(style.strokeColor ? { strokeColor: style.strokeColor } : {}) };
}

// --- Measuring text for updates ---------------------------------------------------

interface Measurement {
  /** The updated element. */
  id: string;
  /** What to convert: a text, or a temporary container with the label. */
  skeleton: ExcalidrawElementSkeleton;
  /** Whether the converted container's height is the height the real one needs. */
  container: boolean;
}

/**
 * What to measure for the updates that change text size: new text, a new
 * font, or a resized container (whose label is re-wrapped). Labels are
 * measured by converting a temporary copy of the container at its new size.
 */
function measurementsFor(scene: readonly ExcalidrawElement[], updates: readonly ElementUpdate[]): Measurement[] {
  const byId = new Map(scene.map((e) => [e.id, e]));
  const out: Measurement[] = [];
  for (const update of updates) {
    const target = byId.get(update.id);
    if (!target || target.isDeleted || update.text === "") continue;
    const refont = update.style?.fontSize !== undefined || update.style?.fontFamily !== undefined;
    if (target.type === "text") {
      if (update.text !== undefined || refont)
        out.push({ id: update.id, skeleton: textSkeleton(target, update), container: false });
      continue;
    }
    const label = labelElement(target, byId);
    const resized = update.width !== undefined || update.height !== undefined;
    if (update.text !== undefined || (label && (refont || resized))) {
      const copy = containerSkeleton(target, label, update);
      if (copy) out.push({ id: update.id, skeleton: copy, container: true });
    }
  }
  return out;
}

/**
 * A free text element's new content. Text that wraps at a fixed width
 * (autoResize off) is measured as the label of a box that wide, which wraps
 * it the way Excalidraw does.
 */
function textSkeleton(target: ExcalidrawTextElement, update: ElementUpdate): ExcalidrawElementSkeleton {
  const text = update.text ?? target.originalText;
  const font = fontOf({
    fontSize: update.style?.fontSize ?? target.fontSize,
    fontFamily: update.style?.fontFamily ?? target.fontFamily,
  });
  if (target.autoResize) return { type: "text", x: target.x, y: target.y, text, ...font };
  const width = target.width + 2 * BOUND_TEXT_PADDING;
  return { type: "rectangle", x: target.x, y: target.y, width, height: target.height, label: { text, ...font } };
}

/** A temporary copy of a container (or arrow) as it will be after the update, with its label. */
function containerSkeleton(
  target: ExcalidrawElement,
  label: ExcalidrawTextElement | undefined,
  update: ElementUpdate,
): ExcalidrawElementSkeleton | undefined {
  const style = update.style ?? {};
  const text = labelOf(update.text ?? label?.originalText ?? "", {
    fontSize: style.fontSize ?? label?.fontSize,
    fontFamily: style.fontFamily ?? label?.fontFamily,
    strokeColor: style.strokeColor ?? label?.strokeColor ?? target.strokeColor,
  });
  if (target.type === "arrow") return { type: "arrow", x: target.x, y: target.y, points: target.points, label: text };
  if (target.type !== "rectangle" && target.type !== "ellipse" && target.type !== "diamond") {
    return undefined; // nothing else can hold a label; the engine reports it
  }
  const box = {
    x: target.x,
    y: target.y,
    width: update.width ?? target.width,
    height: update.height ?? target.height,
  };
  return { type: target.type, ...box, label: text };
}

function labelElement(
  owner: ExcalidrawElement,
  byId: ReadonlyMap<string, ExcalidrawElement>,
): ExcalidrawTextElement | undefined {
  const ref = owner.boundElements?.find((b) => b.type === "text");
  const label = ref && byId.get(ref.id);
  return label && label.type === "text" && !label.isDeleted ? label : undefined;
}
