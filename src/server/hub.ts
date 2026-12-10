// Sync Hub: the WebSocket clients of each board. Browsers join a board with
// "hello", receive its elements in "welcome", and exchange changed elements.
import type { WebSocket } from "ws";
import { parseClientMessage, PROTOCOL_VERSION, type ClientMessage, type ServerMessage } from "../shared/protocol.js";
import type { Board, BoardStore } from "./boards.js";

interface Client {
  ws: WebSocket;
  id?: string;
  board?: Board;
  /** Messages from one client are handled strictly in order. */
  queue: Promise<void>;
}

export class Hub {
  private readonly clients = new Set<Client>();

  constructor(private readonly store: BoardStore) {}

  handleConnection(ws: WebSocket): void {
    const client: Client = { ws, queue: Promise.resolve() };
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
    ws.on("close", () => this.clients.delete(client));
    ws.on("error", () => this.clients.delete(client));
  }

  /** Number of browsers currently joined to a board. */
  viewers(board: string): number {
    let n = 0;
    for (const c of this.clients) if (c.board?.name === board) n++;
    return n;
  }

  closeAll(): void {
    for (const c of this.clients) c.ws.terminate();
    this.clients.clear();
  }

  private async onMessage(client: Client, raw: string): Promise<void> {
    const msg = parseClientMessage(raw);
    if (!msg) {
      send(client.ws, { type: "error", message: "Malformed message" });
      return;
    }
    try {
      if (msg.type === "hello") await this.onHello(client, msg);
      else this.onElements(client, msg);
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
}

function send(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}
