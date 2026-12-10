// Op Planner: turns an agent's write request into the change the board's
// browser window applies. It validates items, resolves references ({id}, {ref},
// {text}), chooses ids, estimates sizes, places shapes clear of what is already
// there and expands deletes, so every mistake is reported before a browser is
// involved. Pure functions of (board elements, viewport, arguments); errors are
// thrown as `Error`s whose messages tell the agent what to do instead.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { authorOf } from "../shared/compact.js";
import {
  absolutePoints,
  containsBox,
  distanceBoxToPolyline,
  elementBBox,
  roundBBox,
  unionBBox,
  type BBox,
  type Point,
} from "../shared/geometry.js";
import { extractGraph } from "../shared/graph.js";
import type {
  ApplyParams,
  BoardElement,
  Box,
  ElementStyle,
  ElementUpdate,
  LinkEnd,
  NapkinMeta,
  NewElement,
} from "../shared/protocol.js";

// --- Agent input schemas (also the MCP tools' input schemas) -----------------

const STYLE_KEYS = [
  "strokeColor",
  "backgroundColor",
  "fillStyle",
  "strokeWidth",
  "strokeStyle",
  "roughness",
  "opacity",
  "fontSize",
  "font",
];

/**
 * An object that rejects unknown keys, saying which field was probably meant
 * (`hints` maps a wrong key to the right one) and which fields it takes.
 */
export function strict<T extends z.ZodRawShape>(what: string, shape: T, hints: Record<string, string> = {}) {
  return z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== "unrecognized_keys") return undefined;
      const type = (issue.input as { type?: unknown } | undefined)?.type;
      const name = typeof type === "string" ? type : what;
      const tips = issue.keys.map((key) =>
        hints[key]
          ? `${name} takes ${hints[key]}, not ${key}`
          : STYLE_KEYS.includes(key)
            ? `${key} goes inside style`
            : `${name} has no field ${key}`,
      );
      return `${tips.join("; ")}. Its fields: ${Object.keys(shape).join(", ")}.`;
    },
  });
}

const refForms = "{id} (a board element), {ref} (an item of this call) or {text} (its label)";
const refSchema = z.union(
  [
    strict("{id}", { id: z.string().min(1) }).describe("A board element, by id."),
    strict("{ref}", { ref: z.string().min(1) }).describe("An item of this call, by its ref."),
    strict("{text}", { text: z.string().min(1) }).describe(
      "The shape or text whose label is exactly this (case and spacing ignored), on the board or among this call's items.",
    ),
  ],
  { error: `Point at an element with ${refForms}.` },
);
/** Coordinates agents and placement work within; board elements beyond it are ignored for placement. */
export const MAX_COORD = 1_000_000;
/** A board coordinate or distance; bounded so a typo like 1e308 can't break rendering or placement. */
const coord = z.number().min(-MAX_COORD).max(MAX_COORD);

const endSchema = z.union([refSchema, strict("{x, y}", { x: coord, y: coord }).describe("A board point.")], {
  error: `An arrow end is ${refForms}, or a point {x, y}.`,
});

const styleSchema = strict(
  "style",
  {
    strokeColor: z.string().max(64).optional().describe('CSS colour, e.g. "#e03131".'),
    backgroundColor: z.string().max(64).optional().describe('Fill colour, e.g. "#ffec99"; default "transparent".'),
    fillStyle: z.enum(["hachure", "cross-hatch", "solid"]).optional(),
    strokeWidth: z
      .union([z.literal(1), z.literal(2), z.literal(4)], { error: "strokeWidth is 1 (thin), 2 or 4 (bold)." })
      .optional(),
    strokeStyle: z.enum(["solid", "dashed", "dotted"]).optional(),
    roughness: z
      .union([z.literal(0), z.literal(1), z.literal(2)], {
        error: "roughness is 0 (clean), 1 (sketchy) or 2 (very sketchy).",
      })
      .optional(),
    opacity: z.number().int().min(0).max(100).optional(),
    fontSize: z.number().min(8).max(120).optional().describe("Default 20."),
    font: z.enum(["hand", "normal", "code"]).optional().describe("Default hand."),
  },
  { fontFamily: "font (hand, normal or code)", color: "strokeColor", fill: "backgroundColor" },
).describe("Optional Excalidraw style.");

