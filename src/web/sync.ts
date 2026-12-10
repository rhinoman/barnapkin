// Keeps one browser's Excalidraw scene in sync with the napkin daemon.
//
// The browser keeps a mirror of the daemon's copy of every element (including
// deletion tombstones). Syncing is a two-way diff between the local scene and
// that mirror, using the same merge rule as the daemon and Excalidraw:
//   - local copy wins  → send it to the daemon;
//   - mirror copy wins → apply it locally (Excalidraw keeps an element the
//     user is still editing, and the next diff tries again).
// The mirror is rebuilt from every welcome, so anything the daemon lost (a
// crash, a dropped message) is re-sent after reconnecting.
//
// Excalidraw sometimes drops elements from the scene outright instead of
// marking them deleted (a cancelled line, a click that drew nothing, opening a
// file). If this window had such an element and the daemon still holds it
// live, the diff sends a tombstone for it.
//
// The window also reports what it shows (presence: focus, selection, viewport)
// and answers the daemon's requests for work that needs Excalidraw (rpc).
import { CaptureUpdateAction, hashElementsVersion, reconcileElements, restoreElements } from "@excalidraw/excalidraw";
import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { RemoteExcalidrawElement } from "@excalidraw/excalidraw/data/reconcile";
import type { AppState, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { incomingWins } from "../shared/merge";
import {
  MAX_ELEMENTS_PER_MESSAGE,
  PROTOCOL_VERSION,
  type BoardElement,
  type ClientMessage,
  type Presence,
  type RpcMethod,
  type RpcMethods,
  type ServerMessage,
} from "../shared/protocol";

export type SyncStatus = "connecting" | "synced" | "offline" | "error";

/** How this window answers each daemon request. */
export type RpcHandlers = { [M in RpcMethod]: (params: RpcMethods[M]["params"]) => Promise<RpcMethods[M]["result"]> };

/** Local changes are batched to at most one diff per this many ms. */
const SYNC_INTERVAL_MS = 80;
const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 5000;
/** Keep each message well under the daemon's 32 MiB WebSocket payload limit. */
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
/** Close code the daemon uses when the browser speaks another protocol version. */
const PROTOCOL_MISMATCH_CLOSE = 1002;
/** Presence changes (scrolling, selecting) are reported at most this often. */
const PRESENCE_INTERVAL_MS = 250;

export class BoardSync {
  private ws: WebSocket | null = null;
  private stopped = false;
  private joined = false;
  private loadedOnce = false;
  private reconnectDelay = RECONNECT_MIN_MS;
  private reconnectTimer: number | undefined;
  private syncTimer: number | undefined;
  /**
   * The daemon's copy of each element, as far as this browser knows. Entries
   * are snapshots: Excalidraw mutates scene elements in place (bumping
   * `version` on the same object), so storing a reference would make the
   * mirror silently track the scene and hide every later change.
   */
  private readonly mirror = new Map<string, BoardElement>();
  /** Ids that have been in this window's scene (see "dropped outright" above). */
  private readonly seen = new Set<string>();
  /**
   * Elements whose daemon copy could not be applied yet, because Excalidraw
   * keeps an element the user is editing (text, resize, drawing). Once none of
   * them is being edited, the next onChange diffs again even if no version
   * changed, so the window catches up as soon as the edit ends.
   */
  private readonly deferred = new Set<string>();
  /** Set when the daemon reports an error, so the reconnect loop shows it. */
  private lastError: string | undefined;
  private lastSceneHash: number | undefined;
  /**
   * Server messages that arrived while Excalidraw was still initialising. Its
   * initializeScene replaces the whole scene once it finishes, so anything
   * applied before then would be lost; they are applied on the first onChange.
   */
  private readonly pending: ServerMessage[] = [];
  private readonly clientId = crypto.randomUUID();
  /** The presence last sent, as JSON, so unchanged presence is not re-sent. */
  private sentPresence: string | undefined;
  private presenceTimer: number | undefined;

  constructor(
    private readonly api: ExcalidrawImperativeAPI,
    private readonly board: string,
    private readonly onStatus: (status: SyncStatus, detail?: string) => void,
    private readonly handlers: RpcHandlers,
  ) {}

  start(): void {
    // Don't lose the last batch when the tab is closed or reloaded.
    window.addEventListener("pagehide", this.syncNow);
    window.addEventListener("focus", this.schedulePresence);
    window.addEventListener("blur", this.schedulePresence);
    document.addEventListener("visibilitychange", this.schedulePresence);
    this.connect();
  }

  stop(): void {
    window.removeEventListener("pagehide", this.syncNow);
    window.removeEventListener("focus", this.schedulePresence);
    window.removeEventListener("blur", this.schedulePresence);
    document.removeEventListener("visibilitychange", this.schedulePresence);
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.syncTimer);
    clearTimeout(this.presenceTimer);
    this.ws?.close();
  }

  /** Called from Excalidraw's onChange (which only fires once it has loaded); elements include deleted ones. */
  onLocalChange(elements: readonly OrderedExcalidrawElement[]): void {
    this.schedulePresence();
    if (this.pending.length > 0) {
      for (const msg of this.pending.splice(0)) this.onMessage(msg);
      return; // applying them triggers another onChange
    }
    const hash = hashElementsVersion(elements);
    if (hash === this.lastSceneHash && !this.canApplyDeferred()) return; // selection, scroll, etc.
    this.lastSceneHash = hash;
    this.syncTimer ??= window.setTimeout(this.syncNow, SYNC_INTERVAL_MS);
  }

  private readonly schedulePresence = (): void => {
    this.presenceTimer ??= window.setTimeout(this.sendPresence, PRESENCE_INTERVAL_MS);
  };

  private readonly sendPresence = (): void => {
    this.presenceTimer = undefined;
    if (!this.joined) return;
    const presence = currentPresence(this.api.getAppState());
    const json = JSON.stringify(presence);
    if (json === this.sentPresence) return;
    this.sentPresence = json;
    this.send({ type: "presence", ...presence });
  };

  private async answer(msg: Extract<ServerMessage, { type: "rpc" }>): Promise<void> {
    try {
      const handler = this.handlers[msg.method] as (params: unknown) => Promise<unknown>;
      const result = await handler(msg.params);
      // Send any scene changes first: the daemon must have an agent's new elements before its tool returns.
      this.syncNow();
      this.send({ type: "rpc_result", rpcId: msg.rpcId, ok: true, result });
    } catch (err) {
      this.send({
        type: "rpc_result",
        rpcId: msg.rpcId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private readonly syncNow = (): void => {
    clearTimeout(this.syncTimer);
    this.syncTimer = undefined;
    this.sync();
  };

  private connect(): void {
    if (this.stopped) return;
    this.joined = false;
    if (!this.lastError) this.onStatus("connecting");
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${scheme}://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.send({ type: "hello", protocol: PROTOCOL_VERSION, board: this.board, clientId: this.clientId });
    };
    ws.onmessage = (event) => this.onMessage(JSON.parse(String(event.data)) as ServerMessage);
    ws.onclose = (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.joined = false;
      if (this.stopped) return;
      if (this.lastError) {
        // Keep the daemon's message visible rather than flashing back to "connecting".
        this.onStatus("error", this.lastError);
        if (event.code === PROTOCOL_MISMATCH_CLOSE) return; // only a reload can fix this
        this.reconnectDelay = RECONNECT_MAX_MS;
      } else {
        this.onStatus("offline");
      }
      this.reconnectTimer = window.setTimeout(() => this.connect(), this.reconnectDelay);
      this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
    };
  }

  private onMessage(msg: ServerMessage): void {
    if (this.api.getAppState().isLoading) {
      this.pending.push(msg);
      return;
    }
    switch (msg.type) {
      case "welcome": {
        this.reconnectDelay = RECONNECT_MIN_MS;
        this.lastError = undefined;
        this.mirror.clear();
        for (const element of msg.elements) this.remember(element);
        // Files may come from older Excalidraw versions; restore normalises them.
        const restored = restoreElements(msg.elements, null, { repairBindings: true });
        // Restore drops invisibly small elements (e.g. one another window is just
        // starting to draw). This window didn't remove them, so it must not delete them.
        const kept = new Set(restored.map((element) => element.id));
        for (const element of msg.elements) if (!kept.has(element.id)) this.seen.delete(element.id);
        this.applyRemote(restored);
        if (msg.appState.viewBackgroundColor) {
          this.api.updateScene({
            appState: { viewBackgroundColor: msg.appState.viewBackgroundColor },
            captureUpdate: CaptureUpdateAction.NEVER,
          });
        }
        this.joined = true;
        this.onStatus("synced");
        // A new connection knows nothing of this window yet.
        this.sentPresence = undefined;
        this.sendPresence();
        if (!this.loadedOnce) {
          this.loadedOnce = true;
          this.api.history.clear();
          this.api.scrollToContent(undefined, { fitToContent: true, animate: false });
        }
        // Send whatever the daemon is missing: offline edits, or edits it lost.
        this.sync();
        break;
      }
      case "elements":
        for (const element of msg.elements) {
          if (incomingWins(element, this.mirror.get(element.id))) this.remember(element);
        }
        this.applyRemote(msg.elements);
        break;
      case "rpc":
        void this.answer(msg);
        break;
      case "error":
        console.error("napkin:", msg.message);
        this.lastError = msg.message;
        this.onStatus("error", msg.message);
        break;
    }
  }

  /** Merge remote elements into the scene without touching the user's undo history. */
  private applyRemote(remote: readonly BoardElement[]): void {
    // Copies: Excalidraw will mutate whatever objects end up in the scene.
    const copies = remote.map((element) => ({ ...element })) as unknown as readonly RemoteExcalidrawElement[];
    const merged = reconcileElements(this.api.getSceneElementsIncludingDeleted(), copies, this.api.getAppState());
    this.api.updateScene({ elements: merged, captureUpdate: CaptureUpdateAction.NEVER });
    // Note which daemon copies Excalidraw kept out because they are being edited.
    const scene = new Map(merged.map((element) => [element.id, element]));
    for (const { id } of remote) {
      const local = scene.get(id);
      const known = this.mirror.get(id);
      if (local && known && incomingWins(known, local)) this.deferred.add(id);
      else this.deferred.delete(id);
    }
  }

  /** Deferred daemon copies exist and none of them is being edited any more. */
  private canApplyDeferred(): boolean {
    if (this.deferred.size === 0) return false;
    const { editingTextElement, resizingElement, newElement } = this.api.getAppState();
    // The same elements Excalidraw's reconcile protects from remote changes.
    for (const busy of [editingTextElement, resizingElement, newElement]) {
      if (busy && this.deferred.has(busy.id)) return false;
    }
    return true;
  }

  /** Two-way diff of the scene against the mirror (see the file header). */
  private sync(): void {
    if (!this.joined) return;
    const toSend: BoardElement[] = [];
    const toApply: BoardElement[] = [];
    const scene = this.api.getSceneElementsIncludingDeleted();
    const inScene = new Set<string>();
    for (const local of scene) {
      inScene.add(local.id);
      this.seen.add(local.id);
      const known = this.mirror.get(local.id);
      if (!known) {
        // Created here; skip ones deleted before the daemon ever saw them.
        if (!local.isDeleted) toSend.push(local);
      } else if (incomingWins(local, known)) {
        toSend.push(local);
      } else if (local.version !== known.version || local.versionNonce !== known.versionNonce) {
        toApply.push(known);
      }
    }
    for (const id of this.seen) {
      const known = this.mirror.get(id);
      if (known && !known.isDeleted && !inScene.has(id)) toSend.push(tombstone(known));
    }
    for (const element of toSend) this.remember(element);
    for (const batch of batches(toSend)) this.send({ type: "elements", elements: batch });
    if (toApply.length > 0) this.applyRemote(toApply);
  }

  private remember(element: BoardElement): void {
    this.mirror.set(element.id, { ...element });
  }

  private send(msg: ClientMessage): void {
    // If the socket is down the message is dropped; the next welcome's diff re-sends it.
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }
}

function currentPresence(appState: AppState): Presence {
  const zoom = appState.zoom.value;
  return {
    focused: document.hasFocus(),
    visible: document.visibilityState === "visible",
    selectedIds: Object.keys(appState.selectedElementIds).filter((id) => appState.selectedElementIds[id]),
    // Scene coordinates of the visible area: screen (0,0) is scene (-scrollX, -scrollY).
    viewport: {
      x: Math.round(-appState.scrollX),
      y: Math.round(-appState.scrollY),
      width: Math.round(appState.width / zoom),
      height: Math.round(appState.height / zoom),
    },
  };
}

/** A deleted version of an element that Excalidraw removed without marking it deleted. */
function tombstone(element: BoardElement): BoardElement {
  return {
    ...element,
    isDeleted: true,
    version: element.version + 1,
    versionNonce: Math.floor(Math.random() * 2 ** 31),
    updated: Date.now(),
  } as BoardElement;
}

/** Split elements into messages within the daemon's count and size limits. */
function* batches(elements: readonly BoardElement[]): Generator<BoardElement[]> {
  let batch: BoardElement[] = [];
  let bytes = 0;
  for (const element of elements) {
    const size = JSON.stringify(element).length;
    if (batch.length > 0 && (batch.length >= MAX_ELEMENTS_PER_MESSAGE || bytes + size > MAX_MESSAGE_BYTES)) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(element);
    bytes += size;
  }
  if (batch.length > 0) yield batch;
}
