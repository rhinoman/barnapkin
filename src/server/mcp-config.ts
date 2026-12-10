// `napkin mcp-config`: how to connect each supported agent to the daemon's MCP endpoint.

/** The setup commands for Claude Code, Codex and opencode, for an MCP endpoint URL. */
export function mcpConfigText(url: string): string {
  return `Connect your agent to BarNapkin at ${url}

Claude Code:
  claude mcp add --transport http napkin ${url}

Codex:
  codex mcp add napkin --url ${url}
  or in ~/.codex/config.toml:
    [mcp_servers.napkin]
    url = "${url}"

opencode:
  opencode mcp add napkin --url ${url}

Start napkin in your project before using the board from an agent.
`;
}

export function mcpUrl(port: number): string {
  return `http://127.0.0.1:${port}/mcp`;
}