const itemRef = z.string().min(1).max(64).optional().describe("A name for this item, so other items can use {ref}.");
const nearSchema = strict(
  "near",
  {
    to: refSchema,
    side: z.enum(["right", "left", "above", "below"]).optional().describe("Default right."),
    gap: z.number().min(0).max(2000).optional().describe("Default 80."),
  },
  { id: "to: {id}", ref: "to: {ref}", text: "to: {text}" },
).describe("Place next to another element (further out if that spot is taken).");
const textSchema = z.string().max(2000);

export const itemSchema = z.discriminatedUnion(
  "type",
  [
    strict(
      "shape",
      {
        type: z.enum(["rectangle", "ellipse", "diamond"]),
        ref: itemRef,
        label: textSchema.optional().describe("Text inside the shape; the shape is sized to fit it."),
        x: coord.optional().describe("Top-left corner (with y). Omit x, y and near to place it automatically."),
        y: coord.optional(),
        width: z.number().positive().max(10_000).optional(),
        height: z.number().positive().max(10_000).optional(),
        near: nearSchema.optional(),
        style: styleSchema.optional(),
      },
      { text: "label" },
    ),
    strict(
      "text",
      {
        type: z.literal("text"),
        ref: itemRef,
        text: textSchema.min(1),
        x: coord.optional().describe("Top-left corner (with y)."),
        y: coord.optional(),
        near: nearSchema.optional(),
        style: styleSchema.optional(),
      },
      { label: "text" },
    ),
    strict(
      "arrow",
      {
        type: z.enum(["arrow", "line"]),
        ref: itemRef,
        from: endSchema,
        to: endSchema,
        via: z
          .array(z.tuple([coord, coord]))
          .max(50)
          .optional()
          .describe("Board points to pass through."),
        label: textSchema.optional().describe("Arrows only."),
        style: styleSchema.optional(),
      },
      { start: "from", end: "to", source: "from", target: "to", points: "via", text: "label" },
    ),
  ],
  { error: 'type is "rectangle", "ellipse", "diamond", "text", "arrow" or "line".' },
);

export const updateSchema = strict(
  "update",
  {
    id: z.string().min(1),
    x: coord.optional().describe("New top-left x."),
    y: coord.optional(),
    dx: coord.optional().describe("Move right by this much (instead of x)."),
    dy: coord.optional().describe("Move down by this much (instead of y)."),
    width: z.number().positive().max(10_000).optional(),
    height: z.number().positive().max(10_000).optional(),
    label: textSchema
      .optional()
      .describe('New label of a shape or arrow, or new content of a text; "" removes a label.'),
    text: textSchema.optional().describe("Same as label."),
    style: styleSchema.optional(),
    accept: z.literal(true).optional().describe("Turn a proposal into a normal element."),
  },
  { proposal: "accept" },
);

export type Ref = z.infer<typeof refSchema>;
export type End = z.infer<typeof endSchema>;
export type StyleInput = z.infer<typeof styleSchema>;
export type AgentItem = z.infer<typeof itemSchema>;
export type AgentUpdate = z.infer<typeof updateSchema>;

// --- Planning ------------------------------------------------------------------

/** What the planner knows about the board. */
export interface BoardView {
  /** Live elements in z-order. */
  elements: readonly BoardElement[];
  /** What the user's window shows, when a window has the board open. */
  viewport?: Box;
}

export interface PlanOptions {
  now?: number;
  newId?: () => string;
}

/** A planned change; the deadline is added when it is sent. */
export type Change = Omit<ApplyParams, "deadline">;

export interface CreatePlan {
  params: Change;
  /** Created element id → the ref the agent gave it. */
  refs: Map<string, string>;
}

/** add_elements: new elements in the agent colour, optionally as proposals. */
export function planAdd(
  view: BoardView,
  args: { elements: AgentItem[]; proposal?: boolean },
  options: PlanOptions = {},
): CreatePlan {
  const create = planCreate(view, new Set(), args.elements, { op: "add", proposal: args.proposal === true }, options);
  const toast = `An agent ${args.proposal ? "suggested" : "added"} ${count(create.elements.length, "element")}`;
  return { params: { create: create.elements, update: [], delete: [], toast }, refs: create.refs };
}

/**
 * replace_elements: delete `deleteIds` and create the items, in one step
 * (tidying strokes into clean shapes). Never a proposal: the deletes are real.
 */
