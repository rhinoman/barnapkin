// Sync Hub: the WebSocket clients of each board. Browsers join a board with
// "hello", receive its elements in "welcome", and exchange changed elements.
// The hub also tracks what each window is showing (presence) and sends the
// "primary" window of a board the requests that need Excalidraw (snapshots).
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import {
  parseClientMessage,
  PROTOCOL_VERSION,
  type ClientMessage,
  type Presence,
  type RpcMethod,
  type RpcMethods,
  type ServerMessage,
} from "../shared/protocol.js";
import type { Board, BoardStore } from "./boards.js";

interface Client {
  ws: WebSocket;
  id?: string;
  board?: Board;
  presence?: Presence;
  /** When this window last reported having focus (0 = never). */
  focusedAt: number;
  /** Messages from one client are handled strictly in order. */
  queue: Promise<void>;
}

interface PendingRpc {
  client: Client;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface RequestOptions {
  /** How long to wait for a browser to open the board, if none has it open. */
  waitForBrowserMs?: number;
  /** How long the browser may take to answer. */
  timeoutMs?: number;
  /** Stops waiting for a browser window to open the board. A request already sent is not withdrawn. */
  signal?: AbortSignal;
}

/** No browser window has the board open, so work that needs Excalidraw cannot run. */
export class NoBrowserError extends Error {
  constructor(readonly board: string) {
    super(`No browser window has board "${board}" open.`);
  }
}

/** The request was cancelled before it was sent to a browser, so nothing was done. */
export class RequestCancelledError extends Error {
  constructor() {
    super("The request was cancelled before reaching a browser window.");
  }
}

/** The request was sent but the browser did not answer in time; it may still act on it. */
export class RpcTimeoutError extends Error {
  constructor(readonly board: string) {
    super(`The browser window for board "${board}" did not answer in time.`);
  }
}

export class Hub {
  private readonly clients = new Set<Client>();
  private readonly pending = new Map<string, PendingRpc>();
  /** Requests waiting for a browser to join: woken on each join, cancelled by closeAll. */
  private readonly joinWaiters = new Set<{ check: () => void; cancel: () => void }>();

  constructor(private readonly store: BoardStore) {}

