#!/usr/bin/env node
// `napkin`: start the BarNapkin daemon for the current project.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import open from "open";
import { DEFAULT_BOARD } from "../shared/protocol.js";
import { startDaemon } from "./http.js";
import { mcpConfigText, mcpUrl } from "./mcp-config.js";

const DEFAULT_PORT = 6275;
const VITE_DEV_URL = "http://localhost:5173";

const USAGE = `Usage: napkin [options]
       napkin mcp-config [--port <n>]

Starts the BarNapkin board for the current project. Boards are saved in .napkin/.
"napkin mcp-config" prints how to connect Claude Code, Codex and opencode.

Options:
  -p, --port <n>   Port to listen on (default ${DEFAULT_PORT})
  -d, --dir <dir>  Project directory (default: current directory)
      --no-open    Don't open the board in a browser
      --dev        Development: don't serve the web board (use Vite instead)
  -h, --help       Show this help
`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: {
      port: { type: "string", short: "p", default: String(DEFAULT_PORT) },
      dir: { type: "string", short: "d", default: process.cwd() },
      open: { type: "boolean", default: true },
      dev: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowNegative: true,
    allowPositionals: true,
  });

  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    fail(`Invalid port "${values.port}".`);
  }

  const [command, ...extra] = positionals;
  if (command === "mcp-config" && extra.length === 0) {
    if (port === 0) fail("mcp-config needs the port napkin is running on.");
    process.stdout.write(mcpConfigText(mcpUrl(port)));
    return;
  }
  if (command !== undefined) fail(`Unknown command "${positionals.join(" ")}". See napkin --help.`);

  const projectDir = resolve(values.dir);
  // Built layout: dist/server/cli.js serves dist/web.
  const webRoot = values.dev ? null : fileURLToPath(new URL("../web/", import.meta.url));

  let daemon;
  try {
    daemon = await startDaemon({
      napkinDir: resolve(projectDir, ".napkin"),
      webRoot,
      port,
      ...(values.dev ? { publicUrl: VITE_DEV_URL } : {}),
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") {
      fail(`Port ${port} is already in use. Is another napkin running? Use --port to pick another.`);
    }
    throw err;
  }

  const boardUrl = `${values.dev ? VITE_DEV_URL : daemon.url}/?board=${DEFAULT_BOARD}`;
  console.log(`BarNapkin is running for ${projectDir}`);
  console.log(`  Board:  ${boardUrl}`);
  const setup = daemon.port === DEFAULT_PORT ? "napkin mcp-config" : `napkin mcp-config --port ${daemon.port}`;
  console.log(`  MCP:    ${daemon.url}/mcp   (agent setup: ${setup})`);
  console.log(`  Boards are saved in ${daemon.store.dir}`);
  if (values.open) open(boardUrl).catch(() => console.log("  (Could not open a browser; open the URL above.)"));

  let closing = false;
  const shutdown = (): void => {
    if (closing) process.exit(1); // second Ctrl+C: don't wait
    closing = true;
    console.log("\nSaving boards and shutting down…");
    daemon.close().then(
      () => process.exit(0),
      (err: unknown) => {
        console.error(err);
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function fail(message: string): never {
  console.error(`napkin: ${message}`);
  process.exit(1);
}

main().catch((err: unknown) => {
  console.error("napkin:", err);
  process.exit(1);
});
