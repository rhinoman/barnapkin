// The shared edit engine: applies one planned agent write (ApplyParams) to a
// board scene and returns the next scene. It runs in the board window, inside
// the single updateScene of an agent write, and in Node unit tests, so it is
// pure and free of DOM and Excalidraw runtime imports.
//
// The Excalidraw (0.18.1) rules it keeps:
//   - a changed element is a new object with version + 1, a new versionNonce
//     and `updated` (sync ignores anything else; scene objects are never mutated);
//   - fractional indices follow array order, and a label sits above its container;
//   - an arrow bound to a shape records {elementId, focus, gap} and the shape
//     lists the arrow in boundElements. Arrows are routed centre to centre, so
//     focus is always 0.
// Excalidraw does not move bound arrows on programmatic changes, so the engine
// re-routes the arrows attached to elements it moves or resizes.
import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
import {
  absolutePoints,
  centreOf,
  elementBBox,
  insideOutline,
  intersects,
  outlinePoint,
  roundBBox,
  type Point,
} from "./geometry.js";
import type {
  AppliedElement,
  ApplyParams,
  ApplyResult,
  BoardElement,
  ElementStyle,
  ElementUpdate,
  LinkEnd,
  NapkinMeta,
  NewElement,
} from "./protocol.js";

/** Text measured by Excalidraw in the browser, for a label or text update. */
export interface Measured {
  /** A text element with the new content measured (its id is used only for a new label). */
  text: BoardElement;
  /** The height a container needs to fit the label. */
  containerHeight?: number;
}

export interface EditInput {
  /** The live scene, including deleted elements, in z-order. */
  scene: readonly BoardElement[];
  params: ApplyParams;
  /** Converter output for params.create: shapes, text, arrows/lines (placeholder geometry) and their labels. */
  created: readonly BoardElement[];
  /** Freshly measured text, keyed by the updated element's id. Wherever there is an entry it is applied. */
  measured: ReadonlyMap<string, Measured>;
  /**
   * The text element the user is typing in, if any. It and its container are
   * left alone: deleting or updating them is skipped and reported as busy.
   */
  editing?: string | null;
  now: number;
  /** For versionNonce; injectable for tests. */
  random: () => number;
}

export interface EditOutput {
  /** The full next scene: z-order preserved, new elements appended. */
  elements: BoardElement[];
  result: ApplyResult;
}

/** Distance between an arrow end and the outline of the shape it is attached to. */
export const ARROW_GAP = 6;
/** How proposals look until accepted. */
const PROPOSAL_OPACITY = 60;

const BINDABLE = new Set([
  "rectangle",
  "ellipse",
  "diamond",
  "text",
  "image",
  "frame",
  "magicframe",
  "iframe",
  "embeddable",
]);
const SHAPE_STYLE = [
  "strokeColor",
  "backgroundColor",
  "fillStyle",
  "strokeWidth",
  "strokeStyle",
  "roughness",
  "opacity",
] as const;
const TEXT_STYLE = [...SHAPE_STYLE, "fontSize", "fontFamily"] as const;
const LABEL_STYLE = ["strokeColor", "opacity", "fontSize", "fontFamily"] as const;
const MEASURED_FIELDS = ["text", "originalText", "height", "lineHeight", "fontSize", "fontFamily"] as const;

interface Binding {
  elementId: string;
  focus: number;
  gap: number;
}
interface BoundRef {
  id: string;
  type: "arrow" | "text";
}

/** An element as the engine reads and edits it, without per-type narrowing. */
interface El {
  [field: string]: unknown;
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  angle: number;
  opacity: number;
  strokeStyle: string;
  isDeleted: boolean;
  version: number;
  versionNonce: number;
  updated: number;
  index: string | null;
  frameId: string | null;
  boundElements: readonly BoundRef[] | null;
  customData?: Record<string, unknown>;
  containerId?: string | null;
  startBinding?: Binding | null;
  endBinding?: Binding | null;
  points?: readonly (readonly [number, number])[];
  elbowed?: boolean;
  autoResize?: boolean;
  textAlign?: string;
}

