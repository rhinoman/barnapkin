// Wire protocol between the napkin daemon and board browsers (WebSocket /ws, JSON).
// Shared by server and web; keep it free of DOM and Excalidraw runtime imports.
import { z } from "zod";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";

/** Bumped whenever messages change, so an old open tab is told to reload. */
export const PROTOCOL_VERSION = 2;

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

export interface RpcMethods {
  snapshot: { params: SnapshotParams; result: SnapshotResult };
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
