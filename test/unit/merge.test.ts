import { describe, expect, it } from "vitest";
import { compareByIndex, incomingWins } from "../../src/shared/merge.js";

const el = (version: number, versionNonce: number, index: string | null = null, id = "a") => ({
  id,
  version,
  versionNonce,
  index,
});

describe("incomingWins", () => {
  it("accepts an element the board does not have", () => {
    expect(incomingWins(el(1, 5), undefined)).toBe(true);
  });

  it("prefers the higher version", () => {
    expect(incomingWins(el(3, 9), el(2, 1))).toBe(true);
    expect(incomingWins(el(2, 1), el(3, 9))).toBe(false);
  });

  it("breaks version ties with the lower versionNonce, like Excalidraw", () => {
    expect(incomingWins(el(4, 10), el(4, 20))).toBe(true);
    expect(incomingWins(el(4, 20), el(4, 10))).toBe(false);
  });

  it("treats an identical element as no change", () => {
    expect(incomingWins(el(4, 10), el(4, 10))).toBe(false);
  });
});

describe("compareByIndex", () => {
  it("orders by fractional index as plain strings", () => {
    const sorted = [el(1, 1, "a2", "x"), el(1, 1, "Zz", "y"), el(1, 1, "a0", "z")].sort(compareByIndex);
    // "Zz" < "a0" < "a2" in code-unit order, which is what fractional indices rely on.
    expect(sorted.map((e) => e.index)).toEqual(["Zz", "a0", "a2"]);
  });

  it("puts elements without an index last, keeping their existing order (stable)", () => {
    const sorted = [el(1, 1, null, "b"), el(1, 1, "a0", "c"), el(1, 1, null, "a")].sort(compareByIndex);
    expect(sorted.map((e) => e.id)).toEqual(["c", "b", "a"]);
  });
});
