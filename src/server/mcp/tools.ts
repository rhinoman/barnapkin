// MCP read tools, and the helpers the write tools (writes.ts) share. Each
// handler is a plain function of its arguments and the daemon's store and hub,
// so it can be tested without HTTP. Reads come from the daemon's memory; only
// get_snapshot needs a browser window (to render).
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { compactElements, type PointDetail } from "../../shared/compact.js";
import { containsBox, elementBBox, intersects, type BBox } from "../../shared/geometry.js";
import { extractGraph, toMermaid } from "../../shared/graph.js";
import { DEFAULT_BOARD, snapshotResultSchema, type BoardElement } from "../../shared/protocol.js";
import type { Board, BoardStore } from "../boards.js";
import { NoBrowserError, type Hub } from "../hub.js";

export interface ToolContext {
  store: BoardStore;
  hub: Hub;
  /** URL of the web board as the user opens it (the Vite server in development). */
  boardUrl: (board: string) => string;
  /** How long a write may take, queueing included (default 15 s; shorter in tests). */
  applyTimeoutMs?: number;
}

export type Scope = "all" | "viewport" | "selection";

/** Which part of the board a read covers. All given filters must match. */
export interface Region {
  scope?: Scope;
  ids?: string[];
  bbox?: BBox;
}

export interface BoardArgs {
  board?: string;
}

/**
 * The board a call is about: the one asked for, else the one the user last
 * focused, else main. A board asked for by name must exist, so a typo is
 * reported instead of silently reading (and listing) a new empty board.
 */
export async function resolveBoard(ctx: ToolContext, args: BoardArgs): Promise<Board> {
  // The default board needs no file yet: it is what the user gets on first open.
  if (args.board !== undefined && args.board !== DEFAULT_BOARD) {
    const boards = await ctx.store.list();
    if (!boards.includes(args.board)) {
      throw new Error(
        `There is no board "${args.board}". Boards: ${boards.join(", ") || "none yet"}. ` +
          `Opening ${ctx.boardUrl(args.board)} in a browser creates it.`,
      );
    }
  }
  return ctx.store.open(args.board ?? ctx.hub.activeBoard() ?? DEFAULT_BOARD);
}

/**
 * Upper bound on a get_elements answer, in characters (~15k tokens), so that
 * a board full of pen strokes stays within what agents accept from a tool.
 */
export const MAX_OUTPUT_CHARS = 50_000;

export async function listBoards(ctx: ToolContext): Promise<CallToolResult> {
  const active = ctx.hub.activeBoard();
  const boards = [];
  for (const name of await ctx.store.list()) {
    const entry = { name, url: ctx.boardUrl(name), viewers: ctx.hub.viewers(name), active: name === active };
    try {
      const board = await ctx.store.open(name);
      boards.push({ ...entry, elements: board.liveElements().length, file: board.file });
    } catch (err) {
      boards.push({ ...entry, error: (err as Error).message });
    }
  }
  return json({ boards, default: active ?? DEFAULT_BOARD });
}

export interface GetElementsArgs extends BoardArgs, Region {
  types?: string[];
  author?: "user" | "agent";
  points?: PointDetail;
  /** Where to continue a truncated answer: the nextCursor it returned. */
  cursor?: number;
}

export async function getElements(ctx: ToolContext, args: GetElementsArgs): Promise<CallToolResult> {
  const board = await resolveBoard(ctx, args);
  const picked = pickRegion(ctx, board, args);
  if ("error" in picked) return error(picked.error);
  const presence = ctx.hub.presence(board.name);
  // Filtered after compacting, so a shape or arrow still gets the label of its (text) bound element.
  const compact = compactElements(picked.elements, { points: args.points ?? "auto" }).filter(
    (e) => (!args.types || args.types.includes(e.type)) && (!args.author || e.author === args.author),
  );
  const start = Math.min(args.cursor ?? 0, compact.length);
  const page = [];
  let size = 0;
  for (const element of compact.slice(start)) {
    size += JSON.stringify(element).length + 1;
    if (page.length > 0 && size > MAX_OUTPUT_CHARS) break;
    page.push(element);
  }
  const next = start + page.length;
  return json({
    board: board.name,
    count: compact.length,
    elements: page,
    ...(next < compact.length || start > 0
      ? {
          truncated: {
            from: start,
            returned: page.length,
            ...(next < compact.length ? { nextCursor: next } : {}),
            hint: "The answer was split to keep it small: call again with cursor=nextCursor, or narrow it with types, ids, bbox or scope.",
          },
        }
      : {}),
    // What the user is looking at and has selected, when a window has the board open.
    // Capped like the elements: selecting everything on a big board is normal.
    selection: presence ? selectionSummary(presence.selectedIds) : null,
    viewport: presence?.viewport ?? null,
    ...emptyHint(board),
  });
}

export interface GetGraphArgs extends BoardArgs, Region {
  format?: "json" | "mermaid" | "both";
}