export function planReplace(
  view: BoardView,
  deleteIds: readonly string[],
  elements: AgentItem[],
  options: PlanOptions = {},
): CreatePlan {
  if (deleteIds.length === 0) {
    throw new Error(
      "The delete filters matched no elements, so nothing was changed. Check the ids or bbox with get_elements, or use add_elements to only add.",
    );
  }
  const create = planCreate(
    view,
    withLabels(view.elements, deleteIds),
    elements,
    { op: "replace", proposal: false },
    options,
  );
  const toast = `An agent tidied ${count(deleteIds.length, "stroke")} into ${count(create.elements.length, "element")}`;
  return { params: { create: create.elements, update: [], delete: [...deleteIds], toast }, refs: create.refs };
}

/** update_elements: checked changes to live elements. */
export function planUpdate(view: BoardView, updates: readonly AgentUpdate[]): Change {
  const byId = new Map(view.elements.map((e) => [e.id, e]));
  const seen = new Set<string>();
  const planned = updates.map((u): ElementUpdate => {
    const el = liveTarget(byId, u.id);
    if (seen.has(el.id)) throw new Error(`Element ${el.id} is updated twice; combine its changes into one update.`);
    seen.add(el.id);
    return planOneUpdate(el, u);
  });
  return { create: [], update: planned, delete: [], toast: `An agent updated ${count(planned.length, "element")}` };
}

const LINEAR: ReadonlySet<string> = new Set(["arrow", "line", "freedraw"]);
const LABELLED: ReadonlySet<string> = new Set(["rectangle", "ellipse", "diamond", "arrow", "text"]);

function planOneUpdate(el: BoardElement, u: AgentUpdate): ElementUpdate {
  if (u.x !== undefined && u.dx !== undefined) throw new Error(`Update of ${el.id}: give x or dx, not both.`);
  if (u.y !== undefined && u.dy !== undefined) throw new Error(`Update of ${el.id}: give y or dy, not both.`);
  if (u.label !== undefined && u.text !== undefined && u.label !== u.text) {
    throw new Error(`Update of ${el.id}: label and text mean the same thing; give one.`);
  }
  // dx/dy stay relative: the browser applies them to wherever the element is by then.
  const { label, text, style, accept, ...geometry } = u;
  const out: ElementUpdate = { ...geometry, id: el.id };
  const newText = label ?? text;
  if (newText !== undefined) out.text = newText;
  if (style) out.style = toStyle(style);
  if (accept) out.accept = true;

  const moves = u.x !== undefined || u.y !== undefined || u.dx !== undefined || u.dy !== undefined;
  const resizes = u.width !== undefined || u.height !== undefined;
  const bound = boundEnds(el);
  if (moves && bound.length > 0) {
    throw new Error(
      `${el.id} is an arrow attached to ${bound.join(" and ")}: it follows the shapes it connects, so move those shapes instead.`,
    );
  }
  if (resizes && el.type === "text") {
    throw new Error(`${el.id} is a text, which is sized by its content: change style.fontSize instead.`);
  }
  if (resizes && LINEAR.has(el.type)) {
    throw new Error(
      `${el.id} is ${article(el.type)}, which can't be resized: move it, or delete it and draw a new one.`,
    );
  }
  if (newText !== undefined && !LABELLED.has(el.type)) {
    throw new Error(
      `${el.id} is ${article(el.type)}, which has no text. Labels go on rectangles, ellipses, diamonds and arrows.`,
    );
  }
  if (newText === "" && el.type === "text") throw new Error(`To remove text ${el.id}, delete it with delete_elements.`);
  if (accept && !isProposal(el)) throw new Error(`${el.id} is not a proposal, so there is nothing to accept.`);
  if (Object.keys(out).length === 1) throw new Error(`Update of ${el.id} changes nothing.`);
  return out;
}

/** Ids of the elements an arrow is bound to. */
function boundEnds(el: BoardElement): string[] {
  const a = el as { startBinding?: { elementId: string } | null; endBinding?: { elementId: string } | null };
  return [a.startBinding?.elementId, a.endBinding?.elementId].filter((id): id is string => !!id);
}

function isProposal(el: BoardElement): boolean {
  return (el as { customData?: { napkin?: { proposal?: unknown } } | null }).customData?.napkin?.proposal === true;
}

// --- Deleting ------------------------------------------------------------------

/** The filters delete_elements and replace_elements accept. `bbox` picks elements entirely inside it. */
export interface DeleteFilter {
  scope?: "all" | "viewport" | "selection";
  ids?: string[];
  bbox?: BBox;
  types?: string[];
  author?: "user" | "agent";
}

