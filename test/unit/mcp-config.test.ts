import { describe, expect, it } from "vitest";
import { mcpConfigText, mcpUrl } from "../../src/server/mcp-config.js";

describe("napkin mcp-config", () => {
  it("prints the setup for Claude Code, Codex and opencode with the daemon's URL", () => {
    const url = mcpUrl(6299);
    expect(url).toBe("http://127.0.0.1:6299/mcp");
    const text = mcpConfigText(url);
    expect(text).toContain(`claude mcp add --transport http napkin ${url}`);
    expect(text).toContain(`codex mcp add napkin --url ${url}`);
    expect(text).toContain(`[mcp_servers.napkin]\n    url = "${url}"`);
    expect(text).toContain(`opencode mcp add napkin --url ${url}`);
    expect(text).not.toContain("6275");
  });
});