export async function getGraph(ctx: ToolContext, args: GetGraphArgs): Promise<CallToolResult> {
  const board = await resolveBoard(ctx, args);
  const picked = pickRegion(ctx, board, args);
  if ("error" in picked) return error(picked.error);
  const live = board.liveElements();
  const graph = extractGraph(picked.whole ? live : withLabels(live, picked.elements));
  const format = args.format ?? "both";
  const content: CallToolResult["content"] = [];
  if (format !== "json") content.push({ type: "text", text: toMermaid(graph) });
  if (format !== "mermaid") {
    content.push({ type: "text", text: JSON.stringify({ board: board.name, ...graph, ...emptyHint(board) }) });
  } else if (graph.warnings.length > 0) {
    content.push({ type: "text", text: `Warnings:\n${graph.warnings.map((w) => `- ${w}`).join("\n")}` });
  }
  return { content };
}

export interface GetSnapshotArgs extends BoardArgs, Region {
  maxSize?: number;
  labels?: boolean;
  /** Write the PNG to .napkin/snapshots/ and answer with its path instead of the image. */
  saveToFile?: boolean;
}

export const DEFAULT_SNAPSHOT_SIZE = 1568;
/** How many snapshot files saveToFile keeps; older ones are removed. */
export const KEEP_SNAPSHOT_FILES = 20;

export async function getSnapshot(ctx: ToolContext, args: GetSnapshotArgs): Promise<CallToolResult> {
  const board = await resolveBoard(ctx, args);
  const picked = pickRegion(ctx, board, args);
  if ("error" in picked) return error(picked.error);
  if (picked.elements.length === 0) {
    const what = picked.whole ? `Board "${board.name}" is empty` : "No elements match";
    return text(`${what}; there is nothing to draw.${emptyHint(board).hint ? ` ${emptyHint(board).hint}` : ""}`);
  }
  try {
    const answer = await ctx.hub.request(board.name, "snapshot", {
      ...(picked.whole ? {} : { ids: picked.elements.map((e) => e.id) }),
      maxSize: args.maxSize ?? DEFAULT_SNAPSHOT_SIZE,
      labels: args.labels ?? false,
    });
    // Any local page can join a board, so its answer is checked before an agent sees it.
    const checked = snapshotResultSchema.safeParse(answer);
    if (!checked.success) return error("Snapshot failed: the browser window sent an invalid image.");
    const shot = checked.data;
    let file: string | undefined;
    if (args.saveToFile) {
      try {
        file = await saveSnapshot(join(ctx.store.dir, "snapshots"), board.name, shot.data);
      } catch (err) {
        return error(`Snapshot rendered but could not be saved: ${(err as Error).message}`);
      }
    }
    const info: CallToolResult["content"][number] = {
      type: "text",
      text: JSON.stringify({
        board: board.name,
        ...(file ? { file } : {}),
        width: shot.width,
        height: shot.height,
        // Image pixel (px, py) is scene point (x + px * width / imageWidth, y + py * height / imageHeight).
        sceneBox: roundBox(shot.sceneBox),
        ...(shot.legend ? { legend: shot.legend } : {}),
        ...(shot.untagged
          ? { untagged: `${shot.untagged} elements (pen strokes last) have no tag; use get_elements for their ids.` }
          : {}),
      }),
    };
    // With a file, the image is left out: the point is agents that can't take images in a tool result.
    return { content: file ? [info] : [{ type: "image", data: shot.data, mimeType: "image/png" }, info] };
  } catch (err) {
    if (err instanceof NoBrowserError) {
      return error(
        `Rendering a snapshot needs the board open in a browser. Ask the user to open ${ctx.boardUrl(board.name)} and then retry. ` +
          "get_elements and get_graph work without a browser.",
      );
    }
    return error(`Snapshot failed: ${(err as Error).message}`);
  }
}

/**
 * Writes a snapshot PNG to `dir` as <board>-<UTC timestamp>.png and returns its
 * path. The directory gets a .gitignore so snapshots are never committed, and
 * only the newest KEEP_SNAPSHOT_FILES PNGs are kept.
 */
export async function saveSnapshot(dir: string, board: string, base64: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, ".gitignore"), "*\n", { flag: "wx" }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "EEXIST") throw err;
  });
  // 2026-12-10T05:39:01.881Z → 20261210-053901-881, which sorts by time.
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").replace(".", "-").slice(0, 19);
  let file = join(dir, `${board}-${stamp}.png`);
  for (let n = 2; ; n++) {
    try {
      await writeFile(file, Buffer.from(base64, "base64"), { flag: "wx" });
      break;
    } catch (err) {
      // Two snapshots in the same millisecond: number the second.
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      file = join(dir, `${board}-${stamp}-${n}.png`);
    }
  }
  // Best effort: a snapshot that was saved is reported even if tidying up older ones fails.
  const old = (await readdir(dir).catch(() => []))
    .filter((f) => f.endsWith(".png"))
    .sort(bySnapshotTime)
    .slice(0, -KEEP_SNAPSHOT_FILES);
  await Promise.all(old.map((f) => rm(join(dir, f), { force: true }).catch(() => undefined)));
  return file;
}

