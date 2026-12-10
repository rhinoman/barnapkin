// Board Store: the server-side source of truth for each board's elements,
// persisted as standard .excalidraw files under <project>/.napkin/.
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { compareByIndex, incomingWins } from "../shared/merge.js";
import { isValidBoardName, type BoardElement, type PersistedAppState } from "../shared/protocol.js";

const FILE_EXT = ".excalidraw";
/**
 * Deleted elements kept (in memory and in the file) so a window that missed a
 * delete cannot bring the element back. Capped to the most recent deletions.
 */
const MAX_TOMBSTONES = 1000;
/** Delay before retrying a failed save. */
const SAVE_RETRY_MS = 2000;

export interface BoardOptions {
  /** Quiet period before a change is written to disk. */
  saveDebounceMs: number;
  /** Upper bound on how long a continuously changing board goes unsaved. */
  saveMaxWaitMs: number;
  onSaveError: (board: string, err: unknown) => void;
}

const DEFAULT_OPTIONS: BoardOptions = {
  saveDebounceMs: 300,
  saveMaxWaitMs: 2000,
  onSaveError: (board, err) => console.error(`napkin: failed to save board "${board}":`, err),
};

/**
 * The on-disk .excalidraw document (the subset BarNapkin reads and writes).
 * `elements` stays standard Excalidraw; BarNapkin's own data lives under
 * `barnapkin`, which Excalidraw ignores.
 */
interface ExcalidrawFile {
  type: "excalidraw";
  version: number;
  source?: string;
  elements: BoardElement[];
  appState?: PersistedAppState;
  files?: Record<string, unknown>;
  barnapkin?: { tombstones?: BoardElement[] };
}

export interface ApplyResult {
  /** Elements that were newer than the board's copy and replaced it. */
  accepted: BoardElement[];
  /** For incoming elements that lost the merge, the board's winning copy. */
  rejected: BoardElement[];
}

export class Board {
  /** Insertion-ordered, so elements without a fractional index keep file order. */
  private readonly elements = new Map<string, BoardElement>();
  private appState: PersistedAppState;
  private readonly files: Record<string, unknown>;
  private dirty = false;
  private saveTimer: NodeJS.Timeout | undefined;
  private dirtySince: number | undefined;
  private saving: Promise<void> = Promise.resolve();

  constructor(
    readonly name: string,
    readonly file: string,
    initial: ExcalidrawFile,
    private readonly options: BoardOptions,
  ) {
    for (const element of initial.elements) this.elements.set(element.id, element);
    for (const tombstone of initial.barnapkin?.tombstones ?? []) {
      if (tombstone.isDeleted && incomingWins(tombstone, this.elements.get(tombstone.id))) {
        this.elements.set(tombstone.id, tombstone);
      }
    }
    this.appState = {
      viewBackgroundColor: initial.appState?.viewBackgroundColor,
      gridSize: initial.appState?.gridSize,
    };
    this.files = initial.files ?? {};
  }

  get persistedAppState(): PersistedAppState {
    return this.appState;
  }

  /** Live (non-deleted) elements in z-order. */
  liveElements(): BoardElement[] {
    return this.sorted((e) => !e.isDeleted);
  }

  /** All elements including deletion tombstones, in z-order. */
  allElements(): BoardElement[] {
    return this.sorted(() => true);
  }

  /** Merge incoming elements by version (Excalidraw's rule). */
  apply(incoming: readonly BoardElement[]): ApplyResult {
    const accepted: BoardElement[] = [];
    const rejected: BoardElement[] = [];
    for (const element of incoming) {
      const current = this.elements.get(element.id);
      if (incomingWins(element, current)) {
        this.elements.set(element.id, element);
        accepted.push(element);
      } else if (current && !sameVersion(current, element)) {
        rejected.push(current);
      }
    }
    if (accepted.length > 0) {
      this.dirty = true;
      this.scheduleSave(this.options.saveDebounceMs);
    }
    return { accepted, rejected };
  }

  /**
   * Write any pending change now and wait for it. Rejects if the board could
   * not be saved, so shutdown can report it instead of claiming success.
   */
  async flush(): Promise<void> {
    if (this.dirty) this.save();
    await this.saving;
    if (this.dirty) throw new Error(`Board "${this.name}" could not be saved to ${this.file}.`);
  }

  /** Forget all but the newest tombstones; returns the ones kept. */
  private pruneTombstones(): BoardElement[] {
    const tombstones = this.sorted((e) => e.isDeleted).sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
    for (const old of tombstones.slice(MAX_TOMBSTONES)) this.elements.delete(old.id);
    return tombstones.slice(0, MAX_TOMBSTONES);
  }

  private sorted(keep: (e: BoardElement) => boolean): BoardElement[] {
    const out: BoardElement[] = [];
    for (const element of this.elements.values()) if (keep(element)) out.push(element);
    return out.sort(compareByIndex); // stable: ties keep insertion (file) order
  }

