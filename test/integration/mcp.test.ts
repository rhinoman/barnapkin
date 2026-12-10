// Drives the daemon's /mcp endpoint with the real MCP SDK client, with fake browsers on /ws.
import { mkdtemp, readdir, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startDaemon, type Daemon } from "../../src/server/http.js";
import type { ToolContext } from "../../src/server/mcp/tools.js";
import { addElements } from "../../src/server/mcp/writes.js";
import { KEEP_SNAPSHOT_FILES } from "../../src/server/mcp/tools.js";
import {
  PROTOCOL_VERSION,
  type ApplyParams,
  type ApplyResult,
  type BoardElement,
  type Presence,
  type ServerMessage,
  type SnapshotParams,
} from "../../src/shared/protocol.js";

let dir: string;
let daemon: Daemon;
let client: Client;
const sockets: WebSocket[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "napkin-mcp-"));
  const webRoot = join(dir, "web");
  await mkdir(webRoot);
  await writeFile(join(webRoot, "index.html"), "<!doctype html><title>board</title>");
  daemon = await startDaemon({
    napkinDir: join(dir, ".napkin"),
    webRoot,
    port: 0,
    boardOptions: { saveDebounceMs: 10, saveMaxWaitMs: 50 },
  });
  client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp`)));
});

afterEach(async () => {
  await client.close();
  for (const ws of sockets.splice(0)) ws.terminate();
  await daemon.close();
  await rm(dir, { recursive: true, force: true });
});

// --- helpers ---------------------------------------------------------------

interface El {
  id: string;
  type?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  [k: string]: unknown;
}

function el(o: El): BoardElement {
  return {
    type: "rectangle",
    x: 0,
    y: 0,
    width: 100,
    height: 50,
    angle: 0,
    version: 1,
    versionNonce: 1,
    isDeleted: false,
    strokeColor: "#1e1e1e",
    strokeStyle: "solid",
    boundElements: null,
    containerId: null,
    ...o,
    index: `a${o.id}`,
  } as unknown as BoardElement;
}

async function seed(board: string, elements: El[]): Promise<void> {
  (await daemon.store.open(board)).apply(elements.map(el));
}

/** Two bound boxes A -> B with a label on A and an arrow bound to both. */
const TWO_BOXES: El[] = [
  {
    id: "a",
    x: 0,
    y: 0,
    boundElements: [
      { id: "ta", type: "text" },
      { id: "arr", type: "arrow" },
    ],
    customData: { napkin: { author: "agent" } },
  },
  { id: "ta", type: "text", x: 10, y: 10, width: 40, height: 20, text: "Alpha", containerId: "a" },
  {
    id: "b",
    x: 300,
    y: 0,
    boundElements: [
      { id: "tb", type: "text" },
      { id: "arr", type: "arrow" },
    ],
  },
  { id: "tb", type: "text", x: 310, y: 10, width: 40, height: 20, text: "Beta", containerId: "b" },
  {
    id: "arr",
    type: "arrow",
    x: 100,
    y: 25,
    width: 200,
    height: 0,
    points: [
      [0, 0],
      [200, 0],
    ],
    startBinding: { elementId: "a", focus: 0, gap: 1 },
    endBinding: { elementId: "b", focus: 0, gap: 1 },
    startArrowhead: null,
    endArrowhead: "arrow",
  },
];

const VIEW = { x: 0, y: 0, width: 1000, height: 800 };

async function waitFor(fn: () => boolean | Promise<boolean>, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An rpc request with its params loosely typed, so tests can read snapshot and apply params alike. */
interface RpcMsg {
  rpcId: string;
  method: string;
  params: SnapshotParams & ApplyParams;
}

/** A browser window: joins a board, reports presence and answers rpc requests. */
async function fakeBrowser(board: string, onRpc?: (msg: RpcMsg, ws: WebSocket) => unknown) {
  const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`);
  sockets.push(ws);
  const rpcs: RpcMsg[] = [];
  let welcomed: () => void;
  const welcome = new Promise<void>((r) => (welcomed = r));
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString()) as ServerMessage;
    if (msg.type === "welcome") welcomed();
    if (msg.type === "rpc") {
      const rpc = msg as unknown as RpcMsg;
      rpcs.push(rpc);
      if (onRpc) {
        const reply = onRpc(rpc, ws);
        if (reply !== undefined)
          ws.send(JSON.stringify({ type: "rpc_result", rpcId: msg.rpcId, ...(reply as object) }));
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, board, clientId: crypto.randomUUID() }));
  await welcome;
  return {
    ws,
    rpcs,
    async presence(p: Partial<Presence> = {}) {
      const full = { focused: true, visible: true, selectedIds: [], viewport: VIEW, ...p };
      ws.send(JSON.stringify({ type: "presence", ...full }));
      await waitFor(
        () =>
          daemon.hub.presence(board) !== undefined &&
          JSON.stringify(daemon.hub.presence(board)) === JSON.stringify(full),
      );
    },
  };
}

type Content = { type: string; text?: string; data?: string; mimeType?: string };
async function call(name: string, args: Record<string, unknown> = {}) {
  const r = await client.callTool({ name, arguments: args });
  const content = r.content as Content[];
  return { isError: r.isError === true, content, text: content.map((c) => c.text ?? "").join("\n") };
}
const parse = (r: { content: Content[] }) => JSON.parse(r.content[0]!.text!);

// --- tests -----------------------------------------------------------------

