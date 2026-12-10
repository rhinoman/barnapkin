// Wire protocol between the napkin daemon and board browsers (WebSocket /ws, JSON).
// Shared by server and web; keep it free of DOM and Excalidraw runtime imports.
import { z } from "zod";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";

export const PROTOCOL_VERSION = 1;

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
]);

export type ClientMessage =
  | { type: "hello"; protocol: number; board: string; clientId: string }
  | { type: "elements"; elements: BoardElement[] };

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
  | { type: "error"; message: string };
