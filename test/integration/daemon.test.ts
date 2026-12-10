// Drives a real daemon over HTTP and WebSocket, the way browsers do.
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startDaemon, type Daemon } from "../../src/server/http.js";
import { PROTOCOL_VERSION, type BoardElement, type ServerMessage } from "../../src/shared/protocol.js";

let dir: string;
let daemon: Daemon;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "napkin-daemon-"));
  const webRoot = join(dir, "web");
  await mkdir(webRoot);
  await writeFile(join(webRoot, "index.html"), "<!doctype html><title>board</title>");
  daemon = await startDaemon({
    napkinDir: join(dir, ".napkin"),
    webRoot,
    port: 0,
    boardOptions: { saveDebounceMs: 10, saveMaxWaitMs: 50 },
  });
});

afterEach(async () => {
  await daemon.close();
  await rm(dir, { recursive: true, force: true });
});

function rect(id: string, version: number): BoardElement {
  return {
    id,
    type: "rectangle",
    version,
    versionNonce: 1,
    isDeleted: false,
    index: `a${id}`,
  } as unknown as BoardElement;
}

/** A WebSocket client that queues incoming messages so tests can await them in order. */
async function connect(headers: Record<string, string> = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`, { headers });
  const inbox: ServerMessage[] = [];
  const waiters: ((m: ServerMessage) => void)[] = [];
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString()) as ServerMessage;
    const waiter = waiters.shift();
    if (waiter) waiter(msg);
    else inbox.push(msg);
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return {
    ws,
    send: (msg: unknown) => ws.send(JSON.stringify(msg)),
    next: (): Promise<ServerMessage> =>
      inbox.length > 0 ? Promise.resolve(inbox.shift()!) : new Promise((resolve) => waiters.push(resolve)),
    hello: (board = "main") =>
      ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, board, clientId: crypto.randomUUID() })),
  };
}

describe("daemon", () => {
  it("serves the web board with an SPA fallback", async () => {
    const res = await fetch(`${daemon.url}/?board=main`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<title>board</title>");
  });

  it("rejects requests whose Host is not loopback (DNS rebinding)", async () => {
    const http = await import("node:http");
    const status = await new Promise<number>((resolve) => {
      http.get({ host: "127.0.0.1", port: daemon.port, path: "/", headers: { host: "evil.example" } }, (res) =>
        resolve(res.statusCode ?? 0),
      );
    });
    expect(status).toBe(403);
  });

  it("refuses WebSocket upgrades from foreign origins", async () => {
    await expect(connect({ origin: "https://evil.example" })).rejects.toThrow(/403/);
  });

  it("welcomes a browser with the board, then saves the elements it sends", async () => {
    const a = await connect();
    a.hello();
    const welcome = await a.next();
    expect(welcome).toMatchObject({ type: "welcome", board: "main", elements: [] });

    a.send({ type: "elements", elements: [rect("1", 1)] });
    await waitFor(async () => {
      const saved = JSON.parse(await readFile(join(dir, ".napkin", "main.excalidraw"), "utf8"));
      expect(saved.elements.map((e: BoardElement) => e.id)).toEqual(["1"]);
    });
  });

  it("relays accepted changes to other browsers on the same board only", async () => {
    const a = await connect();
    const b = await connect();
    const other = await connect();
    a.hello();
    b.hello();
    other.hello("other");
    await a.next();
    await b.next();
    await other.next();

    a.send({ type: "elements", elements: [rect("1", 1)] });
    expect(await b.next()).toMatchObject({ type: "elements", elements: [{ id: "1", version: 1 }] });

    // The next real change is relayed.
    b.send({ type: "elements", elements: [rect("1", 2)] });
    expect(await a.next()).toMatchObject({ type: "elements", elements: [{ id: "1", version: 2 }] });

    // A stale copy is not relayed; its sender gets the winning copy back.
    a.send({ type: "elements", elements: [rect("1", 1)] });
    expect(await a.next()).toMatchObject({ type: "elements", elements: [{ id: "1", version: 2 }] });

    // Deleting leaves a tombstone, which newcomers receive so they cannot resurrect it.
    b.send({ type: "elements", elements: [{ ...rect("1", 3), isDeleted: true }] });
    expect(await a.next()).toMatchObject({ type: "elements", elements: [{ id: "1", isDeleted: true }] });
    const c = await connect();
    c.hello();
    expect(await c.next()).toMatchObject({ type: "welcome", elements: [{ id: "1", version: 3, isDeleted: true }] });

    other.send({ type: "elements", elements: [rect("9", 1)] });
    await expect(Promise.race([a.next(), delay(100).then(() => "nothing")])).resolves.toBe("nothing");
  });

  it("reports malformed messages and elements sent before hello", async () => {
    const a = await connect();
    a.ws.send("not json");
    expect(await a.next()).toMatchObject({ type: "error", message: "Malformed message" });
    a.send({ type: "elements", elements: [rect("1", 1)] });
    expect(await a.next()).toMatchObject({ type: "error", message: "Send hello before elements" });
    a.send({ type: "hello", protocol: PROTOCOL_VERSION, board: "../etc", clientId: "x" });
    expect(await a.next()).toMatchObject({ type: "error", message: "Malformed message" });
  });

  it("closes a browser speaking another protocol version", async () => {
    const a = await connect();
    const closed = new Promise<number>((resolve) => a.ws.once("close", (code) => resolve(code)));
    a.send({ type: "hello", protocol: PROTOCOL_VERSION + 1, board: "main", clientId: "x" });
    expect(await a.next()).toMatchObject({ type: "error" });
    expect(await closed).toBe(1002);
  });

  it("says the board isn't built when there is no web build (development)", async () => {
    const dev = await startDaemon({ napkinDir: join(dir, "dev", ".napkin"), webRoot: null, port: 0 });
    try {
      const res = await fetch(`${dev.url}/?board=main`);
      expect(res.status).toBe(503);
      expect(await res.text()).toMatch(/not built/);
    } finally {
      await dev.close();
    }
  });

  it("answers 404 for a missing asset", async () => {
    const res = await fetch(`${daemon.url}/assets/missing.js`);
    expect(res.status).toBe(404);
  });

  it("closes a browser that sends binary messages", async () => {
    const a = await connect();
    const closed = new Promise<number>((resolve) => a.ws.once("close", (code) => resolve(code)));
    a.ws.send(Buffer.from([1, 2, 3]), { binary: true });
    expect(await closed).toBe(1003);
  });

  it("refuses a second hello on the same connection", async () => {
    const a = await connect();
    a.hello("main");
    expect(await a.next()).toMatchObject({ type: "welcome" });
    a.hello("other");
    expect(await a.next()).toMatchObject({ type: "error", message: "Already joined a board" });
  });

  it("tells a browser when its board's file can't be read, and closes it", async () => {
    await mkdir(join(dir, ".napkin"), { recursive: true });
    await writeFile(join(dir, ".napkin", "broken.excalidraw"), "{ not json");
    const a = await connect();
    const closed = new Promise<number>((resolve) => a.ws.once("close", (code) => resolve(code)));
    a.hello("broken");
    const msg = await a.next();
    expect(msg).toMatchObject({ type: "error" });
    expect((msg as { message: string }).message).toMatch(/broken\.excalidraw/);
    expect(await closed).toBe(1011);
  });

  it("flushes pending saves when it closes", async () => {
    const board = await daemon.store.open("main");
    board.apply([rect("1", 1)]);
    await daemon.close();
    const saved = JSON.parse(await readFile(join(dir, ".napkin", "main.excalidraw"), "utf8"));
    expect(saved.elements).toHaveLength(1);
    // afterEach closes again; make that harmless.
    daemon = { ...daemon, close: async () => {} };
  });
});

function delay(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(check: () => Promise<void>, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  for (;;) {
    try {
      return await check();
    } catch (err) {
      if (Date.now() - start > timeoutMs) throw err;
      await delay(20);
    }
  }
}