/** One end of a path: attached to an element, or a fixed scene point. */
type End = El | Point;

const el = (e: BoardElement): El => e as unknown as El;
const board = (e: El): BoardElement => e as unknown as BoardElement;

export function applyEdit(input: EditInput): EditOutput {
  return new Edit(input).run();
}

/** One write in progress: the draft scene plus what has happened to it so far. */
class Edit {
  private readonly draft: Draft;
  /** Deletes and updates to leave alone because the user is typing (see blockedIds). */
  private readonly blocked: ReadonlySet<string>;
  /** Elements whose position or size changed: arrows bound to them are re-routed. */
  private readonly moved = new Set<string>();
  /** How far each element was shifted in total (moves without a change of shape). */
  private readonly offsets = new Map<string, [number, number]>();
  /** Elements whose shape or size changed. */
  private readonly reshaped = new Set<string>();
  private readonly deleted: string[] = [];
  private readonly missing: string[] = [];
  private readonly busy: string[] = [];

  constructor(private readonly input: EditInput) {
    const editing = input.scene.find((e) => e.id === input.editing && !e.isDeleted);
    this.draft = new Draft(input.scene, input.now, input.random, editing?.id ?? null);
    this.blocked = new Set(blockedIds(input.scene, input.params, input.editing));
  }

  run(): EditOutput {
    const { params } = this.input;
    for (const id of params.delete) {
      if (this.isBusy(id)) continue;
      if (this.draft.live(id)) this.deleteElement(id);
      else this.missing.push(id);
    }

    const updated: string[] = [];
    // Frames move first, so a child's own move lands where it says whatever the order.
    const frameFirst = [...params.update].sort((a, b) => Number(this.isFrameId(b.id)) - Number(this.isFrameId(a.id)));
    for (const update of frameFirst) {
      if (this.isBusy(update.id)) continue;
      if (!this.draft.live(update.id)) {
        this.missing.push(update.id);
        continue;
      }
      this.update(update);
      updated.push(update.id);
    }
    this.rerouteMoved();

    const created = this.create(params.create);

    const applied = (e: El): AppliedElement => ({ id: e.id, type: e.type, bbox: roundBBox(elementBBox(board(e))) });
    return {
      elements: this.draft.all().map(board),
      result: {
        created: created.map(applied),
        updated: [...new Set(params.update.map((u) => u.id).filter((id) => updated.includes(id)))].flatMap((id) => {
          const e = this.draft.live(id);
          return e ? [applied(e)] : [];
        }),
        deleted: this.deleted,
        missing: [...new Set(this.missing)],
        busy: [...new Set(this.busy)],
      },
    };
  }

  private isFrameId(id: string): boolean {
    const e = this.draft.live(id);
    return e !== undefined && isFrame(e);
  }

  private isBusy(id: string): boolean {
    if (!this.blocked.has(id)) return false;
    this.busy.push(id);
    return true;
  }

  // --- Delete -----------------------------------------------------------------

  /** Deletes an element and its label, and detaches everything attached to it. */
  private deleteElement(id: string): void {
    const { draft } = this;
    const target = draft.live(id);
    if (!target) return;
    draft.edit(id).isDeleted = true;
    this.deleted.push(id);
    for (const ref of target.boundElements ?? []) if (ref.type === "text") this.deleteElement(ref.id);
    if (target.containerId) draft.unlist(target.containerId, id);
    for (const binding of [target.startBinding, target.endBinding]) if (binding) draft.unlist(binding.elementId, id);
    for (const other of draft.all()) {
      if (other.isDeleted) continue;
      if (other.startBinding?.elementId === id) draft.edit(other.id).startBinding = null;
      if (other.endBinding?.elementId === id) draft.edit(other.id).endBinding = null;
      if (other.frameId === id) draft.edit(other.id).frameId = null;
    }
  }

