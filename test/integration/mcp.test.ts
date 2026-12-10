// Drives the daemon's /mcp endpoint with the real MCP SDK client, with fake browsers on /ws.
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startDaemon, type Daemon } from "../../src/server/http.js";
import {
  PROTOCOL_VERSION,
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
  { id: "a", x: 0, y: 0, boundElements: [{ id: "ta", type: "text" }, { id: "arr", type: "arrow" }], customData: { napkin: { author: "agent" } } },
  { id: "ta", type: "text", x: 10, y: 10, width: 40, height: 20, text: "Alpha", containerId: "a" },
  { id: "b", x: 300, y: 0, boundElements: [{ id: "tb", type: "text" }, { id: "arr", type: "arrow" }] },
  { id: "tb", type: "text", x: 310, y: 10, width: 40, height: 20, text: "Beta", containerId: "b" },
  {
    id: "arr",
    type: "arrow",
    x: 100,
    y: 25,
    width: 200,
    height: 0,
    points: [[0, 0], [200, 0]],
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

interface RpcMsg {
  rpcId: string;
  method: string;
  params: SnapshotParams;
}

/** A browser window: joins a board, reports presence and answers rpc requests. */
async function fakeBrowser(board: string, onRpc?: (msg: RpcMsg) => unknown) {
  const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`);
  sockets.push(ws);
  const rpcs: RpcMsg[] = [];
  let welcomed: () => void;
  const welcome = new Promise<void>((r) => (welcomed = r));
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString()) as ServerMessage;
    if (msg.type === "welcome") welcomed();
    if (msg.type === "rpc") {
      rpcs.push(msg as RpcMsg);
      if (onRpc) {
        const reply = onRpc(msg as RpcMsg);
        if (reply !== undefined) ws.send(JSON.stringify({ type: "rpc_result", rpcId: msg.rpcId, ...(reply as object) }));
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
      await waitFor(() => daemon.hub.presence(board) !== undefined && JSON.stringify(daemon.hub.presence(board)) === JSON.stringify(full));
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
  it("lists the four read tools and has instructions", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["get_elements", "get_graph", "get_snapshot", "list_boards"]);
    expect(client.getInstructions()).toContain("get_snapshot");
  });

  it("rejects an invalid board name", async () => {
    const r = await client.callTool({ name: "get_elements", arguments: { board: "BAD" } }).catch((e: Error) => e);
    if (r instanceof Error) {
      expect(r.message).toMatch(/board|invalid|pattern/i);
    } else {
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.content)).toMatch(/board|invalid|pattern/i);
    }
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
    expect(byId.a).toMatchObject({ type: "rectangle", bbox: [0, 0, 100, 50], author: "agent", label: "Alpha", boundArrows: ["arr"] });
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
      points: [[0, 0], [5, 5], [10, 10]],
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
    expect(ids(parse(await call("get_elements", { bbox: { x: 320, y: 0, width: 10, height: 10 } })))).toEqual(["b", "tb"]);
    expect(ids(parse(await call("get_elements", { types: ["arrow"] })))).toEqual(["arr"]);
    expect(ids(parse(await call("get_elements", { types: ["rectangle", "text"] })))).toEqual(["a", "b", "ta", "tb"]);
    expect(ids(parse(await call("get_elements", { author: "agent" })))).toEqual(["a"]);
    expect(ids(parse(await call("get_elements", { author: "user" })))).toEqual(["arr", "b", "ta", "tb"]);
    // Filters combine with AND.
    expect(ids(parse(await call("get_elements", { ids: ["a", "b"], types: ["rectangle"], author: "agent" })))).toEqual(["a"]);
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
    for (const scope of ["selection", "viewport"]) {
      const r = await call("get_elements", { scope });
      expect(r.isError).toBe(true);
      expect(r.text).toContain(`${daemon.url}/?board=main`);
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
    expect(g.nodes.map((n: { id: string; label: string }) => [n.id, n.label])).toEqual([["a", "Alpha"], ["b", "Beta"]]);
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
    await seed("main", [{ id: "f", type: "freedraw", width: 50, height: 50, points: [[0, 0], [50, 50]] }]);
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
  result: { data: PNG, width: 100, height: 50, sceneBox: { x: -10.4, y: 0.6, width: 120.5, height: 60 }, legend: { "1": "a", "2": "b" } },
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

  it("errors with the board URL when no browser opens the board", { timeout: 10_000 }, async () => {
    await seed("main", TWO_BOXES);
    const r = await call("get_snapshot");
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`${daemon.url}/?board=main`);
  });
});
