// MCP write tools: add, update, delete and replace (tidy) elements. The Op
// Planner (plan-ops.ts) turns a call into one change, reporting mistakes before
// any browser is involved; the board's primary browser window then applies it
// as a single change the user can undo with Ctrl+Z. Writes to one board run
// one at a time, so each is planned against the result of the one before.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { applyResultSchema } from "../../shared/protocol.js";
import type { Board } from "../boards.js";
import { NoBrowserError, RequestCancelledError, RpcTimeoutError, type Hub } from "../hub.js";
import {
  planAdd,
  planDelete,
  planReplace,
  planUpdate,
  requireDeleteFilter,
  selectDeletions,
  type AgentItem,
  type AgentUpdate,
  type BoardView,
  type Change,
  type DeleteFilter,
} from "../plan-ops.js";
import { error, json, pickRegion, resolveBoard, type BoardArgs, type ToolContext } from "./tools.js";

/** How long a write may take from the moment the tool is called, queueing included. */
export const APPLY_TIMEOUT_MS = 15_000;
/** The window stops applying a little before the daemon stops waiting, so a late change is never applied unseen. */
const DEADLINE_MARGIN_MS = 1_000;
/** Time the browser needs: it waits for the user to finish a stroke (up to 3 s), then applies. */
const MIN_SEND_MS = 5_000;
/** How long to wait for a window to open the board when none has it open. */
const BROWSER_WAIT_MS = 5_000;

export interface AddArgs extends BoardArgs {
  elements: AgentItem[];
  proposal?: boolean;
}

export function addElements(ctx: ToolContext, args: AddArgs, signal?: AbortSignal): Promise<CallToolResult> {
  return write(ctx, args, signal, (board) => {
    const plan = planAdd(view(ctx, board), args);
    return { change: plan.params, refs: plan.refs, proposal: args.proposal === true };
  });
}

export interface UpdateArgs extends BoardArgs {
  updates: AgentUpdate[];
}

export function updateElements(ctx: ToolContext, args: UpdateArgs, signal?: AbortSignal): Promise<CallToolResult> {
  return write(ctx, args, signal, (board) => ({ change: planUpdate(view(ctx, board), args.updates) }));
}

export interface DeleteArgs extends BoardArgs, DeleteFilter {}

export function deleteElements(ctx: ToolContext, args: DeleteArgs, signal?: AbortSignal): Promise<CallToolResult> {
  return write(ctx, args, signal, (board) => {
    const selected = deletions(ctx, board, args);
    if ("error" in selected) return error(selected.error);
    if (selected.ids.length === 0) {
      return json({
        board: board.name,
        deleted: [],
        ...(selected.unknown.length ? { missing: selected.unknown } : {}),
        hint: "No elements matched, so nothing was deleted. bbox picks only elements entirely inside it.",
      });
    }
    return { change: planDelete(selected.ids), missing: selected.unknown };
  });
}

export interface ReplaceArgs extends BoardArgs {
  delete: DeleteFilter;
  elements: AgentItem[];
}

export function replaceElements(ctx: ToolContext, args: ReplaceArgs, signal?: AbortSignal): Promise<CallToolResult> {
  return write(ctx, args, signal, (board) => {
    const selected = deletions(ctx, board, args.delete);
    if ("error" in selected) return error(selected.error);
    const plan = planReplace(view(ctx, board), selected.ids, args.elements);
    return { change: plan.params, refs: plan.refs, missing: selected.unknown };
  });
}

interface PlannedWrite {
  change: Change;
  /** Created id → the agent's ref. */
  refs?: ReadonlyMap<string, string>;
  proposal?: boolean;
  /** Ids the call named that are not on the board. */
  missing?: string[];
}

/** A planned write, or an answer that needs no browser. */
type Planned = PlannedWrite | CallToolResult;

/**
 * Plans and applies one write. Planning happens inside the board's queue,
 * after earlier writes have come back (with their elements already synced).
 * The time limit runs from the call, so a write that waited too long in the
 * queue, or was cancelled meanwhile, is never sent.
 */
async function write(
  ctx: ToolContext,
  args: BoardArgs,
  signal: AbortSignal | undefined,
  plan: (board: Board) => Planned,
): Promise<CallToolResult> {
  const giveUpAt = Date.now() + (ctx.applyTimeoutMs ?? APPLY_TIMEOUT_MS);
  const board = await resolveBoard(ctx, args);
  return oneAtATime(ctx.hub, board.name, async () => {
    if (signal?.aborted) return error(CANCELLED);
    if (giveUpAt - Date.now() < MIN_SEND_MS) {
      return error("Nothing was drawn: earlier changes to this board took too long. Retry.");
    }
    const planned = plan(board);
    return "content" in planned ? planned : apply(ctx, board, planned, giveUpAt, signal);
  });
}