  // --- Update -----------------------------------------------------------------

  private update(update: ElementUpdate): void {
    const { id } = update;
    const before = this.draft.live(id)!;
    const [dx, dy] = moveDelta(before, update);
    if (dx || dy) {
      // A path moved on its own leaves the shapes it was attached to.
      if (isPath(before)) this.detach(id);
      this.shift(id, dx, dy, new Set());
    }
    const resized = this.resize(update);
    if (update.style) this.restyle(id, update.style);
    const m = this.input.measured.get(id);
    if (update.text === "") this.removeText(id);
    else if (m) this.setText(id, m);
    else if (update.text !== undefined) throw new Error(`Cannot set the text of ${before.type} ${id}`);
    else if (resized) this.centreLabel(id);
    if (update.accept) this.accept(id);
    if (dx || dy || resized) this.leaveFrameIfOutside(id);
  }

  /** Moves an element by (dx, dy) with its label; a frame takes its children along. */
  private shift(id: string, dx: number, dy: number, done: Set<string>): void {
    const { draft } = this;
    const e = draft.live(id);
    if (!e || done.has(id)) return;
    done.add(id);
    Object.assign(draft.edit(id), { x: e.x + dx, y: e.y + dy });
    this.moved.add(id);
    const [ox, oy] = this.offsets.get(id) ?? [0, 0];
    this.offsets.set(id, [ox + dx, oy + dy]);
    const label = draft.labelOf(e);
    if (label) this.shift(label.id, dx, dy, done);
    if (isFrame(e)) for (const child of draft.all()) if (child.frameId === id) this.shift(child.id, dx, dy, done);
  }

  private reshape(id: string): void {
    this.moved.add(id);
    this.reshaped.add(id);
  }

  /** Drops a path's bindings (and the references to it on the shapes it was bound to). */
  private detach(id: string): void {
    const { draft } = this;
    const path = draft.live(id)!;
    for (const side of ["startBinding", "endBinding"] as const) {
      const binding = path[side];
      if (!binding) continue;
      draft.unlist(binding.elementId, id);
      draft.edit(id)[side] = null;
    }
  }

  /** Sets a shape's size. Paths and text refuse: text is sized by its content. Returns whether it changed. */
  private resize(update: ElementUpdate): boolean {
    const e = this.draft.live(update.id)!;
    if (isPath(e) || e.type === "text") return false;
    const width = update.width ?? e.width;
    const height = update.height ?? e.height;
    if (width === e.width && height === e.height) return false;
    Object.assign(this.draft.edit(e.id), { width, height });
    this.reshape(e.id);
    return true;
  }

  private restyle(id: string, style: ElementStyle): void {
    const target = this.draft.live(id)!;
    this.draft.assign(target, pick(style, target.type === "text" ? TEXT_STYLE : SHAPE_STYLE));
    const label = this.draft.labelOf(target);
    if (label) this.draft.assign(label, pick(style, LABEL_STYLE));
  }

  /** "" deletes a label, or a text element (Excalidraw drops empty text too). */
  private removeText(id: string): void {
    const target = this.draft.live(id)!;
    const textId = target.type === "text" ? id : this.draft.labelOf(target)?.id;
    if (textId) this.deleteElement(textId);
  }

  /** Puts measured text into a text element, or into a container's or arrow's label (created if needed). */
  private setText(id: string, m: Measured): void {
    const { draft } = this;
    const target = draft.live(id)!;
    const fields = pick(m.text as unknown as Record<string, unknown>, MEASURED_FIELDS);
    if (target.type === "text") {
      this.setTextContent(target, fields, m.text.width);
      return;
    }
    if (!isPath(target) && m.containerHeight !== undefined && m.containerHeight > target.height) {
      draft.edit(id).height = m.containerHeight;
      this.reshape(id);
    }
    const label = draft.labelOf(target);
    if (label) {
      draft.assign(label, { ...fields, width: m.text.width });
    } else {
      const fresh: El = {
        ...el(m.text),
        containerId: id,
        angle: isPath(target) ? 0 : target.angle,
        opacity: target.opacity,
        frameId: target.frameId,
        groupIds: target.groupIds,
        isDeleted: false,
        ...(target.customData ? { customData: target.customData } : {}),
      };
      draft.insertAfter(id, fresh);
      draft.list(id, { id: fresh.id, type: "text" });
    }
    this.centreLabel(id);
  }