/** A delete must say what it covers; scope "all" is accepted as a deliberate "everything". */
export function requireDeleteFilter(filter: DeleteFilter): void {
  const given = filter.scope !== undefined || filter.ids || filter.bbox || filter.types || filter.author;
  if (!given) {
    throw new Error(
      'Say what to delete: ids, bbox, scope ("selection" or "viewport"), types or author. To clear the whole board, pass scope "all".',
    );
  }
}

/**
 * Ids to delete among the elements a region picked, narrowed by type and
 * author. Labels whose shape is deleted are left out: they go with it.
 */
export function selectDeletions(picked: readonly BoardElement[], filter: DeleteFilter): string[] {
  const chosen = picked.filter(
    (e) => (!filter.types || filter.types.includes(e.type)) && (!filter.author || authorOf(e) === filter.author),
  );
  const ids = new Set(chosen.map((e) => e.id));
  return chosen
    .filter((e) => !(e.type === "text" && e.containerId !== null && ids.has(e.containerId)))
    .map((e) => e.id);
}

/** delete_elements: the ids a region and filters selected (see selectDeletions). */
export function planDelete(ids: readonly string[]): Change {
  return { create: [], update: [], delete: [...ids], toast: `An agent deleted ${count(ids.length, "element")}` };
}

/** The ids plus the labels bound to them (deleted along with them). */
function withLabels(elements: readonly BoardElement[], ids: readonly string[]): Set<string> {
  const out = new Set(ids);
  for (const e of elements) if (e.type === "text" && e.containerId !== null && out.has(e.containerId)) out.add(e.id);
  return out;
}

// --- Creating ------------------------------------------------------------------

/** Excalidraw FONT_FAMILY ids. */
const FONTS = { hand: 5, normal: 6, code: 8 } as const;
const AGENT_COLOR = "#1971c2";
const DEFAULT_COLOR = "#1e1e1e";
const DEFAULT_FONT_SIZE = 20;
const DEFAULT_GAP = 80;
/** Clearance kept around existing elements when placing new ones. */
const CLEARANCE = 20;
/** Spots tried before settling for one that only avoids this call's own items. */
const MAX_STEPS = 50;
const ROW_LENGTH = 5;

export function toStyle(input: StyleInput): ElementStyle {
  const { font, ...rest } = input;
  return { ...rest, ...(font ? { fontFamily: FONTS[font] } : {}) };
}

/** New elements for the items; `deleted` (with their labels) are gone by the time they are drawn. */
function planCreate(
  view: BoardView,
  deleted: ReadonlySet<string>,
  items: readonly AgentItem[],
  how: { op: NapkinMeta["op"]; proposal: boolean },
  options: PlanOptions,
): { elements: NewElement[]; refs: Map<string, string> } {
  if (items.length === 0) throw new Error("Give at least one element to draw.");
  const newId = options.newId ?? defaultId;
  const meta: NapkinMeta = {
    author: "agent",
    op: how.op,
    at: options.now ?? Date.now(),
    ...(how.proposal ? { proposal: true } : {}),
  };
  const strokeColor = how.op === "add" ? AGENT_COLOR : DEFAULT_COLOR;

  // Ids first, so items can refer to items later in the list.
  const ids = items.map(() => newId());
  const refIndex = new Map<string, number>();
  items.forEach((item, i) => {
    if (item.ref === undefined) return;
    if (refIndex.has(item.ref)) throw new Error(`ref "${item.ref}" is used by two items; refs must be unique.`);
    refIndex.set(item.ref, i);
  });

  const survivors = view.elements.filter((e) => !deleted.has(e.id));
  const gone = view.elements.filter((e) => deleted.has(e.id));
  const resolver = new Resolver(survivors, gone, items, ids, refIndex);
  const placer = new Placer(survivors, view.viewport, resolver, items, ids);

  const elements = items.map((item, i): NewElement => {
    const id = ids[i]!;
    const where = `Item ${describeItem(item, i)}`;
    const style = { strokeColor, ...toStyle(item.style ?? {}) };
    if (item.type === "arrow" || item.type === "line") {
      if (item.type === "line" && item.label)
        throw new Error(`${where}: lines can't carry a label; use an arrow, or add a text item.`);
      const start = resolver.end(item.from, `${where} from`);
      const end = resolver.end(item.to, `${where} to`);
      if ("id" in start && "id" in end && start.id === end.id) {
        throw new Error(`${where} starts and ends at the same element ${start.id}.`);
      }
      return {
        id,
        type: item.type,
        start,
        end,
        ...(item.via?.length ? { via: item.via } : {}),
        ...(item.label ? { label: item.label } : {}),
        style,
        meta,
      };
    }
    const box = placer.box(i);
    if (item.type === "text") return { id, type: "text", x: box.x, y: box.y, text: item.text, style, meta };
    return { id, type: item.type, ...box, ...(item.label ? { label: item.label } : {}), style, meta };
  });

  const refs = new Map<string, string>();
  for (const [ref, i] of refIndex) refs.set(ids[i]!, ref);
  return { elements, refs };
}

