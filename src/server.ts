import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig, type Config } from "./config.js";
import { ssdpDiscover } from "./sonos/discovery.js";
import { Household } from "./sonos/household.js";
import type { FetchLike } from "./sonos/soap.js";
import { registerTools } from "./tools.js";
import { VERSION } from "./version.js";

export function createHousehold(config: Config = loadConfig()): Household {
  return new Household(config, { fetch: globalThis.fetch as unknown as FetchLike, discover: ssdpDiscover });
}

/** Build the MCP server. No network traffic happens until a tool runs. */
export function createServer(config: Config = loadConfig()): McpServer {
  const server = new McpServer({ name: "sonos-mcp", version: VERSION });
  registerTools(server, createHousehold(config), config.maxVolume);
  return server;
}