describe("MCP server", () => {
  it("lists the read and write tools and has instructions", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_elements",
      "delete_elements",
      "get_elements",
      "get_graph",
      "get_snapshot",
      "list_boards",
      "replace_elements",
      "update_elements",
    ]);
    const hints = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    expect(hints.get_elements).toMatchObject({ readOnlyHint: true });
    expect(hints.add_elements).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    for (const name of ["update_elements", "delete_elements", "replace_elements"]) {
      expect(hints[name]).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
    expect(client.getInstructions()).toContain("get_snapshot");
    expect(client.getInstructions()).toContain("replace_elements");
  });

  it("offers the tidy and diagram_to_plan prompts", async () => {
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual(["diagram_to_plan", "tidy"]);
    expect(client.getInstructions()).toContain("saveToFile");
  });

  it("tidy walks through replace_elements, for the whole board or a scope", async () => {
    const r = await client.getPrompt({ name: "tidy", arguments: { scope: "selection" } });
    const text = (r.messages[0]!.content as { text: string }).text;
    expect(r.messages[0]!.role).toBe("user");
    expect(text).toContain("replace_elements");
    expect(text).toContain("Tidy my pen sketch on what I have selected on the board");
    expect(text).toContain('using the napkin tools (pass scope: "selection")');
    for (const args of [undefined, { scope: "" }, { scope: "all" }]) {
      const plain = await client.getPrompt({ name: "tidy", ...(args ? { arguments: args } : {}) });
      expect((plain.messages[0]!.content as { text: string }).text).not.toContain("(pass");
    }
    const bad = await client.getPrompt({ name: "tidy", arguments: { scope: "everything" } }).catch((e: Error) => e);
    expect((bad as Error).message).toMatch(/tidy takes all, viewport or selection, not "everything"/);
  });

  it("diagram_to_plan includes the focused board's diagram as Mermaid and JSON, and the goal", async () => {
    await seed("sketch", TWO_BOXES);
    const b = await fakeBrowser("sketch");
    await b.presence();
    const r = await client.getPrompt({ name: "diagram_to_plan", arguments: { goal: "refactor main selection" } });
    const text = (r.messages[0]!.content as { text: string }).text;
    expect(text).toContain("The goal: refactor main selection");
    expect(text).toMatch(/flowchart/);
    expect(text).toContain("Alpha");
    expect(text).toContain('"board":"sketch"');
    expect(text).toContain("Don't draw on the board");
    const bare = await client.getPrompt({ name: "diagram_to_plan" });
    expect((bare.messages[0]!.content as { text: string }).text).not.toContain("The goal:");
  });

  it("rejects an invalid board name", async () => {
    const r = await call("get_elements", { board: "BAD" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Input validation error.*board/);
  });
});

describe("list_boards", () => {
  it("reports boards on disk and opened, counts, viewers and the active board", async () => {
    await seed("main", TWO_BOXES);
    await seed("sketch", [{ id: "s1" }]);
    await daemon.store.flushAll();
    // "other" exists only in memory (opened, never saved).
    await daemon.store.open("other");

    let out = parse(await call("list_boards"));
    const by = (n: string) => out.boards.find((b: { name: string }) => b.name === n);
    expect(out.boards.map((b: { name: string }) => b.name)).toEqual(["main", "other", "sketch"]);
    expect(by("main")).toMatchObject({ elements: 5, viewers: 0, active: false });
    expect(by("sketch")).toMatchObject({ elements: 1 });
    expect(by("other")).toMatchObject({ elements: 0 });
    expect(by("main").url).toBe(`${daemon.url}/?board=main`);
    expect(out.default).toBe("main");

    const b = await fakeBrowser("sketch");
    await b.presence({ focused: true });
    await waitFor(() => daemon.hub.activeBoard() === "sketch");
    out = parse(await call("list_boards"));
    expect(by("sketch")).toMatchObject({ viewers: 1, active: true });
    expect(by("main")).toMatchObject({ viewers: 0, active: false });
    expect(out.default).toBe("sketch");
  });
});

describe("default board resolution", () => {
  it("uses the board the user focused last, else main", async () => {
    await seed("main", [{ id: "m1" }]);
    await seed("a", [{ id: "a1" }]);
    await seed("b", [{ id: "b1" }, { id: "b2" }]);

    expect(parse(await call("get_elements")).board).toBe("main");

    const a = await fakeBrowser("a");
    const b = await fakeBrowser("b");
    await a.presence({ focused: true });
    await waitFor(() => daemon.hub.activeBoard() === "a");
    expect(parse(await call("get_elements")).board).toBe("a");

    await sleep(5);
    await b.presence({ focused: true });
    await waitFor(() => daemon.hub.activeBoard() === "b");
    const r = parse(await call("get_elements"));
    expect(r.board).toBe("b");
    expect(r.count).toBe(2);

    // An explicit board wins.
    expect(parse(await call("get_elements", { board: "a" })).board).toBe("a");
  });

  it("does not treat an unfocused window as active", async () => {
    const a = await fakeBrowser("a");
    await a.presence({ focused: false });
    expect(parse(await call("get_elements")).board).toBe("main");
  });
});

