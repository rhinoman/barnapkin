// The napkin daemon's HTTP server: the built web board, the /ws sync endpoint,
// and the /mcp endpoint. Loopback only.
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import sirv from "sirv";
import { WebSocketServer } from "ws";
import { BoardStore, type BoardOptions } from "./boards.js";
import { Hub } from "./hub.js";
import { createMcpEndpoint } from "./mcp/server.js";
import { isAllowedRequest } from "./security.js";

export interface DaemonOptions {
  /** The .napkin directory holding board files. */
  napkinDir: string;
  /** Directory of the built web board, or null to not serve it (dev mode). */
  webRoot: string | null;
  /** 0 picks a free port. */
  port: number;
  host?: string;
  boardOptions?: Partial<BoardOptions>;
  /** Where the user opens the board, if not this server (the Vite server in development). */
  publicUrl?: string;
}

export interface Daemon {
  readonly port: number;
  /** Base URL, e.g. http://127.0.0.1:6275 */
  readonly url: string;
  readonly store: BoardStore;
  readonly hub: Hub;
  close(): Promise<void>;
}

const MAX_WS_PAYLOAD = 32 * 1024 * 1024;

export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const host = options.host ?? "127.0.0.1";
  const store = new BoardStore(options.napkinDir, options.boardOptions);
  const hub = new Hub(store);
  // Set once the port is known.
  let publicUrl = options.publicUrl ?? "";
  const mcp = createMcpEndpoint({
    store,
    hub,
    boardUrl: (board) => `${publicUrl}/?board=${encodeURIComponent(board)}`,
  });
  const serveWeb =
    options.webRoot && existsSync(join(options.webRoot, "index.html"))
      ? sirv(options.webRoot, { single: true, etag: true })
      : null;

  const server = createServer((req, res) => {
    if (!isAllowedRequest(req.headers)) {
      res.writeHead(403, { "content-type": "text/plain" }).end("Forbidden");
      return;
    }
    if (new URL(req.url ?? "/", "http://localhost").pathname === "/mcp") {
      mcp(req, res).catch((err: unknown) => {
        console.error("napkin: MCP request failed:", err);
        if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
        res.end();
      });
      return;
    }
    if (!serveWeb) {
      res
        .writeHead(503, { "content-type": "text/plain" })
        .end("The web board is not built. Run `npm run build`, or in development open the Vite URL.");
      return;
    }
    serveWeb(req, res, () => {
      res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
    });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD });
  server.on("upgrade", (req, socket, head) => {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    if (pathname !== "/ws" || !isAllowedRequest(req.headers)) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => hub.handleConnection(ws));
  });

  await listen(server, options.port, host);
  const { port } = server.address() as AddressInfo;
  const url = `http://${host}:${port}`;
  publicUrl ||= url;

  return {
    port,
    url,
    store,
    hub,
    async close() {
      hub.closeAll();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.flushAll();
    },
  };
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}
