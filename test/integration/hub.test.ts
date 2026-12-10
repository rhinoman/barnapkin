// Hub request routing, driven through real WebSocket clients.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startDaemon, type Daemon } from "../../src/server/http.js";
import { NoBrowserError, RequestCancelledError, RpcTimeoutError } from "../../src/server/hub.js";
import { PROTOCOL_VERSION, type Presence, type ServerMessage } from "../../src/shared/protocol.js";

let dir: string;
let daemon: Daemon;
const sockets: WebSocket[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "napkin-hub-"));
  daemon = await startDaemon({
    napkinDir: join(dir, ".napkin"),
    webRoot: null,
    port: 0,
    boardOptions: { saveDebounceMs: 10, saveMaxWaitMs: 50 },
  });
});

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  await daemon.close();
  await rm(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The error a promise rejects with, caught at once so the test can await it later. */
const rejectionOf = (p: Promise<unknown>): Promise<Error> =>
  p.then(
    () => {
      throw new Error("expected the promise to reject");
    },
    (err: unknown) => err as Error,
  );
async function waitFor(fn: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

async function windowOn(board: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`);
  sockets.push(ws);
  const rpcIds: string[] = [];
  let welcomed: () => void;
  const welcome = new Promise<void>((r) => (welcomed = r));
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString()) as ServerMessage;
    if (msg.type === "welcome") welcomed();
    if (msg.type === "rpc") rpcIds.push(msg.rpcId);
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, board, clientId: crypto.randomUUID() }));
  await welcome;
  const w = {
    ws,
    rpcIds,
    async presence(p: Partial<Presence> = {}) {
      const full = {
        focused: true,
        visible: true,
        selectedIds: [],
        viewport: { x: 0, y: 0, width: 1, height: 1 },
        ...p,
      };
      ws.send(JSON.stringify({ type: "presence", ...full }));
      await waitFor(() => daemon.hub.viewers(board) > 0 && JSON.stringify(daemon.hub.presence(board)) !== undefined);
      await sleep(10); // let the message be processed and timestamps differ
    },
    answer: (rpcId: string, result: unknown) =>
      ws.send(JSON.stringify({ type: "rpc_result", rpcId, ok: true, result })),
    ready: () => waitFor(() => rpcIds.length > 0),
  };
  return w;
}

const params = { maxSize: 100, labels: false };
const fast = { timeoutMs: 1000, waitForBrowserMs: 100 };

describe("hub request routing", () => {
  it("rejects waiting and in-flight requests when the daemon shuts down", async () => {
    const w = await windowOn("busy");
    const inFlight = daemon.hub.request("busy", "snapshot", params, { timeoutMs: 60_000 });
    const waiting = daemon.hub.request("empty", "snapshot", params, { waitForBrowserMs: 60_000 });
    await w.ready();
    const started = Date.now();
    daemon.hub.closeAll();
    await expect(inFlight).rejects.toThrow(/closed/);
    await expect(waiting).rejects.toThrow(/shutting down/);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("is answered by the most recently focused visible window", async () => {
    const w1 = await windowOn("main");
    const w2 = await windowOn("main");
    await w1.presence();
    await w2.presence();
    const p = daemon.hub.request("main", "snapshot", params, fast);
    await w2.ready();
    expect(w1.rpcIds).toHaveLength(0);
    w2.answer(w2.rpcIds[0]!, "from-w2");
    await expect(p).resolves.toBe("from-w2");

    await w1.presence(); // w1 focused again, later
    const p2 = daemon.hub.request("main", "snapshot", params, fast);
    await w1.ready();
    expect(w2.rpcIds).toHaveLength(1);
    w1.answer(w1.rpcIds[0]!, "from-w1");
    await expect(p2).resolves.toBe("from-w1");
  });

  it("prefers a visible window over a hidden but focused one", async () => {
    const hidden = await windowOn("main");
    const shown = await windowOn("main");
    await shown.presence({ focused: false, visible: true });
    await hidden.presence({ focused: true, visible: false });
    const p = daemon.hub.request("main", "snapshot", params, fast);
    await shown.ready();
    expect(hidden.rpcIds).toHaveLength(0);
    shown.answer(shown.rpcIds[0]!, 1);
    await expect(p).resolves.toBe(1);
  });

  it("hands the request to a window that joins while it is waiting", async () => {
    const p = daemon.hub.request("late", "snapshot", params, { timeoutMs: 1000, waitForBrowserMs: 2000 });
    await sleep(50);
    const w = await windowOn("late");
    await w.ready();
    w.answer(w.rpcIds[0]!, "joined");
    await expect(p).resolves.toBe("joined");
  });

  it("rejects with NoBrowserError when nobody opens the board in time", async () => {
    const other = await windowOn("elsewhere");
    await other.presence();
    await expect(daemon.hub.request("main", "snapshot", params, { waitForBrowserMs: 50 })).rejects.toBeInstanceOf(
      NoBrowserError,
    );
    expect(other.rpcIds).toHaveLength(0);
  });

  it("stops waiting for a window when the request is cancelled, and never sends it", async () => {
    const abort = new AbortController();
    const p = daemon.hub.request("main", "snapshot", params, { waitForBrowserMs: 5000, signal: abort.signal });
    const settled = rejectionOf(p);
    await sleep(20);
    abort.abort();
    expect(await settled).toBeInstanceOf(RequestCancelledError);
    const w = await windowOn("main");
    await sleep(20);
    expect(w.rpcIds).toHaveLength(0);
    // An already-cancelled request is refused without waiting.
    await expect(daemon.hub.request("main", "snapshot", params, { signal: abort.signal })).rejects.toBeInstanceOf(
      RequestCancelledError,
    );
  });

  it("rejects when the window closes mid-request", async () => {
    const w = await windowOn("main");
    const p = daemon.hub.request("main", "snapshot", params, fast);
    const settled = rejectionOf(p);
    await w.ready();
    w.ws.close();
    expect((await settled).message).toMatch(/closed/);
  });

  it("keeps a request waiting on one window when another window closes", async () => {
    const a = await windowOn("main");
    await a.presence();
    const b = await windowOn("main");
    const p = daemon.hub.request("main", "snapshot", params, fast);
    await waitFor(() => a.rpcIds.length + b.rpcIds.length > 0);
    const [asked, other] = a.rpcIds.length > 0 ? [a, b] : [b, a];
    other.ws.close();
    await sleep(20);
    asked.answer(asked.rpcIds[0]!, "done");
    expect(await p).toBe("done");
  });

  it("rejects when the window does not answer in time", async () => {
    const w = await windowOn("main");
    const p = daemon.hub.request("main", "snapshot", params, { timeoutMs: 50, waitForBrowserMs: 50 });
    const settled = rejectionOf(p);
    await w.ready();
    expect(await settled).toBeInstanceOf(RpcTimeoutError);
    // A late answer is ignored without harm.
    w.answer(w.rpcIds[0]!, "late");
    await sleep(20);
  });

  it("ignores an rpc_result from a window other than the one asked", async () => {
    const asked = await windowOn("main");
    const other = await windowOn("main");
    await other.presence({ focused: false });
    await asked.presence();
    let settled = false;
    const p = daemon.hub.request("main", "snapshot", params, fast).finally(() => (settled = true));
    await asked.ready();
    other.answer(asked.rpcIds[0]!, "forged");
    await sleep(100);
    expect(settled).toBe(false);
    asked.answer(asked.rpcIds[0]!, "genuine");
    await expect(p).resolves.toBe("genuine");
  });
});
