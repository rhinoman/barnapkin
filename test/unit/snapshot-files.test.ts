import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KEEP_SNAPSHOT_FILES, saveSnapshot } from "../../src/server/mcp/tools.js";

let dir: string;
const png = Buffer.from("png").toString("base64");

beforeEach(async () => {
  dir = join(await mkdtemp(join(tmpdir(), "napkin-snapshots-")), "snapshots");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-10T05:39:01.881Z"));
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(join(dir, ".."), { recursive: true, force: true });
});

describe("saveSnapshot", () => {
  it("names files by board and UTC time, numbering snapshots taken in the same millisecond", async () => {
    const first = await saveSnapshot(dir, "main", png);
    const second = await saveSnapshot(dir, "main", png);
    const third = await saveSnapshot(dir, "main", png);
    expect([first, second, third].map((f) => basename(f))).toEqual([
      "main-20261210-053901-881.png",
      "main-20261210-053901-881-2.png",
      "main-20261210-053901-881-3.png",
    ]);
    expect(await readFile(first, "utf8")).toBe("png");
  });

  it("keeps the newest files by time, whatever the board name", async () => {
    // Older snapshots of a board whose name sorts after "main".
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < KEEP_SNAPSHOT_FILES; i++) {
      await writeFile(join(dir, `zeta-20200101-0000${String(i).padStart(2, "0")}-000.png`), "old");
    }
    const newest = basename(await saveSnapshot(dir, "main", png));
    const files = (await readdir(dir)).filter((f) => f.endsWith(".png"));
    expect(files).toHaveLength(KEEP_SNAPSHOT_FILES);
    expect(files).toContain(newest);
    expect(files).not.toContain("zeta-20200101-000000-000.png");
  });

  it("still returns the saved file when an old one can't be removed", async () => {
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < KEEP_SNAPSHOT_FILES; i++) {
      await writeFile(join(dir, `a-20200101-0000${String(i).padStart(2, "0")}-000.png`), "old");
    }
    // The oldest "snapshot" is a non-empty folder, which rm refuses without recursive.
    await mkdir(join(dir, "a-20190101-000000-000.png", "inner"), { recursive: true });
    const saved = await saveSnapshot(dir, "main", png);
    expect(await readFile(saved, "utf8")).toBe("png");
  });

  it("writes a .gitignore once and leaves an existing one alone", async () => {
    await saveSnapshot(dir, "main", png);
    expect(await readFile(join(dir, ".gitignore"), "utf8")).toBe("*\n");
    await writeFile(join(dir, ".gitignore"), "*\n# mine\n");
    await saveSnapshot(dir, "main", png);
    expect(await readFile(join(dir, ".gitignore"), "utf8")).toBe("*\n# mine\n");
  });
});
