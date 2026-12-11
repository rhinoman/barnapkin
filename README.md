<h1 align="center">
  <img src="https://raw.githubusercontent.com/rhinoman/barnapkin/main/docs/images/title.png" alt="BarNapkin: a shared whiteboard for you and your coding agent" width="720">
</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/barnapkin"><img src="https://img.shields.io/npm/v/barnapkin" alt="npm version"></a>
  <a href="https://github.com/rhinoman/barnapkin/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/barnapkin" alt="License: Apache-2.0"></a>
  <img src="https://img.shields.io/node/v/barnapkin" alt="Node.js 24 or newer">
</p>

You sketch with a pen tablet. Your agent (Claude Code, Codex, opencode) reads the sketch over
[MCP](https://modelcontextprotocol.io), suggests additions, draws them on the board, tidies
your scribbles into clean boxes and arrows, and pulls the diagram out as a graph or Mermaid
text to plan from.

<p align="center">
  <img src="https://raw.githubusercontent.com/rhinoman/barnapkin/main/docs/images/napkin.png" alt="A BarNapkin board showing BarNapkin's own architecture: the browser tab, the napkin daemon's modules, the board file and the coding agents, connected by arrows" width="880">
  <br>
  <em>BarNapkin's architecture, drawn on the napkin by a coding agent over MCP. The smiley is by hand.</em>
</p>

```
you: (sketch three boxes and some arrows)
you: what's missing from this data flow?
agent: The API writes straight to Postgres on every request. A cache would…  [draws it dashed]
you: add it
agent: [draws the cache solid, with arrows]
you: tidy it up
agent: [replaces your strokes with clean shapes, in one step you can undo with Ctrl+Z]
```

The board is [Excalidraw](https://excalidraw.com), and boards are saved as ordinary
`.excalidraw` files, so you can open them on excalidraw.com too.

> **Status:** early, v0.1. Reading and drawing work end to end and are tested. Tested with
> Claude Code. Codex and opencode should work since everything is standard MCP, but haven't
> been tried yet.

## Quick start

```sh
npm install -g barnapkin
cd ~/code/my-project
napkin                  # starts the board and opens it in your browser
```

Then, in another terminal, connect your agent once (this is for Claude Code; `napkin
mcp-config` prints the commands for Codex and opencode too):

```sh
claude mcp add --transport http napkin http://127.0.0.1:6275/mcp
```

Sketch something, and ask your agent to look at the napkin.

## Requirements

- Node.js 24 or newer
- A desktop browser (Chrome or another Chromium browser is the most tested)
- A pen tablet is nice but not required: a mouse or trackpad works

## Install

```sh
npm install -g barnapkin    # puts `napkin` on your PATH
```

Or try it without installing: `npx barnapkin` runs `napkin`, and `npx barnapkin mcp-config`
prints the agent setup.

To update, run `npm install -g barnapkin@latest`; to remove it, `npm uninstall -g barnapkin`.
Your boards stay in each project's `.napkin/`. If you use a Node version manager (nvm, fnm,
volta), global packages belong to one Node version, so install it under Node 24 or newer.

To run it from source instead, see [Development](#development).

## Run

From the project you're working on:

```sh
cd ~/code/my-project
napkin
```

This starts the daemon, opens the board in your browser, and prints:

```
BarNapkin is running for /Users/you/code/my-project
  Board:  http://127.0.0.1:6275/?board=main
  MCP:    http://127.0.0.1:6275/mcp   (agent setup: napkin mcp-config)
  Boards are saved in /Users/you/code/my-project/.napkin
```

Options: `--port <n>` (default 6275), `--dir <dir>` (default: the current directory),
`--no-open` (don't open a browser). Ctrl+C saves and stops.

Each board is a file, `.napkin/<board>.excalidraw`. Open another board with `?board=<name>`
(lowercase letters, digits, `-` and `_`). You might want to add `.napkin/` to your `.gitignore`, or
commit it if the sketches are worth keeping. Snapshot files (see `saveToFile` below) go in
`.napkin/snapshots/`, which ignores itself in git.

## Connect your agent

The MCP endpoint is `http://127.0.0.1:6275/mcp` (Streamable HTTP, no auth, localhost only).
`napkin mcp-config` prints these commands (add `--port <n>` if you changed the port).

**Claude Code**

```sh
claude mcp add --transport http napkin http://127.0.0.1:6275/mcp
```

**Codex**

```sh
codex mcp add napkin --url http://127.0.0.1:6275/mcp
```

or in `~/.codex/config.toml`:

```toml
[mcp_servers.napkin]
url = "http://127.0.0.1:6275/mcp"
```

**opencode**

```sh
opencode mcp add napkin --url http://127.0.0.1:6275/mcp
```

Any number of agent sessions can share one board at once.

## Using it

Talk to your agent about the board in plain words. Some things to try:

- "Look at the napkin. What does this diagram say?"
- "What am I looking at?" (the part of the board on your screen) or "what about this?" (what
  you've selected)
- "What's missing? Suggest something." The agent can draw a suggestion **dashed and faded**;
  say "add it" and it's made solid.
- "Add a cache between the API and the database."
- "Tidy my sketch." Your pen strokes are replaced by clean shapes, labels and connected
  arrows, placed where you drew them.
- "Turn the diagram into a plan." The agent reads it as nodes and edges (or Mermaid).

Every agent change is **one undo step**: press Ctrl+Z (Cmd+Z on a Mac) in the board to take
it back, including a whole tidy. A short message on the board says what the agent did.

Agent writes wait while you're mid-stroke and never touch text you're typing; the agent is
told to retry those.

### Prompts

The server also offers two prompts, which Claude Code lists as slash commands:

- `/napkin:tidy`: tidy the sketch. Add `selection` or `viewport` to tidy only what you've
  selected or what's on screen.
- `/napkin:diagram_to_plan`: hand the diagram to the agent as Mermaid and JSON, and get
  planning notes back. Add a goal after the command, or tell the agent in your next message.

Both work on the board you last focused.

### Tools

| Tool               | What it does                                                                                                                                        |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_boards`      | Boards in this project, with element and viewer counts                                                                                              |
| `get_snapshot`     | A PNG of the board, the part on screen, or the selection (`saveToFile` writes it to `.napkin/snapshots/` instead, for agents that can't see images) |
| `get_elements`     | Elements as compact JSON: ids, types, positions, text, connections                                                                                  |
| `get_graph`        | The diagram as nodes and edges, and as Mermaid                                                                                                      |
| `add_elements`     | Draw boxes, ellipses, diamonds, text, arrows and lines (optionally as a proposal)                                                                   |
| `update_elements`  | Move, resize, relabel, restyle, or accept a proposal                                                                                                |
| `delete_elements`  | Delete by ids, area, type, author or selection                                                                                                      |
| `replace_elements` | Delete and add in one undoable step (used to tidy)                                                                                                  |

Arrows can point at an element by id, at something added in the same call, or at a label
("the box that says API"). They attach to the shape, so they follow it when you drag it.

`get_snapshot` and the four drawing tools need the board open in a browser tab, because
Excalidraw measures text and renders images in the browser. The other read tools work
without one.

## Tablet tips

- Excalidraw switches to pen mode when it sees a pen: the pen draws, a finger or mouse pans.
- Pressure changes stroke width, and the eraser end of the pen erases.
- With a regular (non-screen) tablet, map it to the monitor that shows the board.
- Screen tablets (Cintiq-style) work, but pen-first ergonomics are planned for v2.

## How it works

`napkin` is one local process. It serves the board, keeps the boards in memory, saves them to
`.napkin/`, and serves MCP. The browser syncs with it over a WebSocket, so a second window on
the same board shows your drawing live.

The daemon is the source of truth and does the reasoning: it validates the agent's request,
resolves references, finds free space for new shapes, and plans the change. The browser
applies the plan with Excalidraw, as a single undo step, and syncs the result back before
the tool call returns.

Elements drawn by an agent are tagged (`customData.napkin`) so they can be told apart from
yours.

## Security

The daemon listens on `127.0.0.1` only and checks the `Host` and `Origin` headers of every
request, which blocks DNS-rebinding attacks from web pages. There is no authentication:
anything running on your machine can read and draw on your boards.

## Development

```sh
git clone https://github.com/rhinoman/barnapkin.git
cd barnapkin
npm install
npm run build
npm link             # puts this checkout's `napkin` on your PATH
```

```sh
npm run dev          # daemon (watch mode) + Vite on :5173 with hot reload
npm run typecheck
npm test             # unit and integration tests
npm run test:e2e     # builds, then drives the board in headless Chromium
npm run coverage     # unit and integration tests with a coverage report (coverage/)
npm run lint         # oxlint
npm run format       # Prettier (format:check to only check)
```

The e2e tests need Playwright's Chromium: `npx playwright install chromium`.

`npm run hooks` (once per clone) installs a pre-commit hook that runs Prettier and oxlint on
the files you commit. It leaves other git hooks in place. ESLint isn't used because typescript-eslint
doesn't support TypeScript 7 yet.

Layout:

- `src/server`: the daemon (CLI, HTTP and WebSocket, board store, MCP tools, write planner)
- `src/shared`: pure code used by both sides (protocol, merge, geometry, graph, the edit
  engine)
- `src/web`: the React + Excalidraw board
- `test/{unit,integration,e2e}`

Open the board with `?debug` to get the Excalidraw API as `window.napkinApi` in the console.

## License

[Apache License 2.0](https://github.com/rhinoman/barnapkin/blob/main/LICENSE)
