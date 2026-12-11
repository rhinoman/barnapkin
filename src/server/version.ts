// BarNapkin's version, reported to MCP clients: read from package.json, which
// sits two levels up both in the source tree (src/server) and when installed (dist/server).
import { createRequire } from "node:module";

const pkg = createRequire(import.meta.url)("../../package.json") as { version: string };

export const VERSION: string = pkg.version;