  /**
   * New content for a free text element. It keeps its anchor (left edge, centre
   * or right edge, per its alignment) and, when it wraps at a fixed width
   * (autoResize off), that width.
   */
  private setTextContent(target: El, fields: Record<string, unknown>, measuredWidth: number): void {
    const width = target.autoResize === false ? target.width : measuredWidth;
    const shift =
      target.textAlign === "center"
        ? (target.width - width) / 2
        : target.textAlign === "right"
          ? target.width - width
          : 0;
    const x = target.x + shift;
    if (x !== target.x || width !== target.width || fields.height !== target.height) this.reshape(target.id);
    this.draft.assign(target, { ...fields, width, x });
  }

  /** Turns a proposal (and its label) back into what it was before it was proposed. */
  private accept(id: string): void {
    const target = this.draft.live(id);
    if (!target) return; // e.g. a text element emptied by the same update
    for (const e of [target, this.draft.labelOf(target)]) {
      const napkin = e?.customData?.napkin as NapkinMeta | undefined;
      if (!e || !napkin?.proposal) continue;
      const { proposal: _, unproposed, ...meta } = napkin;
      this.draft.assign(e, unproposed ?? { strokeStyle: "solid", opacity: 100 });
      this.draft.edit(e.id).customData = { ...e.customData, napkin: meta };
    }
  }

  /** An element moved or resized out of its frame leaves it (as when the user drags it out). */
  private leaveFrameIfOutside(id: string): void {
    const e = this.draft.live(id);
    const frame = e?.frameId ? this.draft.live(e.frameId) : undefined;
    if (!e?.frameId || (frame && intersects(elementBBox(board(e)), elementBBox(board(frame))))) return;
    this.draft.edit(id).frameId = null;
    const label = this.draft.labelOf(e);
    if (label) this.draft.edit(label.id).frameId = null;
  }

  // --- Create -----------------------------------------------------------------

  /** Adds the converted elements in creation order (each label right after its owner), then routes links. */
  private create(items: readonly NewElement[]): El[] {
    const { draft } = this;
    // The planner checked every target, but the user may have deleted one since.
    // Repeat until stable: an arrow may point at another arrow that was left out.
    let kept = [...items];
    for (let before = -1; before !== kept.length;) {
      before = kept.length;
      const ids = new Set(kept.map((item) => item.id));
      const exists = (end: LinkEnd) => !("id" in end) || ids.has(end.id) || draft.live(end.id) !== undefined;
      kept = kept.filter((item) => !isLink(item) || (exists(item.start) && exists(item.end)));
    }
    for (const item of items) if (!kept.includes(item)) this.missing.push(item.id);

    const converted = new Map(this.input.created.map((e) => [e.id, el(e)]));
    const labelFor = new Map(
      this.input.created
        .map(el)
        .filter((e) => e.containerId)
        .map((e) => [e.containerId!, e]),
    );
    const toAdd: El[] = [];
    for (const item of kept) {
      const shape = converted.get(item.id);
      if (!shape) throw new Error(`Excalidraw did not convert ${item.type} ${item.id}`);
      toAdd.push(styled(shape, item, item.type === "text" ? TEXT_STYLE : SHAPE_STYLE));
      const label = labelFor.get(item.id);
      if (label) toAdd.push(styled(label, item, LABEL_STYLE));
    }
    const indices = generateNKeysBetween(draft.lastIndex(), null, toAdd.length);
    toAdd.forEach((e, i) => draft.append({ ...e, index: indices[i]! }));

    for (const item of kept) {
      if (isLink(item)) this.routeLink(item);
      else this.centreLabel(item.id);
    }
    return kept.map((item) => draft.live(item.id)!);
  }