/** 20 url-safe characters. */
function defaultId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 20);
}

function describeItem(item: AgentItem, i: number): string {
  return item.ref !== undefined ? `"${item.ref}"` : `#${i + 1} (${item.type})`;
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function article(type: string): string {
  const name = type === "freedraw" ? "pen stroke" : type;
  return /^[aeiou]/.test(name) ? `an ${name}` : `a ${name}`;
}

// --- References ------------------------------------------------------------------

type Target = { kind: "element"; element: BoardElement } | { kind: "item"; index: number };

/** Resolves {id}, {ref} and {text} against the board and the items of this call. */
class Resolver {
  private readonly byId: Map<string, BoardElement>;
  private named?: Named[];

  constructor(
    private readonly elements: readonly BoardElement[],
    /** Elements this call deletes: never a valid target. */
    private readonly gone: readonly BoardElement[],
    private readonly items: readonly AgentItem[],
    private readonly ids: readonly string[],
    private readonly refIndex: ReadonlyMap<string, number>,
  ) {
    this.byId = new Map(elements.map((e) => [e.id, e]));
  }

  target(ref: Ref, where: string): Target {
    if ("ref" in ref) {
      const index = this.refIndex.get(ref.ref);
      if (index === undefined) {
        const known = [...this.refIndex.keys()];
        throw new Error(
          `${where}: no item has ref "${ref.ref}". ` +
            (known.length ? `Refs in this call: ${known.join(", ")}.` : "No item in this call has a ref."),
        );
      }
      return { kind: "item", index };
    }
    if ("id" in ref) {
      if (this.gone.some((e) => e.id === ref.id)) throw deletedError(where, `element ${ref.id}`);
      return { kind: "element", element: liveTarget(this.byId, ref.id, where) };
    }
    return this.byText(ref.text, where);
  }

  /** An arrow or line end. */
  end(end: End, where: string): LinkEnd {
    if ("x" in end) return { x: end.x, y: end.y };
    const t = this.target(end, where);
    if (t.kind === "element") return { id: t.element.id };
    const item = this.items[t.index]!;
    if (item.type === "arrow" || item.type === "line") {
      throw new Error(
        `${where}: "${item.ref}" is ${article(item.type)}; arrows connect shapes and text, not other arrows.`,
      );
    }
    return { id: this.ids[t.index]! };
  }

  /** The one board element or item of this call whose label or text reads `wanted`. */
  private byText(wanted: string, where: string): Target {
    const key = normalize(wanted);
    let onBoard = this.namedElements().filter((n) => normalize(n.label) === key);
    // Free text inside a matching shape is that shape's label: the shape is meant.
    const shapes = onBoard.filter((m) => m.element.type !== "text");
    onBoard = onBoard.filter((m) => m.element.type !== "text" || !shapes.some((s) => centreInside(m.box, s.box)));
    const inCall = this.items.flatMap((item, index) => {
      const label =
        item.type === "text" ? item.text : item.type === "arrow" || item.type === "line" ? undefined : item.label;
      return label !== undefined && normalize(label) === key ? [index] : [];
    });

    const matches: Target[] = [
      ...onBoard.map((m): Target => ({ kind: "element", element: m.element })),
      ...inCall.map((index): Target => ({ kind: "item", index })),
    ];
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      const list = [
        ...onBoard.map((m) => `${m.element.type} ${m.element.id} at [${roundBBox(m.box).join(",")}]`),
        ...inCall.map((i) => `item ${describeItem(this.items[i]!, i)} of this call`),
      ].join("; ");
      throw new Error(
        `${where}: {text: "${wanted}"} matches ${matches.length} elements: ${list}. Use {id} or {ref} instead.`,
      );
    }
    if (this.gone.some((e) => normalize((e as { text?: string }).text ?? "") === key)) {
      throw deletedError(where, `"${wanted}"`);
    }
    const labels = [...new Set(this.namedElements().map((n) => n.label))].slice(0, 20);
    throw new Error(
      `${where}: no shape or text reads "${wanted}". ` +
        (labels.length
          ? `Labels on the board: ${labels.map((l) => JSON.stringify(l)).join(", ")}.`
          : "The board has no labelled shapes or text.") +
        " Use {id} for unlabelled elements (see get_elements).",
    );
  }

  /**
   * Shapes with a label (from the diagram graph, so text written inside a
   * hand-drawn shape counts) and free text.
   */
  private namedElements(): Named[] {
    if (this.named) return this.named;
    const byId = new Map<string, Named>();
    for (const n of extractGraph(this.elements).nodes) {
      const element = this.byId.get(n.id);
      if (element && n.label) byId.set(n.id, { element, label: n.label, box: elementBBox(element) });
    }
    for (const e of this.elements) {
      const label = (e as { text?: string }).text;
      if (e.type === "text" && e.containerId === null && label && !byId.has(e.id)) {
        byId.set(e.id, { element: e, label, box: elementBBox(e) });
      }
    }
    return (this.named = [...byId.values()]);
  }
}

