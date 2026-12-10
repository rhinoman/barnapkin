// MCP prompts: the board's two workflows (tidy a sketch, plan from a diagram),
// offered to agents as ready-made requests (slash commands in Claude Code).
//
// Each prompt takes a single argument and works on the board the user last
// focused: Claude Code passes a slash command's words by position, so more
// parameters would let ordinary words land in the wrong one.
import type { GetPromptResult } from "@modelcontextprotocol/server";
import { getGraph, type Scope, type ToolContext } from "./tools.js";

const SCOPES: readonly string[] = ["all", "viewport", "selection"];

function userMessage(text: string): GetPromptResult {
  return { messages: [{ role: "user", content: { type: "text", text } }] };
}

/** tidy [scope]: all (default), viewport or selection. */
export function tidyPrompt(scopeArg?: string): GetPromptResult {
  const value = scopeArg?.trim() || "all";
  if (!SCOPES.includes(value)) {
    throw new Error(`tidy takes all, viewport or selection, not "${value}".`);
  }
  const scope = value as Scope;
  const where =
    scope === "selection"
      ? "what I have selected on the board"
      : scope === "viewport"
        ? "the part of the board on my screen"
        : "the board";
  const pass = scope === "all" ? "" : ` (pass scope: "${scope}")`;
  return userMessage(`Tidy my pen sketch on ${where} into clean shapes, using the napkin tools${pass}.

1. Look at it: get_snapshot with labels:true, and get_elements with types ["freedraw", "text"] for the stroke ids and their bboxes.
2. Work out what the strokes are: boxes, circles, diamonds, arrows and lines, and the handwriting in or next to them.
3. Make one replace_elements call. Its delete takes the ids of the strokes you are replacing. Its elements are the clean versions at the same positions and sizes (x, y, width, height from the strokes' bboxes), with the handwriting as their labels, and arrows connected to shapes by ref.
4. Leave anything that isn't part of the diagram (doodles, a signature) as it is, and don't redraw elements that are already clean shapes.
5. Check the result with get_snapshot, and fix anything that is off with update_elements.

Then tell me in a sentence or two what you tidied. I can undo it all with one Ctrl+Z.`);
}

/**
 * diagram_to_plan [goal]: embeds the board's diagram as a graph (read from the
 * daemon, so no browser is needed) and asks for planning notes.
 */
export async function diagramToPlanPrompt(ctx: ToolContext, goalArg?: string): Promise<GetPromptResult> {
  let diagram: string;
  try {
    // Without a scope, getGraph can only fail by throwing (the board can't be read).
    const graph = await getGraph(ctx, { format: "both" });
    diagram = graph.content.map((c) => (c.type === "text" ? c.text : "")).join("\n\n");
  } catch (err) {
    diagram = `(Could not read the diagram: ${(err as Error).message})`;
  }
  const goal = goalArg?.trim() ? `The goal: ${goalArg.trim()}\n\n` : "";
  return userMessage(`Use the diagram I sketched on the board as input for planning.
${goal}Here is the whole board as a graph from the napkin tools: Mermaid, then JSON with nodes, edges, notes and warnings.

${diagram}

1. If the goal is about part of the board (what I've selected, what's on my screen) or another board, read that with get_graph (scope, board) instead.
2. If the graph is empty, warns that the board is only pen strokes, or seems to miss things, look at the drawing with get_snapshot and read it from the image.
3. Say briefly how you read the diagram: the components, how they connect, and anything ambiguous.
4. Write planning notes: each component and its responsibility, the data flows and interfaces between them, open questions, and an ordered list of implementation steps.

Don't draw on the board unless I ask.`);
}
