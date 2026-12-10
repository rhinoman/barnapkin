// Wire protocol between the napkin daemon and board browsers (WebSocket /ws, JSON).
// Shared by server and web; keep it free of DOM and Excalidraw runtime imports.
import { z } from "zod";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";

/** Bumped whenever messages change, so an old open tab is told to reload. */
export const PROTOCOL_VERSION = 3;

/** Browsers split larger batches (e.g. a dropped-in file) into several messages. */
export const MAX_ELEMENTS_PER_MESSAGE = 1000;

/** Board names become file names under .napkin/, so they are tightly restricted. */
export const BOARD_NAME_RE = /^[a-z0-9_-]{1,64}$/;
export const DEFAULT_BOARD = "main";

export function isValidBoardName(name: string): boolean {
  return BOARD_NAME_RE.test(name);
}

/** A full Excalidraw element. The server treats it as opaque apart from the merge fields. */
export type BoardElement = ExcalidrawElement;

/** The subset of Excalidraw appState that is persisted with a board. */
export interface PersistedAppState {
  viewBackgroundColor?: string;
  gridSize?: number | null;
}

// --- Browser → server ------------------------------------------------------

/**
 * Elements arriving from a browser are validated only on the fields the server
 * relies on (merge and ordering); everything else passes through untouched.
 */
const wireElement = z.looseObject({
  id: z.string().min(1),
  type: z.string(),
  version: z.number().int(),
  versionNonce: z.number().int(),
  isDeleted: z.boolean(),
  index: z.string().nullable().optional(),
});

const box = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });

export const clientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    protocol: z.number().int(),
    board: z.string().regex(BOARD_NAME_RE),
    clientId: z.string().min(1).max(128),
  }),
  z.object({
    type: z.literal("elements"),
    elements: z.array(wireElement).max(MAX_ELEMENTS_PER_MESSAGE),
  }),
  z.object({
    type: z.literal("presence"),
    focused: z.boolean(),
    visible: z.boolean(),
    // Not capped like element batches: selecting everything on a big board is normal.
    selectedIds: z.array(z.string()),
    viewport: box,
  }),
  z.discriminatedUnion("ok", [
    z.object({ type: z.literal("rpc_result"), rpcId: z.string(), ok: z.literal(true), result: z.unknown() }),
    z.object({ type: z.literal("rpc_result"), rpcId: z.string(), ok: z.literal(false), error: z.string() }),
  ]),
]);

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What a browser window is showing; lets agents talk about "what I'm looking at". */
export interface Presence {
  focused: boolean;
  visible: boolean;
  selectedIds: string[];
  /** The visible part of the board, in scene coordinates. */
  viewport: Box;
}

export type ClientMessage =
  | { type: "hello"; protocol: number; board: string; clientId: string }
  | { type: "elements"; elements: BoardElement[] }
  | ({ type: "presence" } & Presence)
  | { type: "rpc_result"; rpcId: string; ok: true; result: unknown }
  | { type: "rpc_result"; rpcId: string; ok: false; error: string };

// --- Requests the daemon makes of a browser (work that needs Excalidraw) ---

export interface SnapshotParams {
  /** Elements to draw (bound text is added automatically); omit for the whole board. */
  ids?: string[];
  /** Longest image side in pixels. */
  maxSize: number;
  /** Draw a numbered tag next to each element, for referring to elements by number. */
  labels: boolean;
}

export interface SnapshotResult {
  /** Base64 PNG. */
  data: string;
  width: number;
  height: number;
  /** The scene area the image covers; pixel (px, py) is at x + px * width / imageWidth. */
  sceneBox: Box;
  /** Tag number → element id, when labels were requested. */
  legend?: Record<string, string>;
  /** Elements left without a tag because there were too many to tag legibly. */
  untagged?: number;
}

/** Checks a browser's snapshot answer before it is passed on to an agent. */
export const snapshotResultSchema = z.object({
  data: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  sceneBox: box,
  legend: z.record(z.string(), z.string()).optional(),
  untagged: z.number().int().nonnegative().optional(),
});

// --- Agent writes: the "apply" request ---------------------------------------
//
// The daemon plans a write (resolves references, places shapes, expands what a
// delete covers) and the board's primary window applies it as ONE undoable
// scene update: it measures text with Excalidraw, then runs the shared edit
// engine (src/shared/edit.ts) against its live scene, which binds and routes
// arrows, cascades deletes and moves, and assigns z-order.