interface Named {
  element: BoardElement;
  label: string;
  box: BBox;
}

function deletedError(where: string, what: string): Error {
  return new Error(`${where}: ${what} is deleted by this call; point at one of the new items with {ref} instead.`);
}

function normalize(s: string): string {
  return s.trim().replace(/\s+/g, " ").toLowerCase();
}

function centreInside(inner: BBox, outer: BBox): boolean {
  const cx = inner.x + inner.width / 2;
  const cy = inner.y + inner.height / 2;
  return cx >= outer.x && cx <= outer.x + outer.width && cy >= outer.y && cy <= outer.y + outer.height;
}

/** A live element by id; a label's id means its shape. */
function liveTarget(byId: ReadonlyMap<string, BoardElement>, id: string, where?: string): BoardElement {
  const el = byId.get(id);
  if (!el) {
    const message = `there is no element ${id} on the board. Read the current ids with get_elements.`;
    throw new Error(where ? `${where}: ${message}` : message[0]!.toUpperCase() + message.slice(1));
  }
  if (el.type === "text" && el.containerId !== null) return byId.get(el.containerId) ?? el;
  return el;
}

// --- Sizes and placement -----------------------------------------------------------

type Placeable = Extract<AgentItem, { type: "rectangle" | "ellipse" | "diamond" | "text" }>;

const SHAPE_SCALE = { rectangle: 1, ellipse: 1.4, diamond: 1.6 } as const;

/**
 * Size of a new shape or text without a browser to measure it: characters
 * 0.6 × fontSize wide, lines 1.25 × fontSize tall. A shape fits its label
 * with padding (wrapping past 320 px); ellipses and diamonds are larger
 * because their label area is smaller. The browser measures the real text.
 */
export function estimateSize(item: Placeable): Size {
  const f = item.style?.fontSize ?? DEFAULT_FONT_SIZE;
  const charWidth = 0.6 * f;
  const lineHeight = 1.25 * f;
  if (item.type === "text") {
    const lines = item.text.split("\n");
    return {
      width: Math.ceil(Math.max(...lines.map((l) => l.length)) * charWidth),
      height: Math.ceil(lines.length * lineHeight),
    };
  }
  const lines = (item.label ?? "").split("\n");
  const maxText = 320 - 40;
  const longest = Math.max(...lines.map((l) => l.length)) * charWidth;
  const rows =
    longest > maxText
      ? lines.reduce((n, l) => n + Math.max(1, Math.ceil((l.length * charWidth) / maxText)), 0)
      : lines.length;
  const scale = SHAPE_SCALE[item.type];
  return {
    width: item.width ?? Math.ceil(Math.min(320, Math.max(120, longest + 40)) * scale),
    height: item.height ?? Math.ceil(Math.max(70, rows * lineHeight + 30) * scale),
  };
}

interface Size {
  width: number;
  height: number;
}

