import { chmod, mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BoardStore } from "../../src/server/boards.js";
import type { BoardElement } from "../../src/shared/protocol.js";

/** A minimal element; the store treats everything but the merge fields as opaque. */
function rect(id: string, version: number, extra: Record<string, unknown> = {}): BoardElement {
  return {
    id,
    type: "rectangle",
    version,
    versionNonce: version * 10,
    isDeleted: false,
    index: `a${id}`,
    ...extra,
  } as unknown as BoardElement;
}

let dir: string;
let napkinDir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "napkin-boards-"));
  napkinDir = join(dir, ".napkin");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const fastStore = () => new BoardStore(napkinDir, { saveDebounceMs: 10, saveMaxWaitMs: 50 });

async function readSaved(name = "main") {
  return JSON.parse(await readFile(join(napkinDir, `${name}.excalidraw`), "utf8"));
}

describe("BoardStore", () => {
  it("creates an empty board when no file exists, without writing until a change", async () => {
    const store = fastStore();
    const board = await store.open("main");
    expect(board.liveElements()).toEqual([]);
    await store.flushAll();
    await expect(readdir(napkinDir)).rejects.toThrow(/ENOENT/);
  });

  it("saves accepted changes as a standard .excalidraw file", async () => {
    const store = fastStore();
    const board = await store.open("main");
    board.apply([rect("1", 1), rect("2", 1)]);
    await store.flushAll();
    const saved = await readSaved();
    expect(saved).toMatchObject({ type: "excalidraw", version: 2, source: "barnapkin" });
    expect(saved.elements.map((e: BoardElement) => e.id)).toEqual(["1", "2"]);
    expect(saved.files).toEqual({});
  });

  it("merges by version, returning accepted elements and the winner for each loser", async () => {
    const board = await fastStore().open("main");
    expect(board.apply([rect("1", 2)])).toEqual({ accepted: [expect.objectContaining({ version: 2 })], rejected: [] });
    // Stale: the sender gets the board's winning copy back.
    expect(board.apply([rect("1", 1)])).toEqual({ accepted: [], rejected: [expect.objectContaining({ version: 2 })] });
    // Identical: nothing to report.
    expect(board.apply([rect("1", 2)])).toEqual({ accepted: [], rejected: [] });
    expect(board.apply([rect("1", 3, { width: 99 })]).accepted).toHaveLength(1);
    expect(board.liveElements()[0]).toMatchObject({ version: 3, width: 99 });
  });

  it("keeps deletions as tombstones: out of `elements`, but saved under `barnapkin`", async () => {
    const store = fastStore();
    const board = await store.open("main");
    board.apply([rect("1", 1), rect("2", 1)]);
    board.apply([rect("1", 2, { isDeleted: true })]);
    expect(board.liveElements().map((e) => e.id)).toEqual(["2"]);
    expect(board.allElements().map((e) => e.id)).toEqual(["1", "2"]);
    await store.flushAll();
    const saved = await readSaved();
    expect(saved.elements.map((e: BoardElement) => e.id)).toEqual(["2"]);
    expect(saved.barnapkin.tombstones).toEqual([expect.objectContaining({ id: "1", version: 2, isDeleted: true })]);
  });

  it("round-trips through a fresh store (daemon restart), tombstones included", async () => {
    const first = fastStore();
    (await first.open("main")).apply([rect("1", 5, { width: 42 }), rect("2", 3, { isDeleted: true })]);
    await first.flushAll();

    const board = await fastStore().open("main");
    expect(board.liveElements()).toEqual([expect.objectContaining({ id: "1", version: 5, width: 42 })]);
    // A window that missed the delete cannot bring element 2 back with an older copy.
    expect(board.apply([rect("2", 2)])).toEqual({
      accepted: [],
      rejected: [expect.objectContaining({ isDeleted: true })],
    });
  });

  it("keeps only the newest 1000 tombstones, in memory as well as on disk", async () => {
    const store = fastStore();
    const board = await store.open("main");
    const deleted = Array.from({ length: 1005 }, (_, i) => rect(`d${i}`, 2, { isDeleted: true, updated: i }));
    board.apply([rect("live", 1), ...deleted]);
    await store.flushAll();
    const tombstones = board.allElements().filter((e) => e.isDeleted);
    expect(tombstones).toHaveLength(1000);
    expect(tombstones.some((e) => e.id === "d0")).toBe(false); // oldest pruned
    expect((await readSaved()).barnapkin.tombstones).toHaveLength(1000);
    expect(board.liveElements().map((e) => e.id)).toEqual(["live"]);
  });

  it("keeps file order for elements without a fractional index", async () => {
    await mkdir(napkinDir, { recursive: true });
    const elements = ["z", "a", "m"].map((id) => ({
      id,
      type: "rectangle",
      version: 1,
      versionNonce: 1,
      isDeleted: false,
    }));
    await writeFile(join(napkinDir, "old.excalidraw"), JSON.stringify({ type: "excalidraw", version: 2, elements }));
    const board = await fastStore().open("old");
    expect(board.liveElements().map((e) => e.id)).toEqual(["z", "a", "m"]);
  });

  it("retries a failed save, and flush reports a save that keeps failing", async () => {
    const errors: unknown[] = [];
    const store = new BoardStore(napkinDir, {
      saveDebounceMs: 10,
      saveMaxWaitMs: 50,
      onSaveError: (_, e) => errors.push(e),
    });
    const board = await store.open("main");
    board.apply([rect("1", 1)]);
    await store.flushAll();
    await chmod(napkinDir, 0o500); // read-only: the next write fails
    try {
      board.apply([rect("1", 2)]);
      await expect(store.flushAll()).rejects.toThrow(/could not be saved/);
      expect(errors.length).toBeGreaterThan(0);
    } finally {
      await chmod(napkinDir, 0o700);
    }
    // Once the directory is writable again, the pending change is saved.
    await store.flushAll();
    expect((await readSaved()).elements[0]).toMatchObject({ version: 2 });
  });

  it("loads files written by Excalidraw itself and keeps their appState and files", async () => {
    await mkdir(napkinDir, { recursive: true });
    await writeFile(
      join(napkinDir, "imported.excalidraw"),
      JSON.stringify({
        type: "excalidraw",
        version: 2,
        source: "https://excalidraw.com",
        // Hand-trimmed: no merge fields, or only some of them.
        elements: [
          { id: "x", type: "ellipse" },
          { id: "v", type: "rectangle", version: 5, index: "a1" },
        ],
        appState: { viewBackgroundColor: "#fffce8", gridSize: 20, zoom: { value: 2 } },
        files: { f1: { id: "f1" } },
      }),
    );
    const store = fastStore();
    const board = await store.open("imported");
    const byId = new Map(board.liveElements().map((e) => [e.id, e]));
    const [x, v] = [byId.get("x"), byId.get("v")];
    expect(x).toMatchObject({ id: "x", version: 1, versionNonce: 0, isDeleted: false });
    expect(v).toMatchObject({ id: "v", version: 5, versionNonce: 0, isDeleted: false });
    expect(board.persistedAppState).toEqual({ viewBackgroundColor: "#fffce8", gridSize: 20 });

    board.apply([rect("y", 1)]);
    await store.flushAll();
    const saved = await readSaved("imported");
    expect(saved.files).toEqual({ f1: { id: "f1" } });
    expect(saved.appState).toEqual({ viewBackgroundColor: "#fffce8", gridSize: 20 });
  });

  it("refuses to open a file it cannot understand, and does not overwrite it", async () => {
    await mkdir(napkinDir, { recursive: true });
    const file = join(napkinDir, "broken.excalidraw");
    await writeFile(file, "{ not json");
    const store = fastStore();
    await expect(store.open("broken")).rejects.toThrow(/not valid JSON/);
    await writeFile(file, JSON.stringify({ type: "something-else" }));
    await expect(store.open("broken")).rejects.toThrow(/not an Excalidraw document/);
    expect(await readFile(file, "utf8")).toBe(JSON.stringify({ type: "something-else" }));
  });

  it("reports a board file it can't read, and opens it once it can", async () => {
    // A folder where the file should be.
    await mkdir(join(napkinDir, "odd.excalidraw"), { recursive: true });
    const store = fastStore();
    await expect(store.open("odd")).rejects.toThrow(/EISDIR/);
    await rm(join(napkinDir, "odd.excalidraw"), { recursive: true });
    expect((await store.open("odd")).liveElements()).toEqual([]);
  });

  it("reports a .napkin that is not a folder instead of listing nothing", async () => {
    await writeFile(napkinDir, "not a folder");
    await expect(fastStore().list()).rejects.toThrow(/ENOTDIR/);
  });

  it("rejects board names that could escape .napkin/", async () => {
    const store = fastStore();
    for (const name of ["../x", "a/b", "UPPER", "", "x".repeat(65)]) {
      await expect(store.open(name)).rejects.toThrow(/Invalid board name/);
    }
  });

  it("lists boards on disk and boards opened in memory", async () => {
    const store = fastStore();
    (await store.open("saved")).apply([rect("1", 1)]);
    await store.flushAll();
    await writeFile(join(napkinDir, "notes.txt"), "ignored");
    await store.open("fresh");
    expect(await store.list()).toEqual(["fresh", "saved"]);
  });

  it("debounces writes but never waits longer than the max wait", async () => {
    const store = new BoardStore(napkinDir, { saveDebounceMs: 40, saveMaxWaitMs: 100 });
    const board = await store.open("main");
    const start = Date.now();
    // Keep changing faster than the debounce; the max wait must still force a save.
    let version = 1;
    while (Date.now() - start < 250) {
      board.apply([rect("1", version++)]);
      await new Promise((r) => setTimeout(r, 10));
      try {
        await readSaved();
        break;
      } catch {
        // not written yet
      }
    }
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(200);
    expect(elapsed).toBeGreaterThanOrEqual(90);
  });
});