  /** Routes a new arrow or line through its via points; arrows bind to bindable targets. */
  private routeLink(item: Extract<NewElement, { type: "arrow" | "line" }>): void {
    const { draft } = this;
    const start = "id" in item.start ? draft.live(item.start.id)! : item.start;
    const end = "id" in item.end ? draft.live(item.end.id)! : item.end;
    const via = (item.via ?? []).map(([x, y]) => ({ x, y }));
    const [first, last] = routeEnds(start, end, via);
    this.setPath(item.id, [first, ...via, last]);

    if (item.type !== "arrow") return; // lines don't bind in Excalidraw 0.18
    for (const [target, side] of [
      [start, "startBinding"],
      [end, "endBinding"],
    ] as const) {
      // The text being typed in can't list the arrow, so that end stays unbound.
      if (!isElement(target) || !isBindable(target) || target.id === draft.frozen) continue;
      draft.edit(item.id)[side] = { elementId: target.id, focus: 0, gap: ARROW_GAP } satisfies Binding;
      draft.list(target.id, { id: item.id, type: "arrow" });
    }
  }

  // --- Routing ----------------------------------------------------------------

  /** Re-routes arrows bound to moved elements, and moved arrows still bound to something. */
  private rerouteMoved(): void {
    for (const e of this.draft.all()) {
      if (e.isDeleted || !isPath(e)) continue;
      const bound = [e.startBinding, e.endBinding].filter((b) => b != null);
      if (e.elbowed) {
        this.followElbow(e, bound);
        continue;
      }
      if (bound.some((b) => this.moved.has(b.elementId)) || (bound.length > 0 && this.moved.has(e.id)))
        this.reroute(e.id);
    }
  }

  /**
   * Elbow arrows have their own routing, which Excalidraw does not redo by
   * itself. One whose shapes all moved by the same amount is moved along;
   * otherwise it is left as it is.
   */
  private followElbow(arrow: El, bound: readonly Binding[]): void {
    if (!bound.some((b) => this.moved.has(b.elementId))) return;
    const deltas = bound.map((b): [number, number] | undefined =>
      this.reshaped.has(b.elementId) ? undefined : (this.offsets.get(b.elementId) ?? [0, 0]),
    );
    const [first] = deltas;
    if (!first || deltas.some((d) => !d || d[0] !== first[0] || d[1] !== first[1])) return;
    const [ox, oy] = this.offsets.get(arrow.id) ?? [0, 0]; // e.g. it moved with its frame already
    if (first[0] !== ox || first[1] !== oy) this.shift(arrow.id, first[0] - ox, first[1] - oy, new Set());
  }

  /** Re-attaches an existing arrow's bound ends to their shapes: only the end points move, inner points stay. */
  private reroute(id: string): void {
    const { draft } = this;
    const arrow = draft.live(id)!;
    const points = absolutePoints(board(arrow)).map(([x, y]) => ({ x, y }));
    if (points.length < 2) return;
    const start = arrow.startBinding ? draft.live(arrow.startBinding.elementId) : undefined;
    const end = arrow.endBinding ? draft.live(arrow.endBinding.elementId) : undefined;
    const inner = points.slice(1, -1);
    const [first, last] = routeEnds(start ?? points[0]!, end ?? points.at(-1)!, inner);
    this.setPath(id, [first, ...inner, last]);
    const e = draft.edit(id);
    if (start && e.startBinding) e.startBinding = { ...e.startBinding, focus: 0, gap: ARROW_GAP };
    if (end && e.endBinding) e.endBinding = { ...e.endBinding, focus: 0, gap: ARROW_GAP };
  }