const CANCELLED = "The call was cancelled; nothing was drawn.";

const queues = new WeakMap<Hub, Map<string, Promise<unknown>>>();

/** Runs `work` after every earlier write to the board has finished, failed or timed out. */
function oneAtATime<T>(hub: Hub, board: string, work: () => Promise<T>): Promise<T> {
  let boards = queues.get(hub);
  if (!boards) queues.set(hub, (boards = new Map()));
  const result = (boards.get(board) ?? Promise.resolve()).then(work);
  const done = result.then(
    () => undefined,
    () => undefined,
  );
  boards.set(board, done);
  void done.then(() => {
    if (boards.get(board) === done) boards.delete(board);
  });
  return result;
}

function view(ctx: ToolContext, board: Board): BoardView {
  const viewport = ctx.hub.presence(board.name)?.viewport;
  return { elements: board.liveElements(), ...(viewport ? { viewport } : {}) };
}

/** What a delete covers, plus requested ids that are not on the board. */
function deletions(
  ctx: ToolContext,
  board: Board,
  filter: DeleteFilter,
): { ids: string[]; unknown: string[] } | { error: string } {
  requireDeleteFilter(filter);
  const picked = pickRegion(ctx, board, filter, "inside");
  if ("error" in picked) return picked;
  const live = new Set(board.liveElements().map((e) => e.id));
  return { ids: selectDeletions(picked.elements, filter), unknown: (filter.ids ?? []).filter((id) => !live.has(id)) };
}

/** Sends the change to the board's browser window and reports what it did. */
async function apply(
  ctx: ToolContext,
  board: Board,
  planned: PlannedWrite,
  giveUpAt: number,
  signal: AbortSignal | undefined,
): Promise<CallToolResult> {
  const params = { ...planned.change, deadline: giveUpAt - DEADLINE_MARGIN_MS };
  let answer: unknown;
  try {
    answer = await ctx.hub.request(board.name, "apply", params, {
      waitForBrowserMs: Math.min(BROWSER_WAIT_MS, giveUpAt - Date.now() - MIN_SEND_MS),
      // Measured from the call, so the browser's deadline passes before the daemon stops waiting.
      timeoutMs: giveUpAt - Date.now(),
      signal,
    });
  } catch (err) {
    if (err instanceof RequestCancelledError) return error(CANCELLED);
    if (err instanceof NoBrowserError) {
      return error(
        `Drawing needs the board open in a browser. Ask the user to open ${ctx.boardUrl(board.name)} and then retry.`,
      );
    }
    if (err instanceof RpcTimeoutError) {
      return error(
        "The browser window did not answer in time. The change may still appear: check the board with get_elements before retrying.",
      );
    }
    return error(`Drawing failed: ${(err as Error).message} Check the board with get_elements before retrying.`);
  }
  // Any local page can join a board, so its answer is checked before an agent sees it.
  const checked = applyResultSchema.safeParse(answer);
  if (!checked.success) {
    return error(
      "The browser window sent an invalid answer, so the change may not have been made. Check the board with get_elements before retrying.",
    );
  }
  const result = checked.data;
  const missing = [...(planned.missing ?? []), ...result.missing];
  const created = result.created.map((e) => {
    const ref = planned.refs?.get(e.id);
    return { id: e.id, ...(ref !== undefined ? { ref } : {}), type: e.type, bbox: e.bbox };
  });
  return json({
    board: board.name,
    created,
    updated: result.updated,
    deleted: result.deleted,
    ...(missing.length ? { missing } : {}),
    ...(result.busy.length ? { busy: result.busy } : {}),
    hint: hint(planned.proposal === true && created.length > 0, missing.length > 0, result.busy.length > 0),
  });
}

function hint(proposal: boolean, missing: boolean, busy: boolean): string {
  let text = "The user can undo this with Ctrl+Z.";
  if (proposal) {
    text +=
      " The new elements are proposals, drawn dashed: accept them with update_elements {id, accept: true}, reject them with delete_elements {ids}.";
  }
  if (missing) text += " Ids under missing were not on the board (deleted meanwhile, or never there).";
  if (busy) text += " Ids under busy were left alone because the user is editing them; retry those changes later.";
  return text;
}