describe("get_elements", () => {
  it("returns compact elements with labels, bindings and author", async () => {
    await seed("main", TWO_BOXES);
    const r = parse(await call("get_elements"));
    expect(r.count).toBe(5);
    const byId = Object.fromEntries(r.elements.map((e: { id: string }) => [e.id, e]));
    expect(byId.a).toMatchObject({
      type: "rectangle",
      bbox: [0, 0, 100, 50],
      author: "agent",
      label: "Alpha",
      boundArrows: ["arr"],
    });
    expect(byId.b.author).toBe("user");
    expect(byId.b.label).toBe("Beta");
    expect(byId.ta).toMatchObject({ type: "text", text: "Alpha", containerId: "a" });
    expect(byId.arr).toMatchObject({ type: "arrow", start: "a", end: "b" });
    expect(r.selection).toBeNull();
    expect(r.viewport).toBeNull();
    expect(r.hint).toBeUndefined();
  });

  it("hints when the board is empty", async () => {
    const r = parse(await call("get_elements"));
    expect(r.count).toBe(0);
    expect(r.hint).toContain("list_boards");
  });

  it("reports a board name that does not exist instead of creating it", async () => {
    await seed("main", TWO_BOXES);
    const r = await call("get_elements", { board: "mian" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('There is no board "mian"');
    expect(r.text).toContain("main");
    const boards = parse(await call("list_boards")).boards.map((b: { name: string }) => b.name);
    expect(boards).toEqual(["main"]);
  });

  it("splits large answers and continues from the cursor", async () => {
    const strokes: El[] = Array.from({ length: 1500 }, (_, i) => ({
      id: `s${i}`,
      type: "freedraw",
      x: i,
      y: 0,
      width: 10,
      height: 10,
      points: [
        [0, 0],
        [5, 5],
        [10, 10],
      ],
    }));
    await seed("main", strokes);
    const seen = new Set<string>();
    let cursor: number | undefined = 0;
    let calls = 0;
    while (cursor !== undefined) {
      const r = await call("get_elements", { cursor });
      expect(r.text.length).toBeLessThan(55_000);
      const body = parse(r);
      expect(body.count).toBe(1500);
      for (const e of body.elements) seen.add(e.id);
      cursor = body.truncated?.nextCursor;
      calls++;
    }
    expect(seen.size).toBe(1500);
    expect(calls).toBeGreaterThan(1);
  });

  it("filters by ids (including bound text), bbox, types and author", async () => {
    await seed("main", TWO_BOXES);
    const ids = (r: { elements: { id: string }[] }) => r.elements.map((e) => e.id).sort();

    expect(ids(parse(await call("get_elements", { ids: ["a"] })))).toEqual(["a", "ta"]);
    // A bbox around box b only (and its text); the arrow spans 100..300 and touches it too.
    expect(ids(parse(await call("get_elements", { bbox: { x: 320, y: 0, width: 10, height: 10 } })))).toEqual([
      "b",
      "tb",
    ]);
    expect(ids(parse(await call("get_elements", { types: ["arrow"] })))).toEqual(["arr"]);
    expect(ids(parse(await call("get_elements", { types: ["rectangle", "text"] })))).toEqual(["a", "b", "ta", "tb"]);
    expect(ids(parse(await call("get_elements", { author: "agent" })))).toEqual(["a"]);
    expect(ids(parse(await call("get_elements", { author: "user" })))).toEqual(["arr", "b", "ta", "tb"]);
    // Filters combine with AND.
    expect(ids(parse(await call("get_elements", { ids: ["a", "b"], types: ["rectangle"], author: "agent" })))).toEqual([
      "a",
    ]);
  });

  it("controls point detail", async () => {
    const pts: [number, number][] = Array.from({ length: 200 }, (_, i) => [i, Math.sin(i / 5) * 40]);
    await seed("main", [{ id: "f", type: "freedraw", x: 0, y: 0, width: 199, height: 80, points: pts }]);
    const get = async (points?: string) => parse(await call("get_elements", points ? { points } : {})).elements[0];
    expect((await get("none")).points).toBeUndefined();
    expect((await get("full")).points).toHaveLength(200);
    const simple = (await get("simplified")).points;
    expect(simple.length).toBeGreaterThan(2);
    expect(simple.length).toBeLessThanOrEqual(64);
    // By default pen strokes carry no points (they dominate the size of busy boards)…
    expect((await get()).points).toBeUndefined();
    expect((await get("auto")).points).toBeUndefined();
  });

  it("gives lines and arrows simplified points by default", async () => {
    await seed("main", TWO_BOXES);
    const arrow = parse(await call("get_elements", { types: ["arrow"] })).elements[0];
    expect(arrow.points.length).toBeGreaterThanOrEqual(2);
  });

  it("includes the user's selection and viewport from presence", async () => {
    await seed("main", TWO_BOXES);
    const b = await fakeBrowser("main");
    await b.presence({ selectedIds: ["a"], viewport: { x: 5, y: 6, width: 700, height: 500 } });
    const r = parse(await call("get_elements"));
    expect(r.selection).toEqual({ count: 1, ids: ["a"] });
    expect(r.viewport).toEqual({ x: 5, y: 6, width: 700, height: 500 });
  });
});

describe("scope selection / viewport", () => {
  it("selection returns the selected elements and their bound text", async () => {
    await seed("main", TWO_BOXES);
    const b = await fakeBrowser("main");
    await b.presence({ selectedIds: ["b"] });
    const r = parse(await call("get_elements", { scope: "selection" }));
    expect(r.elements.map((e: { id: string }) => e.id).sort()).toEqual(["b", "tb"]);
  });

  it("viewport returns elements overlapping the user's window", async () => {
    await seed("main", TWO_BOXES);
    const b = await fakeBrowser("main");
    await b.presence({ viewport: { x: 250, y: -10, width: 300, height: 100 } });
    const r = parse(await call("get_elements", { scope: "viewport" }));
    expect(r.elements.map((e: { id: string }) => e.id).sort()).toEqual(["arr", "b", "tb"]);
  });

  it("errors with the board URL when no browser is connected", async () => {
    await seed("main", TWO_BOXES);
    for (const tool of ["get_elements", "get_graph", "get_snapshot", "delete_elements"]) {
      for (const scope of ["selection", "viewport"]) {
        const r = await call(tool, { scope });
        expect(r.isError, `${tool} ${scope}`).toBe(true);
        expect(r.text).toContain(`${daemon.url}/?board=main`);
      }
    }
  });

  it("errors when nothing is selected", async () => {
    await seed("main", TWO_BOXES);
    const b = await fakeBrowser("main");
    await b.presence({ selectedIds: [] });
    const r = await call("get_elements", { scope: "selection" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/nothing selected/i);
  });
});

describe("get_graph", () => {
  it("returns mermaid and json for bound boxes", async () => {
    await seed("main", TWO_BOXES);
    const r = await call("get_graph");
    expect(r.isError).toBe(false);
    expect(r.content).toHaveLength(2);
    expect(r.content[0]!.text).toMatch(/^flowchart (LR|TD)/);
    expect(r.content[0]!.text).toContain("Alpha");
    expect(r.content[0]!.text).toContain("Beta");
    expect(r.content[0]!.text).toContain("-->");
    const g = parse({ content: [r.content[1]!] });
    expect(g.board).toBe("main");
    expect(g.nodes.map((n: { id: string; label: string }) => [n.id, n.label])).toEqual([
      ["a", "Alpha"],
      ["b", "Beta"],
    ]);
    expect(g.edges).toEqual([
      { id: "arr", from: "a", to: "b", label: null, direction: "forward", dashed: false, inferred: false },
    ]);
    expect(g.warnings).toEqual([]);
  });

  it("format mermaid returns only the flowchart; json only the graph", async () => {
    await seed("main", TWO_BOXES);
    const m = await call("get_graph", { format: "mermaid" });
    expect(m.content).toHaveLength(1);
    expect(m.content[0]!.text).toMatch(/^flowchart/);
    const j = await call("get_graph", { format: "json" });
    expect(j.content).toHaveLength(1);
    expect(JSON.parse(j.content[0]!.text!).nodes).toHaveLength(2);
  });

  it("warns on a board with only freehand strokes", async () => {
    await seed("main", [
      {
        id: "f",
        type: "freedraw",
        width: 50,
        height: 50,
        points: [
          [0, 0],
          [50, 50],
        ],
      },
    ]);
    const both = parse({ content: [(await call("get_graph")).content[1]!] });
    expect(both.nodes).toEqual([]);
    expect(both.warnings.join(" ")).toMatch(/only freehand strokes/);
    const m = await call("get_graph", { format: "mermaid" });
    expect(m.content).toHaveLength(2);
    expect(m.content[1]!.text).toMatch(/^Warnings:/);
    expect(m.content[1]!.text).toMatch(/freehand/);
  });

  it("restricts to a region, keeping the labels of picked shapes", async () => {
    await seed("main", TWO_BOXES);
    const r = await call("get_graph", { ids: ["a"], format: "json" });
    const g = JSON.parse(r.content[0]!.text!);
    expect(g.nodes.map((n: { id: string; label: string }) => [n.id, n.label])).toEqual([["a", "Alpha"]]);
    expect(g.edges).toEqual([]);
  });
});

const PNG = "aGVsbG8="; // "hello", passed through opaquely
const shot = {
  ok: true,
  result: {
    data: PNG,
    width: 100,
    height: 50,
    sceneBox: { x: -10.4, y: 0.6, width: 120.5, height: 60 },
    legend: { "1": "a", "2": "b" },
  },
};

describe("get_snapshot", () => {
  it("asks the browser for the whole board with default size and passes the image through", async () => {
    await seed("main", TWO_BOXES);
    const b = await fakeBrowser("main", () => shot);
    await b.presence();
    const r = await call("get_snapshot");
    expect(r.isError).toBe(false);
    expect(b.rpcs).toHaveLength(1);
    expect(b.rpcs[0]!.method).toBe("snapshot");
    expect(b.rpcs[0]!.params).toEqual({ maxSize: 1568, labels: false });
    expect(r.content[0]).toMatchObject({ type: "image", mimeType: "image/png", data: PNG });
    expect(JSON.parse(r.content[1]!.text!)).toEqual({
      board: "main",
      width: 100,
      height: 50,
      sceneBox: { x: -10, y: 1, width: 121, height: 60 },
      legend: { "1": "a", "2": "b" },
    });
  });

  it("sends ids (with bound text) for a region and forwards maxSize and labels", async () => {
    await seed("main", TWO_BOXES);
    const b = await fakeBrowser("main", () => ({ ok: true, result: { ...shot.result, legend: undefined } }));
    await b.presence();
    const r = await call("get_snapshot", { ids: ["a"], maxSize: 512, labels: true });
    expect(r.isError).toBe(false);
    expect(b.rpcs[0]!.params.ids!.sort()).toEqual(["a", "ta"]);
    expect(b.rpcs[0]!.params).toMatchObject({ maxSize: 512, labels: true });
    expect(JSON.parse(r.content[1]!.text!)).not.toHaveProperty("legend");
  });

  it("returns isError with the browser's message when rendering fails", async () => {
    await seed("main", TWO_BOXES);
    const b = await fakeBrowser("main", () => ({ ok: false, error: "canvas exploded" }));
    await b.presence();
    const r = await call("get_snapshot");
    expect(r.isError).toBe(true);
    expect(r.text).toContain("canvas exploded");
  });

  it("refuses a malformed image from the browser", async () => {
    await seed("main", TWO_BOXES);
    await fakeBrowser("main", () => ({ ok: true, result: { data: 42, width: "wide" } }));
    const r = await call("get_snapshot");
    expect(r.isError).toBe(true);
    expect(r.text).toContain("invalid image");
  });

  it("accepts a selection of more elements than fit in one element batch", async () => {
    await seed("main", TWO_BOXES);
    const b = await fakeBrowser("main");
    const many = [...Array.from({ length: 5000 }, (_, i) => `x${i}`), "a"];
    await b.presence({ selectedIds: many });
    const r = parse(await call("get_elements", { scope: "selection" }));
    expect(r.elements.map((e: { id: string }) => e.id).sort()).toEqual(["a", "ta"]);
    // The selection is summarised, not echoed in full.
    expect(r.selection.count).toBe(5001);
    expect(r.selection.ids).toHaveLength(100);
    expect(r.selection.more).toContain('scope "selection"');
    expect(JSON.stringify(r).length).toBeLessThan(10_000);
  });

  it("reads the default board by name before it has a file", async () => {
    const r = await call("get_elements", { board: "main" });
    expect(r.isError).toBe(false);
    expect(parse(r).count).toBe(0);
  });

  it("answers an empty board with plain text and no rpc", async () => {
    const b = await fakeBrowser("main", () => shot);
    await b.presence();
    const r = await call("get_snapshot");
    expect(r.isError).toBe(false);
    expect(r.content).toHaveLength(1);
    expect(r.text).toMatch(/empty/);
    expect(b.rpcs).toHaveLength(0);
  });

  it("says no elements match for an empty region", async () => {
    await seed("main", TWO_BOXES);
    const b = await fakeBrowser("main", () => shot);
    await b.presence();
    const r = await call("get_snapshot", { ids: ["nope"] });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/No elements match/);
    expect(b.rpcs).toHaveLength(0);
  });

  it("saveToFile writes the PNG under .napkin/snapshots and answers with its path, not the image", async () => {
    await seed("main", TWO_BOXES);
    const b = await fakeBrowser("main", () => shot);
    await b.presence();
    const r = await call("get_snapshot", { saveToFile: true, labels: true });
    expect(r.isError).toBe(false);
    expect(r.content).toHaveLength(1);
    expect(r.content[0]!.type).toBe("text");
    const meta = parse(r);
    const snapshots = join(dir, ".napkin", "snapshots");
    expect(meta.file).toMatch(new RegExp(`^${snapshots}/main-\\d{8}-\\d{6}-\\d{3}\\.png$`));
    expect(meta).toMatchObject({ board: "main", width: 100, height: 50, legend: { "1": "a", "2": "b" } });
    expect(await readFile(meta.file, "utf8")).toBe("hello");
    expect(await readFile(join(snapshots, ".gitignore"), "utf8")).toBe("*\n");
    // The snapshots folder is not a board.
    expect(parse(await call("list_boards")).boards.map((x: { name: string }) => x.name)).toEqual(["main"]);
  });

  it("saveToFile keeps only the newest snapshot files, across boards", async () => {
    await seed("main", TWO_BOXES);
    const snapshots = join(dir, ".napkin", "snapshots");
    await mkdir(snapshots, { recursive: true });
    // Older files of another board, whose name sorts after "main".
    for (let i = 0; i < 25; i++) {
      await writeFile(join(snapshots, `zeta-20200101-0000${String(i).padStart(2, "0")}-000.png`), "old");
    }
    const b = await fakeBrowser("main", () => shot);
    await b.presence();
    const first = parse(await call("get_snapshot", { saveToFile: true })).file;
    const second = parse(await call("get_snapshot", { saveToFile: true })).file;
    expect(second).not.toBe(first);
    const files = (await readdir(snapshots)).filter((f) => f.endsWith(".png"));
    expect(files).toHaveLength(KEEP_SNAPSHOT_FILES);
    expect(files).toContain(first.split("/").pop());
    expect(files).toContain(second.split("/").pop());
    expect(files).not.toContain("zeta-20200101-000000-000.png");
  });

  it("errors with the board URL when no browser opens the board", { timeout: 10_000 }, async () => {
    await seed("main", TWO_BOXES);
    const r = await call("get_snapshot");
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`${daemon.url}/?board=main`);
  });
});

const bboxOf = (e: ApplyParams["create"][number]): [number, number, number, number] =>
  "width" in e ? [e.x, e.y, e.width, e.height] : "x" in e ? [e.x, e.y, 40, 25] : [0, 0, 10, 10];

/** What a browser that applied the change faithfully would answer (`busy`: ids it pretends the user is typing in). */
function applied(params: ApplyParams, busy: string[] = []): ApplyResult {
  const updates = params.update.filter((u) => !busy.includes(u.id));
  return {
    created: params.create.map((e) => ({ id: e.id, type: e.type, bbox: bboxOf(e) })),
    updated: updates.map((u) => ({ id: u.id, type: "rectangle", bbox: [u.x ?? u.dx ?? 0, u.y ?? u.dy ?? 0, 100, 50] })),
    deleted: params.delete.flatMap((id) => (id === "a" ? ["a", "ta"] : [id])),
    missing: [],
    busy: params.update.filter((u) => busy.includes(u.id)).map((u) => u.id),
  };
}

/**
 * A board window that applies every change it is asked to make: like the real
 * one, it syncs the new shapes to the daemon before it answers.
 */
async function drawingBrowser(busy: string[] = []) {
  const b = await fakeBrowser("main", (msg, ws) => {
    if (msg.method !== "apply") return undefined;
    const shapes = msg.params.create
      .filter((e) => "x" in e)
      .map((e) => {
        const [x, y, width, height] = bboxOf(e);
        return el({ id: e.id, type: e.type, x, y, width, height });
      });
    if (shapes.length > 0) ws.send(JSON.stringify({ type: "elements", elements: shapes }));
    return { ok: true, result: applied(msg.params, busy) };
  });
  await b.presence();
  return b;
}

describe("add_elements", () => {
  it("plans the change, has the browser apply it and reports the new ids with their refs", async () => {
    await seed("main", TWO_BOXES);
    const b = await drawingBrowser();
    const r = await call("add_elements", {
      elements: [
        { type: "rectangle", ref: "cache", label: "Cache", near: { to: { text: "beta" } } },
        { type: "arrow", from: { id: "b" }, to: { ref: "cache" }, label: "reads" },
      ],
    });
    expect(r.isError).toBe(false);
    expect(b.rpcs).toHaveLength(1);
    const { method, params } = b.rpcs[0]!;
    expect(method).toBe("apply");
    expect(params.update).toEqual([]);
    expect(params.delete).toEqual([]);
    expect(params.toast).toBe("An agent added 2 elements");
    // The window must not apply it after the daemon has stopped waiting (15 s).
    expect(params.deadline).toBeGreaterThan(Date.now() + 10_000);
    expect(params.deadline).toBeLessThan(Date.now() + 15_000);
    const [box, arrow] = params.create;
    // Right of Beta (300..400) by the default gap, centred on it vertically.
    expect(box).toMatchObject({ type: "rectangle", label: "Cache", x: 480, y: -10, width: 120, height: 70 });
    expect(box!.style).toEqual({ strokeColor: "#1971c2" });
    expect(box!.meta).toMatchObject({ author: "agent", op: "add" });
    expect(arrow).toMatchObject({ type: "arrow", start: { id: "b" }, end: { id: box!.id }, label: "reads" });

    const out = parse(r);
    expect(out.board).toBe("main");
    expect(out.created).toEqual([
      { id: box!.id, ref: "cache", type: "rectangle", bbox: [480, -10, 120, 70] },
      { id: arrow!.id, type: "arrow", bbox: [0, 0, 10, 10] },
    ]);
    expect(out).toMatchObject({ updated: [], deleted: [] });
    expect(out.missing).toBeUndefined();
    expect(out.hint).toContain("Ctrl+Z");
    expect(out.hint).not.toContain("proposal");
  });

  it("explains how to accept or reject proposals", async () => {
    const b = await drawingBrowser();
    const out = parse(await call("add_elements", { elements: [{ type: "text", text: "idea" }], proposal: true }));
    expect(b.rpcs[0]!.params.create[0]!.meta.proposal).toBe(true);
    expect(b.rpcs[0]!.params.toast).toBe("An agent suggested 1 element");
    expect(out.hint).toMatch(/update_elements \{id, accept: true\}.*delete_elements/);
  });

  it("plans parallel calls one after the other, so they don't land on the same spot", async () => {
    const b = await drawingBrowser();
    const results = await Promise.all(
      ["A", "B", "C"].map((label) => call("add_elements", { elements: [{ type: "rectangle", label }] })),
    );
    expect(results.every((r) => !r.isError)).toBe(true);
    const spots = b.rpcs.map((rpc) => {
      const e = rpc.params.create[0]!;
      return "x" in e ? `${e.x},${e.y}` : "";
    });
    // Centred in the 1000 × 800 view, then stepping right past each earlier box.
    expect(spots.sort()).toEqual(["440,365", "640,365", "840,365"]);
  });

  it("rejects unknown fields, naming the right one", async () => {
    const b = await drawingBrowser();
    const r = await call("add_elements", { elements: [{ type: "rectangle", text: "Cache" }] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("rectangle takes label, not text");
    expect(b.rpcs).toHaveLength(0);
    const tools = (await client.listTools()).tools.filter(
      (t) => t.name.endsWith("_elements") && t.name !== "get_elements",
    );
    for (const t of tools) expect(t.inputSchema).toMatchObject({ additionalProperties: false });
  });

  it("returns planner errors without asking the browser", async () => {
    await seed("main", TWO_BOXES);
    const b = await drawingBrowser();
    const r = await call("add_elements", { elements: [{ type: "arrow", from: { text: "Gamma" }, to: { id: "a" } }] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('no shape or text reads "Gamma"');
    expect(r.text).toContain('"Alpha", "Beta"');
    expect(b.rpcs).toHaveLength(0);
  });

  it("refuses a malformed answer from the browser", async () => {
    const b = await fakeBrowser("main", () => ({ ok: true, result: { created: "lots" } }));
    await b.presence();
    const r = await call("add_elements", { elements: [{ type: "rectangle" }] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("invalid answer");
    expect(r.text).toContain("get_elements");
  });

  it("passes on a browser's failure", async () => {
    const b = await fakeBrowser("main", () => ({ ok: false, error: "scene exploded" }));
    await b.presence();
    const r = await call("add_elements", { elements: [{ type: "rectangle" }] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Drawing failed: scene exploded");
    // A failed write doesn't hold up the next one.
    expect((await call("add_elements", { elements: [{ type: "rectangle" }] })).text).toContain("scene exploded");
    expect(b.rpcs).toHaveLength(2);
  });

  it("asks for the board to be opened when no browser has it", { timeout: 10_000 }, async () => {
    const r = await call("add_elements", { elements: [{ type: "rectangle" }] });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(
      `Drawing needs the board open in a browser. Ask the user to open ${daemon.url}/?board=main and then retry.`,
    );
  });
});

describe("update_elements", () => {
  it("sends relative moves through and reports the updated elements", async () => {
    await seed("main", TWO_BOXES);
    const b = await drawingBrowser();
    const out = parse(await call("update_elements", { updates: [{ id: "tb", dx: 10, dy: 20, label: "Beta 2" }] }));
    expect(b.rpcs[0]!.params.update).toEqual([{ id: "b", dx: 10, dy: 20, text: "Beta 2" }]);
    expect(b.rpcs[0]!.params.toast).toBe("An agent updated 1 element");
    expect(out.updated).toEqual([{ id: "b", type: "rectangle", bbox: [10, 20, 100, 50] }]);
    expect(out.busy).toBeUndefined();
  });

  it("reports elements left alone because the user is editing them", async () => {
    await seed("main", TWO_BOXES);
    await drawingBrowser(["b"]);
    const out = parse(
      await call("update_elements", {
        updates: [
          { id: "a", dx: 1 },
          { id: "b", label: "x" },
        ],
      }),
    );
    expect(out.updated.map((u: { id: string }) => u.id)).toEqual(["a"]);
    expect(out.busy).toEqual(["b"]);
    expect(out.hint).toMatch(/busy were left alone because the user is editing them; retry/);
  });

  it("refuses to move an attached arrow", async () => {
    await seed("main", TWO_BOXES);
    const b = await drawingBrowser();
    const r = await call("update_elements", { updates: [{ id: "arr", dx: 10 }] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("move those shapes instead");
    expect(b.rpcs).toHaveLength(0);
  });

  it("rejects unknown fields by name", async () => {
    await seed("main", TWO_BOXES);
    const r = await call("update_elements", { updates: [{ id: "a", proposal: false }] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("update takes accept, not proposal");
  });
});

describe("delete_elements", () => {
  it("deletes what the filters pick and reports labels deleted with their shapes", async () => {
    await seed("main", TWO_BOXES);
    const b = await drawingBrowser();
    const out = parse(await call("delete_elements", { ids: ["a", "gone"] }));
    // The label goes with its shape, so it is not sent separately.
    expect(b.rpcs[0]!.params.delete).toEqual(["a"]);
    expect(b.rpcs[0]!.params.toast).toBe("An agent deleted 1 element");
    expect(out.deleted).toEqual(["a", "ta"]);
    expect(out.missing).toEqual(["gone"]);
  });

  it("takes a label only with its shape", async () => {
    await seed("main", [
      { id: "svc", x: 0, y: 0, width: 800, height: 600, boundElements: [{ id: "svcL", type: "text" }] },
      { id: "svcL", type: "text", text: "Payments", x: 320, y: 287, width: 160, height: 25, containerId: "svc" },
      {
        id: "pen",
        type: "freedraw",
        x: 350,
        y: 250,
        width: 100,
        height: 40,
        points: [
          [0, 0],
          [100, 40],
        ],
      },
    ]);
    const b = await drawingBrowser();
    await call("delete_elements", { bbox: { x: 300, y: 240, width: 200, height: 120 } });
    expect(b.rpcs[0]!.params.delete).toEqual(["pen"]);
  });

  it("takes only elements entirely inside bbox", async () => {
    await seed("main", [
      { id: "frame", type: "frame", x: -1000, y: -1000, width: 5000, height: 5000 },
      {
        id: "pen",
        type: "freedraw",
        x: 2000,
        y: 2000,
        width: 60,
        height: 40,
        points: [
          [0, 0],
          [60, 40],
        ],
      },
      {
        id: "long",
        type: "freedraw",
        x: 1500,
        y: 1500,
        width: 1000,
        height: 1000,
        points: [
          [0, 0],
          [1000, 0],
          [1000, 1000],
        ],
      },
    ]);
    const b = await drawingBrowser();
    await call("delete_elements", { bbox: { x: 1990, y: 1990, width: 80, height: 60 } });
    expect(b.rpcs[0]!.params.delete).toEqual(["pen"]);
  });

  it("filters by type and author", async () => {
    await seed("main", TWO_BOXES);
    const b = await drawingBrowser();
    await call("delete_elements", { types: ["rectangle"], author: "user" });
    expect(b.rpcs[0]!.params.delete).toEqual(["b"]);
  });

  it("needs a filter, and says when nothing matched", async () => {
    await seed("main", TWO_BOXES);
    const b = await drawingBrowser();
    const r = await call("delete_elements", {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Say what to delete");
    const none = parse(await call("delete_elements", { types: ["image"] }));
    expect(none).toMatchObject({ deleted: [] });
    expect(none.hint).toContain("No elements matched, so nothing was deleted.");
    expect(b.rpcs).toHaveLength(0);
  });
});

describe("replace_elements", () => {
  it("deletes and draws in one apply request", async () => {
    await seed("main", [
      ...TWO_BOXES,
      {
        id: "s1",
        type: "freedraw",
        x: 0,
        y: 200,
        width: 100,
        height: 60,
        points: [
          [0, 0],
          [100, 60],
        ],
      },
    ]);
    const b = await drawingBrowser();
    const out = parse(
      await call("replace_elements", {
        delete: { ids: ["s1"] },
        elements: [
          { type: "rectangle", ref: "q", label: "Queue", x: 0, y: 200, width: 100, height: 60 },
          { type: "arrow", from: { text: "Alpha" }, to: { ref: "q" } },
        ],
      }),
    );
    const params = b.rpcs[0]!.params;
    expect(params.delete).toEqual(["s1"]);
    expect(params.create.map((e) => e.type)).toEqual(["rectangle", "arrow"]);
    expect(params.create[0]!.style).toEqual({ strokeColor: "#1e1e1e" });
    expect(params.create[1]).toMatchObject({ start: { id: "a" }, end: { id: params.create[0]!.id } });
    expect(params.toast).toBe("An agent tidied 1 stroke into 2 elements");
    expect(out.deleted).toEqual(["s1"]);
    expect(out.created.map((c: { ref?: string }) => c.ref)).toEqual(["q", undefined]);
  });

  it("does not take proposal: its deletes are real", async () => {
    await seed("main", TWO_BOXES);
    const b = await drawingBrowser();
    const r = await call("replace_elements", {
      delete: { ids: ["a"] },
      elements: [{ type: "rectangle" }],
      proposal: true,
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("proposal");
    expect(b.rpcs).toHaveLength(0);
  });

  it("refuses items that refer to elements it deletes", async () => {
    await seed("main", TWO_BOXES);
    const b = await drawingBrowser();
    const r = await call("replace_elements", {
      delete: { ids: ["a"] },
      elements: [{ type: "arrow", from: { id: "a" }, to: { id: "b" } }],
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("is deleted by this call");
    expect(b.rpcs).toHaveLength(0);
  });
});

describe("write timing", () => {
  /** The daemon's tool context with a short time limit, to call write handlers directly. */
  const quick = (): ToolContext => ({
    store: daemon.store,
    hub: daemon.hub,
    boardUrl: (board) => `${daemon.url}/?board=${board}`,
    applyTimeoutMs: 6000,
  });
  const box = { elements: [{ type: "rectangle" as const }] };
  const textOf = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;

  /** A window that answers each apply after `ms` (or never). */
  async function slowBrowser(ms: number | null) {
    const b = await fakeBrowser("main", (msg, ws) => {
      if (ms !== null)
        setTimeout(
          () =>
            ws.send(JSON.stringify({ type: "rpc_result", rpcId: msg.rpcId, ok: true, result: applied(msg.params) })),
          ms,
        );
      return undefined;
    });
    await b.presence();
    return b;
  }

  it("counts time spent queued: a write that waited too long is not sent", async () => {
    const b = await slowBrowser(1500);
    const [first, second] = await Promise.all([addElements(quick(), box), addElements(quick(), box)]);
    expect(first.isError).toBeUndefined();
    expect(second.isError).toBe(true);
    expect(textOf(second)).toContain("Nothing was drawn");
    expect(b.rpcs).toHaveLength(1);
    // The browser is told when to give up: before the daemon stops waiting.
    expect(b.rpcs[0]!.params.deadline).toBeLessThan(Date.now() + 6000);
  });

  it("does not send a call cancelled while it was queued", async () => {
    const b = await slowBrowser(500);
    const cancel = new AbortController();
    const first = addElements(quick(), box);
    const second = addElements(quick(), box, cancel.signal);
    cancel.abort();
    expect((await first).isError).toBeUndefined();
    expect(textOf(await second)).toBe("The call was cancelled; nothing was drawn.");
    expect(b.rpcs).toHaveLength(1);
  });

  it("stops waiting for a browser when the call is cancelled", async () => {
    const cancel = new AbortController();
    const started = Date.now();
    const pending = addElements(quick(), box, cancel.signal);
    setTimeout(() => cancel.abort(), 200);
    expect(textOf(await pending)).toBe("The call was cancelled; nothing was drawn.");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("says the change may still appear when the browser never answers", { timeout: 10_000 }, async () => {
    const b = await slowBrowser(null);
    const r = await addElements(quick(), box);
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe(
      "The browser window did not answer in time. The change may still appear: check the board with get_elements before retrying.",
    );
    expect(b.rpcs).toHaveLength(1);
  });
});

describe("edge cases", () => {
  it("lists a board whose file can't be read with its error, alongside the others", async () => {
    await seed("main", TWO_BOXES);
    await mkdir(join(dir, ".napkin"), { recursive: true });
    await writeFile(join(dir, ".napkin", "broken.excalidraw"), "{ not json");
    const { boards } = parse(await call("list_boards"));
    expect(boards.map((b: { name: string }) => b.name)).toEqual(["broken", "main"]);
    expect(boards[0].error).toMatch(/broken\.excalidraw/);
    expect(boards[1]).toMatchObject({ name: "main", elements: 5 });
  });

  it("reports a snapshot that rendered but could not be saved to a file", async () => {
    await seed("main", TWO_BOXES);
    // A file where the snapshots folder should be.
    await mkdir(join(dir, ".napkin"), { recursive: true });
    await writeFile(join(dir, ".napkin", "snapshots"), "in the way");
    const b = await fakeBrowser("main", () => shot);
    await b.presence();
    const r = await call("get_snapshot", { saveToFile: true });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^Snapshot rendered but could not be saved: /);
  });

  it("says how many elements a tagged snapshot left untagged", async () => {
    await seed("main", TWO_BOXES);
    const b = await fakeBrowser("main", () => ({ ok: true, result: { ...shot.result, untagged: 3 } }));
    await b.presence();
    const meta = JSON.parse((await call("get_snapshot", { labels: true })).content[1]!.text!);
    expect(meta.untagged).toBe("3 elements (pen strokes last) have no tag; use get_elements for their ids.");
  });

  it("reads a frame by id together with what is in it", async () => {
    await seed("main", [
      { id: "fr", type: "frame", x: 0, y: 0, width: 500, height: 300 },
      { id: "in", x: 10, y: 10, frameId: "fr" },
      { id: "out", x: 900, y: 0, frameId: null },
    ]);
    const r = parse(await call("get_elements", { ids: ["fr"] }));
    expect(r.elements.map((e: { id: string }) => e.id).sort()).toEqual(["fr", "in"]);
  });

  it("reads free-standing text inside a picked shape as its label", async () => {
    await seed("main", [
      { id: "box", x: 0, y: 0, width: 200, height: 100 },
      { id: "t", type: "text", x: 50, y: 40, width: 60, height: 20, text: "Cache" },
      { id: "far", type: "text", x: 600, y: 40, width: 60, height: 20, text: "Elsewhere" },
    ]);
    const g = JSON.parse((await call("get_graph", { ids: ["box"], format: "json" })).content[0]!.text!);
    expect(g.nodes.map((n: { id: string; label: string }) => [n.id, n.label])).toEqual([["box", "Cache"]]);
    expect(JSON.stringify(g)).not.toContain("Elsewhere");
  });

  it("deletes nothing for unknown ids and names them", async () => {
    await seed("main", TWO_BOXES);
    const b = await fakeBrowser("main", (msg) => ({ ok: true, result: applied(msg.params) }));
    await b.presence();
    const r = parse(await call("delete_elements", { ids: ["nope", "gone"] }));
    expect(r).toMatchObject({ deleted: [], missing: ["nope", "gone"] });
    expect(b.rpcs).toHaveLength(0);
  });

  it("refuses to delete or replace the selection when nothing is selected", async () => {
    await seed("main", TWO_BOXES);
    const b = await fakeBrowser("main", (msg) => ({ ok: true, result: applied(msg.params) }));
    await b.presence({ selectedIds: [] });
    for (const r of [
      await call("delete_elements", { scope: "selection" }),
      await call("replace_elements", {
        delete: { scope: "selection" },
        elements: [{ type: "rectangle", x: 0, y: 0, label: "New" }],
      }),
    ]) {
      expect(r.isError).toBe(true);
      expect(r.text).toBe("The user has nothing selected on the board.");
    }
    expect(b.rpcs).toHaveLength(0);
  });

  it("tidy words a viewport scope as what is on the user's screen", async () => {
    const r = await client.getPrompt({ name: "tidy", arguments: { scope: "viewport" } });
    expect((r.messages[0]!.content as { text: string }).text).toContain(
      'Tidy my pen sketch on the part of the board on my screen into clean shapes, using the napkin tools (pass scope: "viewport")',
    );
  });

  it("diagram_to_plan explains a board it could not read instead of failing", async () => {
    await mkdir(join(dir, ".napkin"), { recursive: true });
    await writeFile(join(dir, ".napkin", "main.excalidraw"), "{ not json");
    const r = await client.getPrompt({ name: "diagram_to_plan" });
    expect((r.messages[0]!.content as { text: string }).text).toMatch(
      /\(Could not read the diagram: .*main\.excalidraw/,
    );
  });
});