/** Spots rightwards from the anchor, in rows of five. */
function rows(anchor: Point, size: Size): (n: number) => Point {
  return (n) => ({
    x: anchor.x + (n % ROW_LENGTH) * (size.width + DEFAULT_GAP),
    y: anchor.y + Math.floor(n / ROW_LENGTH) * (size.height + DEFAULT_GAP),
  });
}

function withinReach(b: BBox): boolean {
  return [b.x, b.y, b.x + b.width, b.y + b.height].every((v) => Number.isFinite(v) && Math.abs(v) <= MAX_COORD);
}

interface Obstacle {
  id: string;
  box: BBox;
  /** Strokes, lines and arrows: judged by their path, not their (mostly empty) bbox. */
  path?: [number, number][];
  /** An item of this call: never overlapped, even when the board is crowded. */
  own: boolean;
}

/** Places shapes and text in item order (or earlier, when another item is placed near them). */
class Placer {
  private readonly placed = new Map<number, BBox>();
  private readonly placing = new Set<number>();
  private readonly obstacles = new Grid();

  /** Bounds of what is on the board (within reach), for "right of all content". */
  private readonly content: BBox | null;

  constructor(
    elements: readonly BoardElement[],
    private readonly viewport: Box | undefined,
    private readonly resolver: Resolver,
    private readonly items: readonly AgentItem[],
    private readonly ids: readonly string[],
  ) {
    const boxes: BBox[] = [];
    for (const e of elements) {
      const box = elementBBox(e);
      if (!withinReach(box)) continue; // a stray element far out (or broken) must not steer placement
      boxes.push(box);
      // Frames hold things; placing into one is fine.
      if (e.type !== "frame")
        this.obstacles.add({ id: e.id, box, ...(LINEAR.has(e.type) ? { path: absolutePoints(e) } : {}), own: false });
    }
    this.content = unionBBox(boxes);
  }

  box(i: number): BBox {
    const done = this.placed.get(i);
    if (done) return done;
    const item = this.items[i] as Placeable;
    if (this.placing.has(i)) {
      throw new Error(
        `Item ${describeItem(item, i)} is placed near itself through other items; give one of them x and y.`,
      );
    }
    this.placing.add(i);
    const size = estimateSize(item);
    const at = this.position(item, i, size);
    const box = { x: Math.round(at.x), y: Math.round(at.y), ...size };
    this.placing.delete(i);
    this.placed.set(i, box);
    this.obstacles.add({ id: this.ids[i]!, box, own: true });
    return box;
  }

  private position(item: Placeable, i: number, size: Size): Point {
    const where = `Item ${describeItem(item, i)}`;
    if (item.x !== undefined || item.y !== undefined) {
      if (item.x === undefined || item.y === undefined) throw new Error(`${where}: give both x and y, or neither.`);
      if (item.near) throw new Error(`${where}: give x and y, or near, not both.`);
      return { x: item.x, y: item.y };
    }
    if (item.near) return this.near(item.near, where, size);
    return this.auto(size);
  }

  /** Beside the target, centred on it, stepping further out while the spot is taken. */
  private near(near: NonNullable<Placeable["near"]>, where: string, size: Size): Point {
    const target = this.resolver.target(near.to, `${where} near`);
    let targetId: string;
    let t: BBox;
    if (target.kind === "item") {
      const other = this.items[target.index]!;
      if (other.type === "arrow" || other.type === "line") {
        throw new Error(`${where}: can't be placed near ${article(other.type)}; place it near a shape or text.`);
      }
      t = this.box(target.index);
      targetId = this.ids[target.index]!;
    } else {
      t = elementBBox(target.element);
      targetId = target.element.id;
    }
    // The target, what encloses it (a frame, a big outline) and what it holds (its label) never push the new shape away.
    const ignore = new Set([targetId]);
    for (const o of this.obstacles.around(t))
      if (!o.own && (containsBox(o.box, t) || containsBox(t, o.box))) ignore.add(o.id);

    const gap = near.gap ?? DEFAULT_GAP;
    const cx = t.x + t.width / 2 - size.width / 2;
    const cy = t.y + t.height / 2 - size.height / 2;
    const [start, step] = {
      right: [
        { x: t.x + t.width + gap, y: cy },
        { x: size.width + gap, y: 0 },
      ],
      left: [
        { x: t.x - gap - size.width, y: cy },
        { x: -(size.width + gap), y: 0 },
      ],
      above: [
        { x: cx, y: t.y - gap - size.height },
        { x: 0, y: -(size.height + gap) },
      ],
      below: [
        { x: cx, y: t.y + t.height + gap },
        { x: 0, y: size.height + gap },
      ],
    }[near.side ?? "right"] as [Point, Point];
    return this.firstFree((n) => ({ x: start.x + n * step.x, y: start.y + n * step.y }), size, ignore);
  }

