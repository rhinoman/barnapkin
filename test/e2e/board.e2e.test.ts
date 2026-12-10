// The built board in headless Chromium against a real daemon: drawing, live
// sync between windows, persistence, reconnecting, and pen input.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startDaemon, type Daemon } from "../../src/server/http.js";

const WEB_ROOT = resolve(import.meta.dirname, "../../dist/web");

let browser: Browser;
let dir: string;
let daemon: Daemon;
let pageErrors: string[];
let pages: Page[];

/** Console noise from the headless shell itself, not from the board. */
const IGNORED_ERRORS = [/Permissions policy violation: unload/];

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser.close();
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "napkin-e2e-"));
  daemon = await start(0);
  pageErrors = [];
  pages = [];
});

afterEach(async () => {
  await Promise.all(pages.map((p) => p.context().close()));
  await daemon.close();
  await rm(dir, { recursive: true, force: true });
  // Every test fails if the page logged an unexpected error.
  // oxlint-disable-next-line vitest/no-standalone-expect
  expect(pageErrors).toEqual([]);
});

function start(port: number): Promise<Daemon> {
  return startDaemon({
    napkinDir: join(dir, ".napkin"),
    webRoot: WEB_ROOT,
    port,
    boardOptions: { saveDebounceMs: 20, saveMaxWaitMs: 100 },
  });
}

async function openBoard(board = "main"): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  pages.push(page);
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !IGNORED_ERRORS.some((re) => re.test(msg.text()))) pageErrors.push(msg.text());
  });
  page.on("requestfailed", (req) => pageErrors.push(`request failed: ${req.url()}`));
  page.on("response", (res) => {
    if (res.status() >= 400) pageErrors.push(`${res.status()} ${res.url()}`);
  });
  await page.goto(`${daemon.url}/?board=${board}&debug`);
  await waitForSynced(page);
  return page;
}

const waitForSynced = (page: Page) => page.locator('[title="synced"]').waitFor({ timeout: 15_000 });

/** Live elements in the page's Excalidraw scene, via the ?debug hook. */
function sceneElements(page: Page) {
  return page.evaluate(() =>
    (
      window as unknown as { napkinApi: { getSceneElements(): { id: string; type: string; text?: string }[] } }
    ).napkinApi
      .getSceneElements()
      .map((e) => ({ id: e.id, type: e.type, text: e.text })),
  );
}

async function savedElements(): Promise<
  { id: string; type: string; text?: string; pressures?: number[]; simulatePressure?: boolean }[]
> {
  try {
    return JSON.parse(await readFile(join(dir, ".napkin", "main.excalidraw"), "utf8")).elements;
  } catch {
    return [];
  }
}

async function drawRectangle(page: Page, x: number, y: number) {
  await page.keyboard.press("r");
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 120, y + 70, { steps: 5 });
  await page.mouse.up();
}