  private scheduleSave(delayMs: number): void {
    const now = Date.now();
    this.dirtySince ??= now;
    clearTimeout(this.saveTimer);
    const untilMaxWait = this.dirtySince + this.options.saveMaxWaitMs - now;
    const wait = Math.max(0, Math.min(delayMs, untilMaxWait));
    this.saveTimer = setTimeout(() => this.save(), wait);
  }

  private save(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    this.dirtySince = undefined;
    this.dirty = false;
    const tombstones = this.pruneTombstones();
    const document: ExcalidrawFile = {
      type: "excalidraw",
      version: 2,
      source: "barnapkin",
      elements: this.liveElements(),
      appState: this.appState,
      files: this.files,
      barnapkin: { tombstones },
    };
    const json = JSON.stringify(document, null, 2) + "\n";
    // Writes are chained so they land on disk in order.
    this.saving = this.saving
      .then(() => writeFileAtomic(this.file, json))
      .catch((err: unknown) => {
        this.options.onSaveError(this.name, err);
        // Keep the changes pending and try again; flush() reports if it still fails.
        this.dirty = true;
        this.scheduleSave(SAVE_RETRY_MS);
      });
  }
}

function sameVersion(a: BoardElement, b: BoardElement): boolean {
  return a.version === b.version && a.versionNonce === b.versionNonce;
}

export class BoardStore {
  private readonly boards = new Map<string, Promise<Board>>();
  private readonly options: BoardOptions;

  constructor(
    /** The .napkin directory that holds the board files. */
    readonly dir: string,
    options: Partial<BoardOptions> = {},
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  fileFor(name: string): string {
    return join(this.dir, name + FILE_EXT);
  }

  /** Load a board from disk (or create it empty) the first time it is asked for. */
  open(name: string): Promise<Board> {
    if (!isValidBoardName(name)) {
      return Promise.reject(new Error(`Invalid board name "${name}": use a-z, 0-9, "_" or "-".`));
    }
    let board = this.boards.get(name);
    if (!board) {
      const file = this.fileFor(name);
      board = readBoardFile(file).then((data) => new Board(name, file, data, this.options));
      // A failed load is not cached, so fixing the file and retrying works.
      board.catch(() => this.boards.delete(name));
      this.boards.set(name, board);
    }
    return board;
  }

  /** Board names on disk plus any opened but not yet saved, sorted. */
  async list(): Promise<string[]> {
    const names = new Set(this.boards.keys());
    try {
      for (const entry of await readdir(this.dir)) {
        if (!entry.endsWith(FILE_EXT)) continue;
        const name = entry.slice(0, -FILE_EXT.length);
        if (isValidBoardName(name)) names.add(name);
      }
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
    return [...names].sort();
  }

  /** Save every board; rejects if any of them could not be saved. */
  async flushAll(): Promise<void> {
    const boards = await Promise.allSettled(this.boards.values());
    const results = await Promise.allSettled(
      boards.map((b) => (b.status === "fulfilled" ? b.value.flush() : undefined)),
    );
    const failures = results.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason);
    if (failures.length > 0) throw new AggregateError(failures, failures.map((f) => (f as Error).message).join(" "));
  }
}

async function readBoardFile(file: string): Promise<ExcalidrawFile> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (isNotFound(err)) return { type: "excalidraw", version: 2, elements: [] };
    throw err;
  }
  // Refuse to open (and later overwrite) a file we cannot understand.
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  if (!isExcalidrawFile(data)) throw new Error(`${file} is not an Excalidraw document.`);
  const tombstones = data.barnapkin?.tombstones;
  return {
    ...data,
    elements: data.elements.filter(isElementLike).map(withMergeFields),
    barnapkin: { tombstones: Array.isArray(tombstones) ? tombstones.filter(isElementLike).map(withMergeFields) : [] },
  };
}

function isExcalidrawFile(data: unknown): data is ExcalidrawFile {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { type?: unknown }).type === "excalidraw" &&
    Array.isArray((data as { elements?: unknown }).elements)
  );
}

function isElementLike(value: unknown): value is BoardElement {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

/** Hand-written or older files may omit merge fields; give them neutral defaults. */
function withMergeFields(element: BoardElement): BoardElement {
  const e = element as Partial<BoardElement> & BoardElement;
  if (typeof e.version === "number" && typeof e.versionNonce === "number" && typeof e.isDeleted === "boolean") {
    return element;
  }
  return {
    ...element,
    version: typeof e.version === "number" ? e.version : 1,
    versionNonce: typeof e.versionNonce === "number" ? e.versionNonce : 0,
    isDeleted: typeof e.isDeleted === "boolean" ? e.isDeleted : false,
  };
}

async function writeFileAtomic(file: string, contents: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, contents, "utf8");
  await rename(tmp, file);
}

function isNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOENT";
}