  /**
   * Centred in the user's view, else right of everything on the board (or at
   * the origin of an empty one); then rightwards along rows of five until free.
   */
  private auto(size: Size): Point {
    const v = this.viewport;
    const anchor = v
      ? { x: v.x + v.width / 2 - size.width / 2, y: v.y + v.height / 2 - size.height / 2 }
      : this.rightOfContent();
    return this.firstFree(rows(anchor, size), size, new Set());
  }

  private rightOfContent(): Point {
    return this.content ? { x: this.content.x + this.content.width + DEFAULT_GAP, y: this.content.y } : { x: 0, y: 0 };
  }

  /**
   * The first spot in the sequence clear of everything. On a board too
   * crowded for that: right of all content, in rows past this call's own
   * items (only they are avoided there, and the rows go on, so a spot is found).
   */
  private firstFree(spot: (n: number) => Point, size: Size, ignore: ReadonlySet<string>): Point {
    for (let n = 0; n < MAX_STEPS; n++) {
      const p = spot(n);
      if (this.isFree({ ...p, ...size }, ignore, true)) return p;
    }
    const beyond = rows(this.rightOfContent(), size);
    for (let n = 0; ; n++) {
      const p = beyond(n);
      if (this.isFree({ ...p, ...size }, ignore, false)) return p;
    }
  }

  private isFree(box: BBox, ignore: ReadonlySet<string>, avoidBoard: boolean): boolean {
    return !this.obstacles.around(box).some((o) => {
      if (ignore.has(o.id) || (!o.own && !avoidBoard)) return false;
      if (!overlaps(box, inflate(o.box, CLEARANCE))) return false;
      if (o.path) return distanceBoxToPolyline(box, o.path) < CLEARANCE;
      // Well inside a board shape's bounds is fine: it is a container (a group box, a big image).
      return o.own || !containsBox(o.box, inflate(box, CLEARANCE));
    });
  }
}

const CELL = 256;
/** Obstacles larger than this many cells a side are kept in one list, checked for every spot. */
const MAX_CELLS = 16;

/** Obstacles bucketed by area, so a spot is checked against its neighbours only (boards hold thousands of strokes). */
class Grid {
  private readonly cells = new Map<string, Obstacle[]>();
  private readonly large: Obstacle[] = [];

  add(o: Obstacle): void {
    const r = cellRange(inflate(o.box, CLEARANCE));
    if (!withinReach(o.box) || r.x1 - r.x0 > MAX_CELLS || r.y1 - r.y0 > MAX_CELLS) {
      this.large.push(o);
      return;
    }
    for (let cx = r.x0; cx <= r.x1; cx++) {
      for (let cy = r.y0; cy <= r.y1; cy++) {
        const key = `${cx},${cy}`;
        const cell = this.cells.get(key);
        if (cell) cell.push(o);
        else this.cells.set(key, [o]);
      }
    }
  }

  /** Obstacles that may come within the clearance of the box (some more than once). */
  around(box: BBox): Obstacle[] {
    const r = cellRange(box);
    const out = [...this.large];
    // A far-out or huge box: look at everything rather than walk cells.
    if (!withinReach(box) || (r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1) > 4 * MAX_CELLS * MAX_CELLS) {
      for (const cell of this.cells.values()) out.push(...cell);
      return out;
    }
    for (let cx = r.x0; cx <= r.x1; cx++) {
      for (let cy = r.y0; cy <= r.y1; cy++) out.push(...(this.cells.get(`${cx},${cy}`) ?? []));
    }
    return out;
  }
}

function cellRange(b: BBox): { x0: number; y0: number; x1: number; y1: number } {
  return {
    x0: Math.floor(b.x / CELL),
    y0: Math.floor(b.y / CELL),
    x1: Math.floor((b.x + b.width) / CELL),
    y1: Math.floor((b.y + b.height) / CELL),
  };
}

function inflate(b: BBox, by: number): BBox {
  return { x: b.x - by, y: b.y - by, width: b.width + 2 * by, height: b.height + 2 * by };
}

/** Strict overlap: boxes that only touch are fine. */
function overlaps(a: BBox, b: BBox): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}
