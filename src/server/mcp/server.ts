// MCP Tool Surface: the napkin daemon's MCP server, served statelessly over
// Streamable HTTP at /mcp. Every tool takes an optional `board`; without it a
// tool uses the board the user last focused, otherwise "main".
import { toNodeHandler, type NodeMcpRequestHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { BOARD_NAME_RE } from "../../shared/protocol.js";
import { VERSION } from "../version.js";
import { itemSchema, strict, updateSchema } from "../plan-ops.js";
import { DEFAULT_SNAPSHOT_SIZE, getElements, getGraph, getSnapshot, listBoards, type ToolContext } from "./tools.js";
import { addElements, deleteElements, replaceElements, updateElements } from "./writes.js";
import { diagramToPlanPrompt, tidyPrompt } from "./prompts.js";

const INSTRUCTIONS = `BarNapkin is a whiteboard the user draws on with a pen while you read it and draw on it.
- Start with get_snapshot to see the drawing, and get_elements or get_graph for exact ids, text and connections.
- get_graph turns boxes, labels and arrows into nodes and edges (plus Mermaid), for using a sketched diagram as planning input. If it warns that the board is only freehand strokes, describe the snapshot instead.
- "What I'm looking at" or "this" usually means scope "viewport" or "selection".
- add_elements, update_elements, delete_elements and replace_elements each make one change the user can undo with Ctrl+Z. They need the board open in a browser. Elements listed under busy in their answer were left alone because the user is editing them: retry those later.
- When you have an idea for the diagram but the user has not asked you to draw, describe it or offer it with add_elements proposal:true (drawn dashed). When they say "add it", draw it, or accept the proposal with update_elements accept:true.
- To tidy a sketch: read it with get_snapshot labels:true and get_elements types ["freedraw"], then make one replace_elements call that deletes those strokes and adds clean shapes, labels and arrows (connected by ref) at the same places. Check the result with get_snapshot.
- If you can't see images in tool results, call get_snapshot with saveToFile:true and open the PNG file it names.
- Boards are listed by list_boards; tools use the board the user last focused unless you pass \`board\`.
- The prompts tidy and diagram_to_plan walk through tidying a sketch and planning from a diagram.`;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;
const ADD = { ...WRITE, destructiveHint: false } as const;

const board = z
  .string()
  .regex(BOARD_NAME_RE)
  .optional()
  .describe("Board name. Default: the board the user last focused, otherwise main.");
const region = {
  scope: z
    .enum(["all", "viewport", "selection"])
    .optional()
    .describe("all (default), what the user's window shows (viewport), or what the user has selected (selection)."),
  ids: z.array(z.string()).max(5000).optional().describe("Only these elements (their bound labels are included)."),
  bbox: z
    .object({ x: z.number(), y: z.number(), width: z.number().nonnegative(), height: z.number().nonnegative() })
    .optional()
    .describe("Only elements overlapping this scene rectangle."),
};
/** What a delete covers. Unlike reads, bbox takes only what lies entirely inside it, so a big frame or outline around it survives. */
const deleteFilters = {
  ...region,
  scope: z
    .enum(["all", "viewport", "selection"])
    .optional()
    .describe(
      'What the user\'s window shows (viewport), what the user has selected (selection), or "all" to clear the whole board.',
    ),
  bbox: region.bbox.describe("Only elements entirely inside this scene rectangle."),
  types: z.array(z.string()).optional().describe('Only these element types, e.g. ["freedraw"].'),
  author: z.enum(["user", "agent"]).optional().describe("Only elements drawn by the user, or by an agent."),
};
const types = z
  .array(z.string())
  .optional()
  .describe('Only these element types, e.g. ["freedraw"] or ["rectangle","arrow"].');
const author = z.enum(["user", "agent"]).optional().describe("Only elements drawn by the user, or by an agent.");
const elements = z.array(itemSchema).min(1).max(500);
const proposal = z
  .boolean()
  .optional()
  .describe("Draw the new elements dashed and faded, as a suggestion the user can accept or reject.");
const DRAW_HINT =
  "Needs the board open in a browser; an answer lists ids under busy that the user was editing and were left alone.";

export function createNapkinMcpServer(ctx: ToolContext): McpServer {
  const server = new McpServer({ name: "barnapkin", version: VERSION }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "list_boards",
    {
      title: "List boards",
      description: "List the project's boards with element counts, open browser windows and which board is active.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    () => listBoards(ctx),
  );

  server.registerTool(
    "get_snapshot",
    {
      title: "See the board",
      description:
        "A PNG of the board (or part of it) as the user sees it, with sceneBox mapping image pixels to board coordinates. labels:true draws a numbered tag on each element (up to 200; shapes and arrows before pen strokes) and returns a legend mapping tag numbers to element ids. Needs the board open in a browser.",
      inputSchema: z.object({
        board,
        ...region,
        maxSize: z
          .number()
          .int()
          .min(256)
          .max(4096)
          .optional()
          .describe(
            `Longest image side in pixels (default ${DEFAULT_SNAPSHOT_SIZE}; smaller drawings are not enlarged).`,
          ),
        labels: z.boolean().optional().describe("Tag each element with a number and return the number → id legend."),
        saveToFile: z
          .boolean()
          .optional()
          .describe(
            "Write the PNG to a file in .napkin/snapshots/ and return its path instead of the image, for agents that can't see images in tool results but can open files.",
          ),
      }),
      annotations: READ_ONLY,
    },
    (args) => getSnapshot(ctx, args),
  );

  server.registerTool(
    "get_elements",
    {
      title: "Read board elements",
      description:
        "The board's elements as compact JSON: id, type, bbox [x,y,w,h], text or label, arrow bindings (start/end), author (user or agent), and points for lines and arrows. Also the user's current selection and viewport. Large answers are split: when `truncated` is present, call again with its nextCursor.",
      inputSchema: z.object({
        board,
        ...region,
        types,
        author,
        points: z
          .enum(["auto", "none", "simplified", "full"])
          .optional()
          .describe(
            "Point detail: auto (default: simplified points for lines and arrows, none for pen strokes), simplified (also pen strokes, at most 64 points each), full, or none.",
          ),
        cursor: z.number().int().nonnegative().optional().describe("Continue a truncated answer from its nextCursor."),
      }),
      annotations: READ_ONLY,
    },
    (args) => getElements(ctx, args),
  );

  server.registerTool(
    "get_graph",
    {
      title: "Read the diagram as a graph",
      description:
        "The diagram as nodes (shapes with their labels) and edges (arrows and lines, with direction and labels), plus Mermaid flowchart text. Arrows bound to shapes are exact; unbound arrow ends within 24px of a shape are inferred. Free-standing text that labels nothing is listed as notes. Freehand strokes are not interpreted.",
      inputSchema: z.object({
        board,
        ...region,
        format: z.enum(["json", "mermaid", "both"]).optional().describe("Default both."),
      }),
      annotations: READ_ONLY,
    },
    (args) => getGraph(ctx, args),
  );

  server.registerTool(
    "add_elements",
    {
      title: "Draw on the board",
      description:
        "Draw shapes (rectangle, ellipse, diamond, with an optional label they are sized to fit), text, arrows and lines, as one undoable step. Without x/y a shape goes `near` another element or into the user's view, clear of what is there. Arrow/line ends and `near` take {id} (a board element), {ref} (an item of this call), {text} (the shape or text with that label, on the board or in this call) or, for ends, {x,y}; arrows bind to shapes and follow them. Your elements are blue. Returns the new ids with your refs and their bboxes. " +
        DRAW_HINT,
      inputSchema: strict("add_elements", { board, elements, proposal }),
      annotations: ADD,
    },
    (args, req) => addElements(ctx, args, req.mcpReq.signal),
  );

  server.registerTool(
    "update_elements",
    {
      title: "Change elements",
      description:
        "Change existing elements as one undoable step: move (x/y, or dx/dy relative to where it is), resize, relabel (label; \"\" removes it), restyle, or accept a proposal (accept:true, proposals only). Labels, attached arrows and a frame's contents follow a move. Lines, pen strokes and unattached arrows can be moved but not resized; an attached arrow follows its shapes, so move those instead. Text is sized by its content: change style.fontSize rather than width/height. A label's id stands for its shape. " +
        DRAW_HINT,
      inputSchema: strict("update_elements", { board, updates: z.array(updateSchema).min(1).max(500) }),
      annotations: WRITE,
    },
    (args, req) => updateElements(ctx, args, req.mcpReq.signal),
  );

  server.registerTool(
    "delete_elements",
    {
      title: "Delete elements",
      description:
        'Delete elements as one undoable step. Pick them with ids, bbox (elements entirely inside it), scope, types and author: at least one filter, and all given filters must match (scope "all" alone clears the board). Labels go with their shapes; arrows attached to deleted shapes stay, detached. Returns every deleted id. ' +
        DRAW_HINT,
      inputSchema: strict("delete_elements", { board, ...deleteFilters }),
      annotations: WRITE,
    },
    (args, req) => deleteElements(ctx, args, req.mcpReq.signal),
  );

  server.registerTool(
    "replace_elements",
    {
      title: "Tidy: replace elements",
      description:
        "Delete elements and draw new ones in one undoable step: the way to tidy a pen sketch into clean shapes. `delete` takes delete_elements' filters (usually the stroke ids; bbox means entirely inside); `elements` takes add_elements' items, drawn in the default black. The deletes are real, so there are no proposals here: to suggest a tidy, use add_elements proposal:true. New items can't refer to deleted elements: connect them by ref. Give shapes the strokes' positions (x, y, width, height) and the handwriting as labels. " +
        DRAW_HINT,
      inputSchema: strict("replace_elements", {
        board,
        delete: strict("delete", deleteFilters).describe("What to delete (at least one filter)."),
        elements,
      }),
      annotations: WRITE,
    },
    (args, req) => replaceElements(ctx, args, req.mcpReq.signal),
  );

  // One plain-string argument each: slash commands pass words by position (see prompts.ts).
  server.registerPrompt(
    "tidy",
    {
      title: "Tidy the sketch",
      description:
        "Turn the pen strokes of a sketched diagram into clean shapes, labels and arrows, as one undoable step.",
      argsSchema: z.object({
        scope: z.string().optional().describe("all (default), viewport (what the user's window shows) or selection."),
      }),
    },
    (args) => tidyPrompt(args.scope),
  );

  server.registerPrompt(
    "diagram_to_plan",
    {
      title: "Plan from the diagram",
      description: "Read the sketched diagram as a graph (included in the prompt) and write planning notes from it.",
      argsSchema: z.object({ goal: z.string().max(2000).optional().describe("What to plan for, e.g. a feature.") }),
    },
    (args) => diagramToPlanPrompt(ctx, args.goal),
  );

  return server;
}

/** The Node request handler for /mcp. */
export function createMcpEndpoint(ctx: ToolContext): NodeMcpRequestHandler {
  return toNodeHandler(createMcpHandler(() => createNapkinMcpServer(ctx)));
}