/** Excalidraw style properties an agent may set (Excalidraw's own field names and values). */
export interface ElementStyle {
  strokeColor?: string;
  backgroundColor?: string;
  fillStyle?: "hachure" | "cross-hatch" | "solid";
  strokeWidth?: number;
  strokeStyle?: "solid" | "dashed" | "dotted";
  /** 0 = clean lines, 1 = sketchy (Excalidraw's default), 2 = very sketchy. */
  roughness?: number;
  /** 0–100. */
  opacity?: number;
  /** Text and labels. */
  fontSize?: number;
  /** Excalidraw FONT_FAMILY id: 5 hand-drawn (Excalifont), 6 normal (Nunito), 8 code (Comic Shanns). */
  fontFamily?: number;
}

/** BarNapkin's record on every element an agent creates, kept in customData.napkin. */
export interface NapkinMeta {
  author: "agent";
  op: "add" | "replace";
  /** When it was written (epoch ms). */
  at: number;
  /** A suggestion: drawn dashed and faded until accepted. */
  proposal?: true;
  /** A proposal's own strokeStyle and opacity, restored when it is accepted (kept by the edit engine). */
  unproposed?: { strokeStyle: string; opacity: number };
}

/** One end of an arrow or line: attached to an element's outline (and bound, for arrows) or a fixed scene point. */
export type LinkEnd = { id: string } | { x: number; y: number };

/** An element to create, fully placed by the daemon. Ids are chosen by the daemon. */
export type NewElement =
  | {
      id: string;
      type: "rectangle" | "ellipse" | "diamond";
      x: number;
      y: number;
      width: number;
      height: number;
      label?: string;
      style: ElementStyle;
      meta: NapkinMeta;
    }
  | { id: string; type: "text"; x: number; y: number; text: string; style: ElementStyle; meta: NapkinMeta }
  | {
      id: string;
      type: "arrow" | "line";
      start: LinkEnd;
      end: LinkEnd;
      /** Absolute scene points the path passes through between its ends. */
      via?: [number, number][];
      label?: string;
      style: ElementStyle;
      meta: NapkinMeta;
    };

/** A change to an existing element. Omitted fields are left alone. */
export interface ElementUpdate {
  id: string;
  /** New top-left corner and size. A shape's label and attached arrows follow it. */
  x?: number;
  y?: number;
  /** A move relative to wherever the element is when the change reaches the board (wins over x/y). */
  dx?: number;
  dy?: number;
  width?: number;
  height?: number;
  style?: ElementStyle;
  /** New label of a shape or arrow, or new content of a text element; "" removes a label. */
  text?: string;
  /** Turn a proposal into an ordinary element (solid, fully opaque). */
  accept?: true;
}

export interface ApplyParams {
  create: NewElement[];
  update: ElementUpdate[];
  /** Ids to delete; their labels go with them and arrows attached to them are detached. */
  delete: string[];
  /** Shown briefly on the board, e.g. "An agent added 3 elements". */
  toast: string;
  /** Epoch ms after which the window must not apply this any more (the daemon has given up waiting). */
  deadline: number;
}

export interface AppliedElement {
  id: string;
  type: string;
  /** [x, y, width, height] after the change, rounded. */
  bbox: [number, number, number, number];
}

export interface ApplyResult {
  created: AppliedElement[];
  updated: AppliedElement[];
  /** Every element deleted, including labels removed with their shape. */
  deleted: string[];
  /** Ids the change referred to that were already gone when it reached the board. */
  missing: string[];
  /** Ids left alone because the user was editing them (typing their text) when the change arrived. */
  busy: string[];
}

const appliedElement = z.object({
  id: z.string(),
  type: z.string(),
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
});

/** Checks a browser's answer to an apply request. */
export const applyResultSchema = z.object({
  created: z.array(appliedElement),
  updated: z.array(appliedElement),
  deleted: z.array(z.string()),
  missing: z.array(z.string()),
  busy: z.array(z.string()),
});

export interface RpcMethods {
  snapshot: { params: SnapshotParams; result: SnapshotResult };
  apply: { params: ApplyParams; result: ApplyResult };
}
export type RpcMethod = keyof RpcMethods;

/** Parse and validate a raw browser message. Returns null if it is malformed. */
export function parseClientMessage(raw: string): ClientMessage | null {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const result = clientMessageSchema.safeParse(json);
  // Validated on the fields the server uses; the rest of each element is opaque.
  return result.success ? (result.data as unknown as ClientMessage) : null;
}

// --- Server → browser ------------------------------------------------------

export type ServerMessage =
  | {
      type: "welcome";
      board: string;
      /** Every element the board holds, including deletion tombstones. */
      elements: BoardElement[];
      appState: PersistedAppState;
    }
  /**
   * Elements the daemon holds: changes relayed from other browsers, or the
   * daemon's winning copy of elements this browser sent that lost the merge.
   */
  | { type: "elements"; elements: BoardElement[] }
  | { [M in RpcMethod]: { type: "rpc"; rpcId: string; method: M; params: RpcMethods[M]["params"] } }[RpcMethod]
  | { type: "error"; message: string };
