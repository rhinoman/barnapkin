// An MCP client reading a board that is open in headless Chromium: the
// snapshot is rendered by the real Excalidraw exporter, and presence
// (selection, viewport) comes from the real page.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startDaemon, type Daemon } from "../../src/server/http.js";
import type { BoardElement } from "../../src/shared/protocol.js";

const WEB_ROOT = resolve(import.meta.dirname, "../../dist/web");
const IGNORED_ERRORS = [/Permissions policy violation: unload/];

let browser: Browser;
let dir: string;
let daemon: Daemon;
let client: Client;
let pageErrors: string[];
let pages: Page[];

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser.close();
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "napkin-e2e-mcp-"));
  daemon = await startDaemon({ napkinDir: join(dir, ".napkin"), webRoot: WEB_ROOT, port: 0 });
  client = new Client({ name: "e2e", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp`)));
  pageErrors = [];
  pages = [];
});

afterEach(async () => {
  await client.close();
  await Promise.all(pages.map((p) => p.context().close()));
  await daemon.close();
  await rm(dir, { recursive: true, force: true });
  // Every test fails if the page logged an unexpected error.
  // oxlint-disable-next-line vitest/no-standalone-expect
  expect(pageErrors).toEqual([]);
});

async function openBoard(board = "main"): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  pages.push(page);
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !IGNORED_ERRORS.some((re) => re.test(msg.text()))) pageErrors.push(msg.text());
  });
  await page.goto(`${daemon.url}/?board=${board}&debug`);
  await page.locator('[title="synced"]').waitFor({ timeout: 15_000 });
  return page;
}

/** Two labelled boxes joined by an arrow, as Excalidraw would save them. */
function diagram(): BoardElement[] {
  const base = {
    angle: 0,
    version: 1,
    versionNonce: 1,
    isDeleted: false,
    strokeColor: "#1e1e1e",
    strokeStyle: "solid",
  };
  const box = (id: string, x: number, label: string) => [
    {
      ...base,
      id,
      type: "rectangle",
      x,
      y: 100,
      width: 160,
      height: 80,
      boundElements: [
        { id: `${id}-label`, type: "text" },
        { id: "flow", type: "arrow" },
      ],
    },
    {
      ...base,
      id: `${id}-label`,
      type: "text",
      x: x + 40,
      y: 128,
      width: 80,
      height: 25,
      text: label,
      originalText: label,
      fontSize: 20,
      containerId: id,
      textAlign: "center",
      verticalAlign: "middle",
    },
  ];
  return [
    ...box("api", 100, "API"),
    ...box("db", 500, "Database"),
    {
      ...base,
      id: "flow",
      type: "arrow",
      x: 261,
      y: 140,
      width: 238,
      height: 0,
      points: [
        [0, 0],
        [238, 0],
      ],
      startBinding: { elementId: "api", focus: 0, gap: 1 },
      endBinding: { elementId: "db", focus: 0, gap: 1 },
      startArrowhead: null,
      endArrowhead: "arrow",
    },
  ] as unknown as BoardElement[];
}

type Content = { type: string; text?: string; data?: string; mimeType?: string }[];

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  return { content: result.content as Content, isError: result.isError === true };
}

/** Width and height from a PNG's IHDR chunk. */
function pngSize(base64: string): { width: number; height: number } {
  const bytes = Buffer.from(base64, "base64");
  expect(bytes.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

describe("MCP reads with the board open", () => {
  it("renders a snapshot of the board, of part of it, and with numbered tags", async () => {
    (await daemon.store.open("main")).apply(diagram());
    await openBoard();

    const whole = await call("get_snapshot");
    expect(whole.isError).toBe(false);
    const [image, info] = whole.content;
    expect(image).toMatchObject({ type: "image", mimeType: "image/png" });
    const meta = JSON.parse(info!.text!);
    expect(pngSize(image!.data!)).toEqual({ width: meta.width, height: meta.height });
    // The diagram spans x 100..660 and y 100..180, plus 10px padding; drawn 1:1 since it is small.
    expect(meta.sceneBox).toMatchObject({ x: 90, y: 90, width: 580, height: 100 });
    expect(meta.width).toBe(580);

    const part = JSON.parse((await call("get_snapshot", { ids: ["db"] })).content[1]!.text!);
    expect(part.sceneBox).toMatchObject({ x: 490, width: 180 });

    const tagged = await call("get_snapshot", { labels: true, maxSize: 256 });
    const taggedMeta = JSON.parse(tagged.content[1]!.text!);
    // Labels inside boxes get no tag of their own.
    expect(Object.values(taggedMeta.legend).sort()).toEqual(["api", "db", "flow"]);
    expect(Math.max(taggedMeta.width, taggedMeta.height)).toBe(256);

    // For agents that can't take images: the same PNG, written to a file.
    const saved = await call("get_snapshot", { saveToFile: true });
    expect(saved.content).toHaveLength(1);
    const savedMeta = JSON.parse(saved.content[0]!.text!);
    expect(pngSize((await readFile(savedMeta.file)).toString("base64"))).toEqual({
      width: meta.width,
      height: meta.height,
    });

    // The scene itself never gets the tags.
    const sceneIds = await pages[0]!.evaluate(() =>
      (window as unknown as { napkinApi: { getSceneElements(): { id: string }[] } }).napkinApi
        .getSceneElements()
        .map((e) => e.id),
    );
    expect(sceneIds.sort()).toEqual(["api", "api-label", "db", "db-label", "flow"]);
  });

  it("reports the exact area a snapshot covers when the board has a frame", async () => {
    const base = {
      angle: 0,
      version: 1,
      versionNonce: 1,
      isDeleted: false,
      strokeColor: "#1e1e1e",
      strokeStyle: "solid",
    };
    (await daemon.store.open("main")).apply([
      { ...base, id: "frame", type: "frame", x: 0, y: 0, width: 400, height: 300, name: "Backend", frameId: null },
      // Reaches past the frame's right edge; the exporter clips it to the frame.
      { ...base, id: "wide", type: "rectangle", x: 100, y: 100, width: 500, height: 60, frameId: "frame" },
    ] as unknown as BoardElement[]);
    await openBoard();

    const shot = await call("get_snapshot", { labels: true });
    const meta = JSON.parse(shot.content[1]!.text!);
    expect(pngSize(shot.content[0]!.data!)).toEqual({ width: meta.width, height: meta.height });
    // Drawn 1:1, so the image is exactly as large as the scene area it reports.
    expect(meta.sceneBox.width).toBeCloseTo(meta.width, -1);
    expect(meta.sceneBox.height).toBeCloseTo(meta.height, -1);
    expect(meta.sceneBox.x).toBe(-20); // the frame's tag is centred on its corner at x 0, plus 10px padding
    expect(meta.sceneBox.width).toBeLessThan(450); // the clipped child does not widen it
    expect(meta.sceneBox.y).toBeLessThan(-20); // the frame name sits above the frame
    expect(Object.values(meta.legend)).toEqual(["frame", "wide"]);

    // Selecting the frame means its contents too.
    await pages[0]!.evaluate(() =>
      (window as unknown as { napkinApi: { updateScene(s: unknown): void } }).napkinApi.updateScene({
        appState: { selectedElementIds: { frame: true } },
      }),
    );
    let ids: string[] = [];
    for (const start = Date.now(); Date.now() - start < 5000 && ids.length < 2;) {
      const r = await call("get_elements", { scope: "selection", points: "none" });
      if (!r.isError) ids = (JSON.parse(r.content[0]!.text!).elements as { id: string }[]).map((e) => e.id);
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(ids.sort()).toEqual(["frame", "wide"]);
  });

  it("reads the graph, and what the user has selected and is looking at", async () => {
    (await daemon.store.open("main")).apply(diagram());
    const page = await openBoard();

    const graph = await call("get_graph", { format: "mermaid" });
    expect(graph.content[0]!.text).toBe('flowchart LR\n  n1["API"]\n  n2["Database"]\n  n1 --> n2');

    await page.evaluate(() =>
      (window as unknown as { napkinApi: { updateScene(s: unknown): void } }).napkinApi.updateScene({
        appState: { selectedElementIds: { db: true } },
      }),
    );
    let selected: { count: number; elements: { id: string }[]; viewport: unknown } | undefined;
    for (const start = Date.now(); Date.now() - start < 5000;) {
      const r = await call("get_elements", { scope: "selection", points: "none" });
      if (!r.isError) {
        selected = JSON.parse(r.content[0]!.text!);
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(selected?.elements.map((e) => e.id).sort()).toEqual(["db", "db-label"]);
    expect(selected?.viewport).toMatchObject({ width: expect.any(Number), height: expect.any(Number) });

    const visible = JSON.parse((await call("get_elements", { scope: "viewport", points: "none" })).content[0]!.text!);
    expect(visible.count).toBe(5);
  });
});

// --- Writes -----------------------------------------------------------------

type Compact = {
  id: string;
  type: string;
  bbox: number[];
  label?: string;
  start?: string;
  end?: string;
  author: string;
};

async function elements(args: Record<string, unknown> = {}): Promise<Compact[]> {
  return JSON.parse((await call("get_elements", { points: "none", ...args })).content[0]!.text!).elements;
}

/** The page's scene, as the user sees it. */
function sceneOf(page: Page): Promise<Record<string, unknown>[]> {
  return page.evaluate(() =>
    (window as unknown as { napkinApi: { getSceneElements(): Record<string, unknown>[] } }).napkinApi
      .getSceneElements()
      .map((e) => ({ ...e })),
  );
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 5000): Promise<T> {
  let value = await read();
  for (const start = Date.now(); !done(value) && Date.now() - start < ms;) {
    await new Promise((r) => setTimeout(r, 100));
    value = await read();
  }
  return value;
}

async function savedIds(): Promise<string[]> {
  try {
    const file = JSON.parse(await readFile(join(dir, ".napkin", "main.excalidraw"), "utf8"));
    return (file.elements as { id: string }[]).map((e) => e.id).sort();
  } catch {
    return [];
  }
}

/** A hand-drawn closed loop around a box area, as the pen would leave it. */
function stroke(id: string, x: number, y: number, w: number, h: number): BoardElement {
  const points = [
    [0, 0],
    [w, 0],
    [w, h],
    [0, h],
    [1, 1],
  ];
  return {
    id,
    type: "freedraw",
    x,
    y,
    width: w,
    height: h,
    angle: 0,
    points,
    pressures: [],
    simulatePressure: true,
    version: 1,
    versionNonce: 1,
    isDeleted: false,
    strokeColor: "#1e1e1e",
    strokeStyle: "solid",
    opacity: 100,
  } as unknown as BoardElement;
}

describe("MCP writes with the board open", () => {
  it("adds boxes joined by a bound arrow, saves them, and one Ctrl+Z takes them all back", async () => {
    const page = await openBoard();
    const added = await call("add_elements", {
      elements: [
        { type: "rectangle", ref: "api", label: "API", x: 0, y: 0 },
        { type: "rectangle", ref: "db", label: "Database", near: { to: { ref: "api" }, side: "right" } },
        { type: "arrow", from: { ref: "api" }, to: { ref: "db" }, label: "SQL" },
      ],
    });
    expect(added.isError).toBe(false);
    const out = JSON.parse(added.content[0]!.text!);
    expect(out.created.map((c: { ref?: string; type: string }) => c.ref ?? c.type)).toEqual(["api", "db", "arrow"]);
    const id = (ref: string) => out.created.find((c: { ref?: string }) => c.ref === ref).id as string;

    // The daemon has the elements as soon as the tool returns.
    const graph = await call("get_graph", { format: "mermaid" });
    expect(graph.content[0]!.text).toBe('flowchart LR\n  n1["API"]\n  n2["Database"]\n  n1 -->|"SQL"| n2');
    const arrow = (await elements({ types: ["arrow"] }))[0]!;
    expect(arrow).toMatchObject({ start: id("api"), end: id("db"), label: "SQL", author: "agent" });

    // The arrow runs from box edge to box edge in the user's scene.
    const scene = await sceneOf(page);
    const byId = new Map(scene.map((e) => [e.id as string, e]));
    const a = byId.get(id("api")) as { x: number; width: number };
    const d = byId.get(id("db")) as { x: number };
    const sceneArrow = byId.get(arrow.id) as { x: number; width: number; startBinding: unknown };
    expect(sceneArrow.x).toBeCloseTo(a.x + a.width + 6, 0);
    expect(sceneArrow.x + sceneArrow.width).toBeCloseTo(d.x - 6, 0);
    expect(sceneArrow.startBinding).toMatchObject({ elementId: id("api"), focus: 0, gap: 6 });

    // A snapshot renders them.
    expect((await call("get_snapshot")).isError).toBe(false);

    // Saved to the board file.
    const ids = await waitFor(savedIds, (s) => s.length === 6);
    expect(ids).toHaveLength(6); // 2 boxes, their labels, the arrow and its label

    // One undo in the user's window removes the whole write, everywhere.
    await page.keyboard.press("ControlOrMeta+z");
    expect(
      await waitFor(
        () => elements(),
        (e) => e.length === 0,
      ),
    ).toEqual([]);
    expect(await waitFor(savedIds, (s) => s.length === 0)).toEqual([]);
  });

  it("tidies pen strokes into shapes with one replace", async () => {
    (await daemon.store.open("main")).apply([
      stroke("s1", 0, 0, 160, 80),
      stroke("s2", 400, 0, 160, 80),
      stroke("s3", 170, 40, 220, 2),
    ]);
    const page = await openBoard();
    const tidied = await call("replace_elements", {
      delete: { types: ["freedraw"] },
      elements: [
        { type: "rectangle", ref: "a", label: "Web", x: 0, y: 0, width: 160, height: 80 },
        { type: "rectangle", ref: "b", label: "Queue", x: 400, y: 0, width: 160, height: 80 },
        { type: "arrow", from: { ref: "a" }, to: { ref: "b" } },
      ],
    });
    expect(tidied.isError).toBe(false);
    expect(JSON.parse(tidied.content[0]!.text!).deleted.sort()).toEqual(["s1", "s2", "s3"]);

    const after = await elements();
    expect(after.filter((e) => e.type === "freedraw")).toEqual([]);
    const graph = JSON.parse((await call("get_graph", { format: "json" })).content[0]!.text!);
    expect(graph.nodes.map((n: { label: string }) => n.label).sort()).toEqual(["Queue", "Web"]);
    expect(graph.edges).toHaveLength(1);

    // One undo brings the strokes back and removes the shapes.
    await page.keyboard.press("ControlOrMeta+z");
    const undone = await waitFor(
      () => elements(),
      (e) => e.every((x) => x.type === "freedraw") && e.length === 3,
    );
    expect(undone.map((e) => e.id).sort()).toEqual(["s1", "s2", "s3"]);
  });

  it("moves a box with its arrow, and turns a suggestion into a normal element", async () => {
    const page = await openBoard();
    const added = JSON.parse(
      (
        await call("add_elements", {
          proposal: true,
          elements: [
            { type: "rectangle", ref: "a", label: "A", x: 0, y: 0, width: 120, height: 60 },
            { type: "rectangle", ref: "b", label: "B", x: 300, y: 0, width: 120, height: 60 },
            { type: "arrow", ref: "ab", from: { ref: "a" }, to: { ref: "b" } },
          ],
        })
      ).content[0]!.text!,
    );
    const id = (ref: string) => added.created.find((c: { ref?: string }) => c.ref === ref).id as string;
    let byId = new Map((await sceneOf(page)).map((e) => [e.id as string, e]));
    expect(byId.get(id("a"))).toMatchObject({ strokeStyle: "dashed", opacity: 60 });

    const moved = await call("update_elements", {
      updates: [
        { id: id("b"), dy: 200 },
        { id: id("a"), accept: true },
      ],
    });
    expect(moved.isError).toBe(false);
    byId = new Map((await sceneOf(page)).map((e) => [e.id as string, e]));
    expect(byId.get(id("a"))).toMatchObject({ strokeStyle: "solid", opacity: 100 });
    expect(byId.get(id("b"))).toMatchObject({ y: 200 });
    const arrow = byId.get(id("ab")) as { y: number; height: number; points: number[][] };
    // The arrow now runs down to the moved box.
    expect(arrow.y + arrow.points.at(-1)![1]!).toBeGreaterThan(150);
    const arrowLabel = (await elements({ ids: [id("ab")] }))[0]!;
    expect(arrowLabel).toMatchObject({ start: id("a"), end: id("b") });
  });

  it("refuses to draw without a browser window but still reads", async () => {
    const added = await call("add_elements", { elements: [{ type: "rectangle", label: "X" }] });
    expect(added.isError).toBe(true);
    expect(added.content[0]!.text).toMatch(/open .*board=main/);
    expect((await call("get_elements")).isError).toBe(false);
  });
});
