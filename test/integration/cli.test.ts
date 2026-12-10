// Runs the real `napkin` CLI (from source, via tsx) as a child process.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { PROTOCOL_VERSION } from "../../src/shared/protocol.js";

const CLI = join(import.meta.dirname, "../../src/server/cli.ts");
// Resolved here: the CLI runs in a temporary project directory, where tsx can't be found.
const TSX = import.meta.resolve("tsx");

let dir: string;
const running: ChildProcess[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "napkin-cli-"));
});

afterEach(async () => {
  for (const child of running.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  await rm(dir, { recursive: true, force: true });
});

function napkin(args: string[]) {
  const child = spawn(process.execPath, ["--import", TSX, CLI, ...args], { cwd: dir, stdio: "pipe" });
  running.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  return {
    child,
    exited,
    out: () => stdout,
    err: () => stderr,
    /** Resolves with stdout once it contains `text`. */
    async waitFor(text: string, ms = 15_000): Promise<string> {
      const end = Date.now() + ms;
      while (!stdout.includes(text)) {
        if (child.exitCode !== null) throw new Error(`napkin exited (${child.exitCode}): ${stderr}`);
        if (Date.now() > end) throw new Error(`Timed out waiting for "${text}". stdout: ${stdout} stderr: ${stderr}`);
        await new Promise((r) => setTimeout(r, 20));
      }
      return stdout;
    },
  };
}

/** Runs the CLI to completion. */
async function run(args: string[]) {
  const p = napkin(args);
  const code = await p.exited;
  return { code, stdout: p.out(), stderr: p.err() };
}

describe("napkin CLI", { timeout: 30_000 }, () => {
  it("prints help", async () => {
    const r = await run(["--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Usage: napkin [options]");
    expect(r.stdout).toContain("napkin mcp-config [--port <n>]");
  });

  it("prints agent setup for the given port", async () => {
    const r = await run(["mcp-config", "--port", "6299"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("claude mcp add --transport http napkin http://127.0.0.1:6299/mcp");
    expect(r.stdout).toContain("codex mcp add napkin --url http://127.0.0.1:6299/mcp");
  });

  it.each([
    [["mcp-config", "--port", "0"], "mcp-config needs the port napkin is running on."],
    [["mcp-config", "extra"], 'Unknown command "mcp-config extra"'],
    [["serve"], 'Unknown command "serve"'],
    [["--port", "abc"], 'Invalid port "abc".'],
    [["--port", "70000"], 'Invalid port "70000".'],
  ])("refuses %j", async (args, message) => {
    const r = await run(args);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`napkin: ${message}`);
  });

  it("starts the daemon, says where everything is, and saves and stops on Ctrl+C", async () => {
    const p = napkin(["--port", "0", "--no-open"]);
    const out = await p.waitFor("Boards are saved in");
    const url = /MCP: {4}(http:\/\/127\.0\.0\.1:(\d+))\/mcp/.exec(out);
    expect(url).not.toBeNull();
    const [, base, port] = url!;
    expect(out).toContain(`BarNapkin is running for`);
    expect(out).toContain(`Board:  ${base}/?board=main`);
    // Not the default port, so the hint names it.
    expect(out).toContain(`(agent setup: napkin mcp-config --port ${port})`);
    expect(out).toContain(join(".napkin"));
    expect((await fetch(`${base}/?board=main`)).status).toBe(200);

    // Draw something, then stop: the board is saved on the way out.
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((r) => ws.once("open", r));
    ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, board: "main", clientId: "cli-test" }));
    await new Promise((r) => ws.once("message", r));
    ws.send(
      JSON.stringify({
        type: "elements",
        elements: [{ id: "r1", type: "rectangle", version: 1, versionNonce: 1, isDeleted: false, index: "a0" }],
      }),
    );
    await new Promise((r) => setTimeout(r, 50));
    ws.close();

    p.child.kill("SIGINT");
    expect(await p.exited).toBe(0);
    expect(p.out()).toContain("Saving boards and shutting down");
    const saved = JSON.parse(await readFile(join(dir, ".napkin", "main.excalidraw"), "utf8"));
    expect(saved.elements.map((e: { id: string }) => e.id)).toEqual(["r1"]);
  });

  it("points at the Vite server in development, and stops on SIGTERM", async () => {
    const p = napkin(["--dev", "--port", "0", "--no-open", "--dir", join(dir, "project")]);
    const out = await p.waitFor("Boards are saved in");
    expect(out).toContain("Board:  http://localhost:5173/?board=main");
    expect(out).toContain(join(dir, "project", ".napkin"));
    p.child.kill("SIGTERM");
    expect(await p.exited).toBe(0);
  });

  it("explains a port that is already in use", async () => {
    const blocker: Server = createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r));
    const { port } = blocker.address() as { port: number };
    try {
      const r = await run(["--port", String(port), "--no-open"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(`napkin: Port ${port} is already in use.`);
    } finally {
      blocker.close();
    }
  });
});
