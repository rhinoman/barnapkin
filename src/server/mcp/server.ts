// MCP Tool Surface: the napkin daemon's MCP server, served statelessly over
// Streamable HTTP at /mcp. Every tool takes an optional `board`; without it a
// tool uses the board the user last focused, otherwise "main".
import { toNodeHandler, type NodeMcpRequestHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { BOARD_NAME_RE } from "../../shared/protocol.js";
import { VERSION } from "../version.js";
import { DEFAULT_SNAPSHOT_SIZE, getElements, getGraph, getSnapshot, listBoards, type ToolContext } from "./tools.js";

const INSTRUCTIONS = `BarNapkin is a whiteboard the user draws on with a pen while you read it.
- Start with get_snapshot to see the drawing, and get_elements or get_graph for exact ids, text and connections.
- get_graph turns boxes, labels and arrows into nodes and edges (plus Mermaid), for using a sketched diagram as planning input. If it warns that the board is only freehand strokes, describe the snapshot instead.
- "What I'm looking at" or "this" usually means scope "viewport" or "selection".
- Boards are listed by list_boards; tools use the board the user last focused unless you pass \`board\`.`;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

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
          .describe(`Longest image side in pixels (default ${DEFAULT_SNAPSHOT_SIZE}; smaller drawings are not enlarged).`),
        labels: z.boolean().optional().describe("Tag each element with a number and return the number → id legend."),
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
        types: z.array(z.string()).optional().describe('Only these element types, e.g. ["freedraw"] or ["rectangle","arrow"].'),
        author: z.enum(["user", "agent"]).optional().describe("Only elements drawn by the user, or by an agent."),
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

  return server;
}

/** The Node request handler for /mcp. */
export function createMcpEndpoint(ctx: ToolContext): NodeMcpRequestHandler {
  return toNodeHandler(createMcpHandler(() => createNapkinMcpServer(ctx)));
}