  /** Sets an arrow's/line's path from absolute points: x,y at the first point, which is [0, 0]. */
  private setPath(id: string, points: readonly Point[]): void {
    const first = points[0]!;
    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    Object.assign(this.draft.edit(id), {
      x: first.x,
      y: first.y,
      angle: 0,
      points: points.map((p) => [p.x - first.x, p.y - first.y]),
      width: Math.max(...xs) - Math.min(...xs),
      height: Math.max(...ys) - Math.min(...ys),
    });
    this.centreLabel(id);
  }

  /**
   * Centres a label where Excalidraw draws it: in the middle of a container, or
   * at an arrow's midpoint (its middle point for an odd number of points, else
   * the middle of its middle segment).
   */
  private centreLabel(id: string): void {
    const owner = this.draft.live(id);
    const label = owner && this.draft.labelOf(owner);
    if (!owner || !label) return;
    let centre = centreOf(board(owner));
    if (isPath(owner)) {
      const points = absolutePoints(board(owner));
      const a = points[Math.floor((points.length - 1) / 2)];
      const b = points[Math.ceil((points.length - 1) / 2)];
      if (a && b) centre = { x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2 };
    }
    this.draft.assign(label, { x: centre.x - label.width / 2, y: centre.y - label.height / 2 });
  }
}

/**
 * The deletes and updates a write must leave alone while the user types in
 * `editing`: those of that text and its container, and moves of a frame that
 * holds either (which would move the text under the user's cursor).
 */
export function blockedIds(
  scene: readonly BoardElement[],
  params: ApplyParams,
  editing: string | null | undefined,
): string[] {
  const text = scene.find((e) => e.id === editing && !e.isDeleted);
  if (!text) return [];
  const containerId = el(text).containerId;
  const container = containerId ? scene.find((e) => e.id === containerId) : undefined;
  const held = new Set([text.id, ...(container ? [container.id] : [])]);
  const frames = new Set([text, container].flatMap((e) => (e?.frameId ? [e.frameId] : [])));
  const blocked = params.delete.filter((id) => held.has(id));
  for (const update of params.update) {
    const frame = frames.has(update.id) ? scene.find((e) => e.id === update.id) : undefined;
    const movesFrame = frame !== undefined && moveDelta(el(frame), update).some((d) => d !== 0);
    if (held.has(update.id) || movesFrame) blocked.push(update.id);
  }
  return [...new Set(blocked)];
}

// --- Routing geometry -----------------------------------------------------------

/**
 * The first and last point of a path between two ends. With inner points each
 * end aims at its neighbour; otherwise the path runs between the ends (centre
 * to centre for two shapes). Never returns two equal points.
 */
function routeEnds(start: End, end: End, inner: readonly Point[]): [Point, Point] {
  let ends: [Point, Point];
  if (inner.length > 0) ends = [endPoint(start, inner[0]!), endPoint(end, inner.at(-1)!)];
  else if (isElement(start) && isElement(end)) ends = betweenShapes(start, end);
  else ends = [endPoint(start, anchor(end)), endPoint(end, anchor(start))];
  const [first, last] = ends;
  if (inner.length === 0 && Math.hypot(last.x - first.x, last.y - first.y) < 1) {
    ends[1] = { x: first.x, y: first.y - 2 * ARROW_GAP }; // e.g. a point on an outline: keep the arrow visible
  }
  return ends;
}

/**
 * Ends of a straight arrow between two shapes. Apart, it runs centre to centre.
 * When one sits inside the other (or they overlap) that line is degenerate or
 * runs backwards, so it runs between the inner (smaller) shape's outline and
 * the outer one's, along the line from the outer centre through the inner one
 * (straight up if they share a centre). A shape linked to
 * itself gets a short hop from its right side to its top.
 */