async function eventually<T>(read: () => Promise<T>, check: (value: T) => void, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  for (;;) {
    const value = await read();
    try {
      check(value);
      return;
    } catch (err) {
      if (Date.now() - start > timeoutMs) throw err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

describe("web board", () => {
  it("saves what the user draws and shows it live in a second window", async () => {
    const a = await openBoard();
    const b = await openBoard();

    await drawRectangle(a, 300, 250);
    await eventually(savedElements, (els) => expect(els.map((e) => e.type)).toEqual(["rectangle"]));
    await eventually(
      () => sceneElements(b),
      (els) => expect(els.map((e) => e.type)).toEqual(["rectangle"]),
    );

    // Text forces Excalidraw to load its fonts from the daemon (a 404 would fail the test).
    await b.keyboard.press("t");
    await b.mouse.click(600, 500);
    await b.keyboard.type("hello napkin");
    await b.keyboard.press("Escape");
    await eventually(savedElements, (els) =>
      expect(els.map((e) => e.text ?? e.type)).toEqual(["rectangle", "hello napkin"]),
    );
    await eventually(
      () => sceneElements(a),
      (els) => expect(els).toHaveLength(2),
    );

    // Deleting in one window removes it everywhere and from the file.
    await a.keyboard.press("ControlOrMeta+a");
    await a.keyboard.press("Delete");
    await eventually(savedElements, (els) => expect(els).toEqual([]));
    await eventually(
      () => sceneElements(b),
      (els) => expect(els).toEqual([]),
    );
  });

  it("restores the board after a reload and after a daemon restart", async () => {
    const page = await openBoard();
    await drawRectangle(page, 300, 250);
    await eventually(savedElements, (els) => expect(els).toHaveLength(1));

    await page.reload();
    await waitForSynced(page);
    expect(await sceneElements(page)).toHaveLength(1);

    // Restart the daemon on the same port: the page reconnects by itself.
    const port = daemon.port;
    await daemon.close();
    await page.locator('[title="offline"], [title="connecting"]').first().waitFor();
    daemon = await start(port);
    await waitForSynced(page);
    // Reconnecting surfaces a failed WebSocket attempt in the console; that is expected here.
    pageErrors = pageErrors.filter((e) => !e.includes("WebSocket"));

    await drawRectangle(page, 600, 450);
    await eventually(savedElements, (els) => expect(els).toHaveLength(2));
  });

  it("re-sends edits the daemon lost (e.g. it crashed before saving)", async () => {
    const page = await openBoard();
    await drawRectangle(page, 300, 250);
    await eventually(savedElements, (els) => expect(els).toHaveLength(1));

    // Simulate losing the save: stop the daemon, wipe its file, start it again.
    const port = daemon.port;
    await daemon.close();
    await rm(join(dir, ".napkin"), { recursive: true, force: true });
    daemon = await start(port);
    await waitForSynced(page);
    pageErrors = pageErrors.filter((e) => !e.includes("WebSocket"));

    // The page still has the rectangle and gives it back to the daemon.
    await eventually(savedElements, (els) => expect(els.map((e) => e.type)).toEqual(["rectangle"]));
  });

  it("does not let a window that missed a delete bring the element back", async () => {
    const a = await openBoard();
    const b = await openBoard();
    await drawRectangle(a, 300, 250);
    await eventually(
      () => sceneElements(b),
      (els) => expect(els).toHaveLength(1),
    );

    // Disconnect both windows and keep B offline (offline emulation only blocks
    // new connections), so only A sees the delete.
    const port = daemon.port;
    await daemon.close();
    await b.context().setOffline(true);
    daemon = await start(port);
    await waitForSynced(a);
    await a.keyboard.press("ControlOrMeta+a");
    await a.keyboard.press("Delete");
    await eventually(savedElements, (els) => expect(els).toEqual([]));

    // Restart again so the tombstone has to come from the file, not memory.
    await daemon.close();
    daemon = await start(port);
    await waitForSynced(a);

    // B comes back still holding the rectangle; the daemon's tombstone wins.
    await b.context().setOffline(false);
    await waitForSynced(b);
    await eventually(
      () => sceneElements(b),
      (els) => expect(els).toEqual([]),
    );
    await new Promise((r) => setTimeout(r, 300));
    expect(await savedElements()).toEqual([]);
    expect(await sceneElements(a)).toEqual([]);
    pageErrors = pageErrors.filter((e) => !e.includes("WebSocket") && !e.includes("ERR_INTERNET_DISCONNECTED"));
  });

  it("catches up on a change made elsewhere while the user was editing, and keeps syncing", async () => {
    const a = await openBoard();
    const b = await openBoard();
    await a.keyboard.press("t");
    await a.mouse.click(400, 300);
    await a.keyboard.type("hello");
    await a.keyboard.press("Escape");
    await eventually(
      () => sceneElements(b),
      (els) => expect(els.map((e) => e.text)).toEqual(["hello"]),
    );

    // A starts editing the text; meanwhile B recolours it.
    await a.keyboard.press("v");
    await a.mouse.dblclick(410, 310);
    // Let A's own edit-mode change sync first, so B's change really arrives mid-edit.
    await new Promise((r) => setTimeout(r, 500));
    await b.evaluate(() => {
      const api = (window as any).napkinApi;
      const els = api
        .getSceneElementsIncludingDeleted()
        .map((e: any) =>
          e.type === "text" ? { ...e, strokeColor: "#e03131", version: e.version + 1, versionNonce: 12345 } : e,
        );
      api.updateScene({ elements: els, captureUpdate: "IMMEDIATELY" });
    });
    await eventually(savedElements, (els) => expect(els[0]).toMatchObject({ strokeColor: "#e03131" }));

    // When A stops editing (without typing) it picks up B's colour.
    await a.keyboard.press("Escape");
    const textColor = (page: Page) =>
      page.evaluate(
        () => (window as any).napkinApi.getSceneElements().find((e: any) => e.type === "text")?.strokeColor,
      );
    await eventually(
      () => textColor(a),
      (color) => expect(color).toBe("#e03131"),
    );

    // A's later edits to that element still reach the daemon and B.
    await a.mouse.click(1000, 100);
    await a.mouse.move(410, 310);
    await a.mouse.down();
    await a.mouse.move(210, 310, { steps: 8 });
    await a.mouse.up();
    const textX = (page: Page) =>
      page.evaluate(() =>
        Math.round((window as any).napkinApi.getSceneElements().find((e: any) => e.type === "text").x),
      );
    const movedTo = await textX(a);
    await eventually(
      () => textX(b),
      (x) => expect(x).toBe(movedTo),
    );
    await eventually(savedElements, (els) => expect(els[0]).toMatchObject({ strokeColor: "#e03131", x: movedTo }));
  });

  it("removes everywhere what Excalidraw drops without deleting (cancelled line, empty text)", async () => {
    const a = await openBoard();
    // An empty text box, abandoned. (Done before B opens: a window re-measures text
    // the first time its font loads, which can race a delete; see the Lesson in the graph.)
    await a.keyboard.press("t");
    await a.mouse.click(600, 500);
    await new Promise((r) => setTimeout(r, 300));
    await a.keyboard.press("Escape");
    const b = await openBoard();
    // A line with a single point, then Escape: Excalidraw drops it from the scene.
    await a.keyboard.press("l");
    await a.mouse.click(300, 300);
    for (let i = 1; i <= 10; i++) {
      await a.mouse.move(300 + i * 14, 300 + i * 14);
      await new Promise((r) => setTimeout(r, 30));
    }
    await a.keyboard.press("Escape");

    await new Promise((r) => setTimeout(r, 500));
    await eventually(savedElements, (els) => expect(els).toEqual([]));
    await eventually(
      () => sceneElements(b),
      (els) => expect(els).toEqual([]),
    );
    await a.reload();
    await waitForSynced(a);
    expect(await sceneElements(a)).toEqual([]);
  });

  it("records pen pressure and switches on pen mode for tablet input", async () => {
    const page = await openBoard();
    await page.keyboard.press("p"); // freedraw
    // Trusted pen input through the DevTools protocol, as a Wacom tablet produces it in Chrome.
    const cdp = await page.context().newCDPSession(page);
    const pen = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number, force: number) =>
      cdp.send("Input.dispatchMouseEvent", {
        type,
        x,
        y,
        force,
        pointerType: "pen",
        button: "left",
        buttons: type === "mouseReleased" ? 0 : 1,
        clickCount: type === "mouseMoved" ? 0 : 1,
      });
    await pen("mousePressed", 400, 300, 0.2);
    for (let i = 1; i <= 20; i++) await pen("mouseMoved", 400 + i * 10, 300 + Math.sin(i / 3) * 40, 0.2 + i * 0.035);
    await pen("mouseReleased", 600, 300, 0);

    // Strokes are sent while being drawn; wait for the finished one.
    await eventually(savedElements, (els) => {
      expect(els.map((e) => e.type)).toEqual(["freedraw"]);
      const pressures = els[0]!.pressures!;
      expect(Math.max(...pressures) - Math.min(...pressures)).toBeGreaterThan(0.3);
    });
    expect((await savedElements())[0]!.simulatePressure).toBe(false);

    const penMode = await page.evaluate(() =>
      (
        window as unknown as { napkinApi: { getAppState(): { penMode: boolean; penDetected: boolean } } }
      ).napkinApi.getAppState(),
    );
    expect(penMode).toMatchObject({ penMode: true, penDetected: true });
  });
});