/** Orders snapshot file names by their timestamp, whatever the board name. */
function bySnapshotTime(a: string, b: string): number {
  const time = (f: string) => /-(\d{8}-\d{6}-\d{3}(?:-\d+)?)\.png$/.exec(f)?.[1] ?? "";
  return time(a).localeCompare(time(b), undefined, { numeric: true }) || a.localeCompare(b);
}

type Picked = { elements: BoardElement[]; whole: boolean } | { error: string };

/**
 * The live elements a region covers; `whole` when no filter was given. Reads
 * take what overlaps `bbox`; deletes only what lies entirely inside it.
 */
export function pickRegion(
  ctx: ToolContext,
  board: Board,
  region: Region,
  bbox: "overlapping" | "inside" = "overlapping",
): Picked {
  let elements = board.liveElements();
  let whole = true;
  const scope = region.scope ?? "all";
  if (scope !== "all") {
    const presence = ctx.hub.presence(board.name);
    if (!presence) {
      return { error: `scope "${scope}" needs the board open in a browser: ${ctx.boardUrl(board.name)}` };
    }
    if (scope === "selection") {
      if (presence.selectedIds.length === 0) return { error: "The user has nothing selected on the board." };
      elements = withBoundText(elements, new Set(presence.selectedIds));
    } else {
      elements = elements.filter((e) => intersects(elementBBox(e), presence.viewport));
    }
    whole = false;
  }
  if (region.ids) {
    elements = withBoundText(elements, new Set(region.ids));
    whole = false;
  }
  if (region.bbox) {
    const box = region.bbox;
    if (bbox === "inside") {
      // A label comes only with its shape: a bbox around the middle of a big box must not strip its label.
      const inside = new Set(
        elements.filter((e) => containerOf(e) === null && containsBox(box, elementBBox(e))).map((e) => e.id),
      );
      elements = elements.filter((e) => inside.has(containerOf(e) ?? e.id));
    } else {
      elements = elements.filter((e) => intersects(elementBBox(e), box));
    }
    whole = false;
  }
  return { elements, whole };
}

/** The shape (or arrow) a label belongs to; null for anything that isn't a label. */
function containerOf(e: BoardElement): string | null {
  return e.type === "text" ? e.containerId : null;
}

/** The elements whose ids are given, plus, for frames, what is in them, and the labels of all of those. */
function withBoundText(elements: readonly BoardElement[], ids: ReadonlySet<string>): BoardElement[] {
  const picked = new Set(ids);
  for (const e of elements) if (e.frameId !== null && ids.has(e.frameId)) picked.add(e.id);
  return elements.filter(
    (e) => picked.has(e.id) || (e.type === "text" && e.containerId !== null && picked.has(e.containerId)),
  );
}

/**
 * For graph extraction over part of the board: the picked elements plus any
 * text that could label them (bound to them, or lying inside a picked shape).
 */
function withLabels(live: readonly BoardElement[], picked: readonly BoardElement[]): BoardElement[] {
  const ids = new Set(picked.map((e) => e.id));
  const boxes = picked.filter((e) => e.type !== "text").map(elementBBox);
  return live.filter((e) => {
    if (ids.has(e.id)) return true;
    if (e.type !== "text") return false;
    if (e.containerId !== null) return ids.has(e.containerId);
    const b = elementBBox(e);
    const cx = b.x + b.width / 2;
    const cy = b.y + b.height / 2;
    return boxes.some((s) => cx >= s.x && cx <= s.x + s.width && cy >= s.y && cy <= s.y + s.height);
  });
}

const MAX_SELECTION_IDS = 100;

function selectionSummary(ids: readonly string[]): { count: number; ids: string[]; more?: string } {
  if (ids.length <= MAX_SELECTION_IDS) return { count: ids.length, ids: [...ids] };
  return {
    count: ids.length,
    ids: ids.slice(0, MAX_SELECTION_IDS),
    more: `${ids.length - MAX_SELECTION_IDS} more; use scope "selection" to read them all.`,
  };
}

/** Explains an empty board, so an agent that named the wrong board notices. */
function emptyHint(board: Board): { hint?: string } {
  if (board.liveElements().length > 0) return {};
  return { hint: `Board "${board.name}" has no elements. Use list_boards to see the other boards.` };
}

function roundBox(b: BBox): BBox {
  return { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) };
}

export function json(value: unknown): CallToolResult {
  return text(JSON.stringify(value));
}

function text(value: string): CallToolResult {
  return { content: [{ type: "text", text: value }] };
}

export function error(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}