function betweenShapes(a: El, b: El): [Point, Point] {
  const ca = centreOf(board(a));
  const cb = centreOf(board(b));
  if (a.id === b.id) return [attachPoint(a, { x: ca.x + 1, y: ca.y }), attachPoint(a, { x: ca.x, y: ca.y - 1 })];
  const aHoldsB = insideOutline(board(a), cb);
  const bHoldsA = insideOutline(board(b), ca);
  if (!aHoldsB && !bHoldsA) {
    const [start, end] = [attachPoint(a, cb), attachPoint(b, ca)];
    // Overlapping shapes clip the line backwards; route those like nested ones.
    if ((end.x - start.x) * (cb.x - ca.x) + (end.y - start.y) * (cb.y - ca.y) > 0) return [start, end];
  }
  const area = (e: El) => e.width * e.height;
  const aIsOuter = aHoldsB !== bHoldsA ? aHoldsB : area(a) >= area(b);
  const [outer, inner, co, ci] = aIsOuter ? [a, b, ca, cb] : [b, a, cb, ca];
  const away = ci.x === co.x && ci.y === co.y ? { x: 0, y: -1 } : { x: ci.x - co.x, y: ci.y - co.y };
  const innerEnd = attachPoint(inner, { x: ci.x + away.x, y: ci.y + away.y });
  const outerEnd = attachPoint(outer, { x: co.x + away.x, y: co.y + away.y }, true);
  return aIsOuter ? [outerEnd, innerEnd] : [innerEnd, outerEnd];
}

/**
 * Where a path end attached to `target` goes: on its outline toward `aim`,
 * ARROW_GAP outside it (inside, for a path reaching it from within). Aiming at
 * the centre itself aims up.
 */
function attachPoint(target: El, aim: Point, fromInside = false): Point {
  const centre = centreOf(board(target));
  const toward = aim.x === centre.x && aim.y === centre.y ? { x: centre.x, y: centre.y - 1 } : aim;
  const p = outlinePoint(board(target), toward);
  const length = Math.hypot(p.x - centre.x, p.y - centre.y);
  if (length === 0) return p;
  const gap = fromInside ? -ARROW_GAP : ARROW_GAP;
  return { x: p.x + ((p.x - centre.x) / length) * gap, y: p.y + ((p.y - centre.y) / length) * gap };
}

function endPoint(end: End, aim: Point): Point {
  return isElement(end) ? attachPoint(end, aim) : end;
}

function anchor(end: End): Point {
  return isElement(end) ? centreOf(board(end)) : end;
}

// --- Helpers ----------------------------------------------------------------

/** How far an update moves an element: dx/dy relative to where it is now, else x/y as its new top-left corner. */
function moveDelta(e: El, update: ElementUpdate): [number, number] {
  const corner = isPath(e) ? elementBBox(board(e)) : e;
  const dx = update.dx ?? (update.x !== undefined ? update.x - corner.x : 0);
  const dy = update.dy ?? (update.y !== undefined ? update.y - corner.y : 0);
  return [dx, dy];
}

/** A copy of a converted element with the item's style, BarNapkin's meta and, for proposals, the proposal look. */
function styled(e: El, item: NewElement, keys: readonly (keyof ElementStyle)[]): El {
  const own: El = { ...e, ...pick(item.style, keys) };
  if (!item.meta.proposal) return { ...own, customData: { ...e.customData, napkin: item.meta } };
  // Remember its own look, for when the proposal is accepted.
  const napkin: NapkinMeta = { ...item.meta, unproposed: { strokeStyle: own.strokeStyle, opacity: own.opacity } };
  const isLabel = e.id !== item.id;
  return {
    ...own,
    customData: { ...e.customData, napkin },
    opacity: PROPOSAL_OPACITY,
    ...(isLabel ? {} : { strokeStyle: "dashed" }),
  };
}

function isPath(e: El): boolean {
  return e.type === "arrow" || e.type === "line" || e.type === "freedraw";
}

function isFrame(e: El): boolean {
  return e.type === "frame" || e.type === "magicframe";
}

function isElement(end: End): end is El {
  return "id" in end;
}

function isLink(item: NewElement): item is Extract<NewElement, { type: "arrow" | "line" }> {
  return item.type === "arrow" || item.type === "line";
}