  handleConnection(ws: WebSocket): void {
    const client: Client = { ws, focusedAt: 0, queue: Promise.resolve() };
    // Tracked from the start (not only once joined) so closeAll reaches every socket.
    this.clients.add(client);
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        ws.close(1003, "Binary messages are not supported");
        return;
      }
      const raw = data.toString();
      client.queue = client.queue.then(() => this.onMessage(client, raw));
    });
    ws.on("close", () => this.drop(client));
    ws.on("error", () => this.drop(client));
  }

  /** Number of browsers currently joined to a board. */
  viewers(board: string): number {
    let n = 0;
    for (const c of this.clients) if (c.board?.name === board) n++;
    return n;
  }

  /** The board the user most recently focused a window of, if any. */
  activeBoard(): string | undefined {
    let best: Client | undefined;
    for (const c of this.clients) {
      if (c.board && c.focusedAt > 0 && (!best || c.focusedAt > best.focusedAt)) best = c;
    }
    return best?.board?.name;
  }

  /** What the board's primary window is showing, if a window has it open. */
  presence(board: string): Presence | undefined {
    return this.primary(board)?.presence;
  }

  /**
   * Ask the board's primary browser window to do work that needs Excalidraw.
   * Waits briefly for a window to open the board if none has it open.
   */
  async request<M extends RpcMethod>(
    board: string,
    method: M,
    params: RpcMethods[M]["params"],
    options: RequestOptions = {},
  ): Promise<RpcMethods[M]["result"]> {
    if (options.signal?.aborted) throw new RequestCancelledError();
    const client =
      this.primary(board) ?? (await this.waitForBrowser(board, options.waitForBrowserMs ?? 5000, options.signal));
    const rpcId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(rpcId);
        reject(new RpcTimeoutError(board));
      }, options.timeoutMs ?? 10_000);
      this.pending.set(rpcId, {
        client,
        resolve: resolve as (result: unknown) => void,
        reject,
        timer,
      });
      send(client.ws, { type: "rpc", rpcId, method, params } as ServerMessage);
    });
  }

  closeAll(): void {
    // Copies: cancel() and terminate() remove entries from these sets as we go.
    // oxlint-disable-next-line unicorn/no-useless-spread
    for (const waiter of [...this.joinWaiters]) waiter.cancel();
    // oxlint-disable-next-line unicorn/no-useless-spread
    for (const c of [...this.clients]) {
      c.ws.terminate();
      this.drop(c); // rejects its pending requests and clears their timers
    }
  }

  /**
   * The window that answers requests for a board: the most recently focused
   * visible one, else any visible one, else any.
   */
  private primary(board: string): Client | undefined {
    let best: Client | undefined;
    const rank = (c: Client) => (c.presence?.visible ? 2 : 0) + (c.focusedAt > 0 ? 1 : 0);
    for (const c of this.clients) {
      if (c.board?.name !== board) continue;
      if (!best || rank(c) > rank(best) || (rank(c) === rank(best) && c.focusedAt > best.focusedAt)) best = c;
    }
    return best;
  }

  private waitForBrowser(board: string, timeoutMs: number, signal?: AbortSignal): Promise<Client> {
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        cleanup();
        reject(new RequestCancelledError());
      };
      const waiter = {
        check: (): void => {
          const client = this.primary(board);
          if (!client) return;
          cleanup();
          resolve(client);
        },
        cancel: (): void => {
          cleanup();
          reject(new Error("The napkin daemon is shutting down."));
        },
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        this.joinWaiters.delete(waiter);
        signal?.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new NoBrowserError(board));
      }, timeoutMs);
      this.joinWaiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private drop(client: Client): void {
    this.clients.delete(client);
    for (const [rpcId, rpc] of this.pending) {
      if (rpc.client !== client) continue;
      clearTimeout(rpc.timer);
      this.pending.delete(rpcId);
      rpc.reject(new Error("The browser window closed before answering."));
    }
  }

  private async onMessage(client: Client, raw: string): Promise<void> {
    try {
      const msg = parseClientMessage(raw);
      if (!msg) {
        send(client.ws, { type: "error", message: "Malformed message" });
        return;
      }
      switch (msg.type) {
        case "hello":
          await this.onHello(client, msg);
          break;
        case "elements":
          this.onElements(client, msg);
          break;
        case "presence":
          client.presence = {
            focused: msg.focused,
            visible: msg.visible,
            selectedIds: msg.selectedIds,
            viewport: msg.viewport,
          };
          if (msg.focused) client.focusedAt = Date.now();
          break;
        case "rpc_result":
          this.onRpcResult(client, msg);
          break;
      }
    } catch (err) {
      send(client.ws, { type: "error", message: (err as Error).message });
      client.ws.close(1011, "Board unavailable");
    }
  }

  private async onHello(client: Client, msg: Extract<ClientMessage, { type: "hello" }>): Promise<void> {
    if (msg.protocol !== PROTOCOL_VERSION) {
      send(client.ws, {
        type: "error",
        message: `Protocol ${msg.protocol} is not supported (daemon speaks ${PROTOCOL_VERSION}). Reload the page.`,
      });
      client.ws.close(1002, "Protocol mismatch");
      return;
    }
    if (client.board) {
      send(client.ws, { type: "error", message: "Already joined a board" });
      return;
    }
    const board = await this.store.open(msg.board);
    client.board = board;
    client.id = msg.clientId;
    send(client.ws, {
      type: "welcome",
      board: board.name,
      // Tombstones included, so a window that missed a delete cannot resurrect it.
      elements: board.allElements(),
      appState: board.persistedAppState,
    });
    // A copy: check() removes a waiter it resolves.
    // oxlint-disable-next-line unicorn/no-useless-spread
    for (const waiter of [...this.joinWaiters]) waiter.check();
  }

  private onElements(client: Client, msg: Extract<ClientMessage, { type: "elements" }>): void {
    const board = client.board;
    if (!board) {
      send(client.ws, { type: "error", message: "Send hello before elements" });
      return;
    }
    const { accepted, rejected } = board.apply(msg.elements);
    // The sender's copy lost: give it the winner so it converges.
    if (rejected.length > 0) send(client.ws, { type: "elements", elements: rejected });
    if (accepted.length === 0) return;
    const update: ServerMessage = { type: "elements", elements: accepted };
    for (const other of this.clients) {
      if (other !== client && other.board === board) send(other.ws, update);
    }
  }

  private onRpcResult(client: Client, msg: Extract<ClientMessage, { type: "rpc_result" }>): void {
    const rpc = this.pending.get(msg.rpcId);
    if (!rpc || rpc.client !== client) return; // timed out already, or not this window's
    clearTimeout(rpc.timer);
    this.pending.delete(msg.rpcId);
    if (msg.ok) rpc.resolve(msg.result);
    else rpc.reject(new Error(msg.error));
  }
}

function send(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}