function isBindable(e: El): boolean {
  return BINDABLE.has(e.type) && !(e.type === "text" && e.containerId);
}

function pick<K extends string>(from: Partial<Record<K, unknown>>, keys: readonly K[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) if (from[key] !== undefined) out[key] = from[key];
  return out;
}

/**
 * Copy-on-write view of the scene. The first edit of an element replaces it
 * with a versioned copy; later edits in the same write change that copy. The
 * text element the user is typing in is never changed: edits to it go to a
 * copy that is thrown away.
 */
class Draft {
  private readonly ids: string[];
  private readonly byId: Map<string, El>;
  /** Elements copied or added by this write, which are safe to change in place. */
  private readonly own = new Set<string>();

  constructor(
    scene: readonly BoardElement[],
    private readonly now: number,
    private readonly random: () => number,
    readonly frozen: string | null,
  ) {
    this.ids = scene.map((e) => e.id);
    this.byId = new Map(scene.map((e) => [e.id, el(e)]));
  }

  live(id: string): El | undefined {
    const e = this.byId.get(id);
    return e && !e.isDeleted ? e : undefined;
  }

  all(): El[] {
    return this.ids.map((id) => this.byId.get(id)!);
  }

  edit(id: string): El {
    const current = this.byId.get(id)!;
    if (id === this.frozen) return { ...current };
    if (this.own.has(id)) return current;
    const copy: El = {
      ...current,
      version: current.version + 1,
      versionNonce: Math.floor(this.random() * 2 ** 31),
      updated: this.now,
    };
    this.byId.set(id, copy);
    this.own.add(id);
    return copy;
  }

  /** Sets fields on an element, editing (and versioning) it only if something actually changes. */
  assign(e: El, fields: Record<string, unknown>): void {
    const changes = Object.entries(fields).filter(([key, value]) => e[key] !== value);
    if (changes.length > 0) Object.assign(this.edit(e.id), Object.fromEntries(changes));
  }

  /** The live label of a container or arrow. */
  labelOf(owner: El): El | undefined {
    for (const ref of owner.boundElements ?? []) {
      const label = ref.type === "text" ? this.live(ref.id) : undefined;
      if (label?.containerId === owner.id) return label;
    }
    return undefined;
  }

  /** Adds a reference to the owner's boundElements, once. */
  list(ownerId: string, ref: BoundRef): void {
    const owner = this.live(ownerId);
    if (!owner || owner.boundElements?.some((r) => r.id === ref.id)) return;
    this.edit(ownerId).boundElements = [...(owner.boundElements ?? []), ref];
  }

  /** Removes `id` from the owner's boundElements. */
  unlist(ownerId: string, id: string): void {
    const owner = this.live(ownerId);
    if (!owner?.boundElements?.some((ref) => ref.id === id)) return;
    this.edit(ownerId).boundElements = owner.boundElements.filter((ref) => ref.id !== id);
  }

  /** The highest index in the scene (indices follow array order). */
  lastIndex(): string | null {
    for (let i = this.ids.length - 1; i >= 0; i--) {
      const index = this.byId.get(this.ids[i]!)!.index;
      if (index) return index;
    }
    return null;
  }

  /** Adds a new element (with its index set) at the top of the scene. */
  append(e: El): void {
    this.ids.push(e.id);
    this.byId.set(e.id, e);
    this.own.add(e.id);
  }

  /** Adds a new element directly above another one, e.g. a new label above its container. */
  insertAfter(anchorId: string, e: El): void {
    const at = this.ids.indexOf(anchorId);
    const next = this.ids
      .slice(at + 1)
      .map((id) => this.byId.get(id)!.index)
      .find((index) => index !== null);
    const index = generateKeyBetween(this.byId.get(anchorId)!.index, next ?? null);
    this.ids.splice(at + 1, 0, e.id);
    this.byId.set(e.id, { ...e, index });
    this.own.add(e.id);
  }
}
