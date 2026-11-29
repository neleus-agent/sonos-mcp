import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createHousehold, createServer } from "./server.js";
import { VERSION } from "./version.js";

const HELP = `sonos-mcp ${VERSION}: an MCP server for Sonos speakers on your local network.

Usage:
  sonos-mcp            start the MCP server on stdio (what an MCP client runs)
  sonos-mcp rooms      find the speakers and print the rooms, to check your setup
  sonos-mcp --help     this text

Settings (environment, all optional): SONOS_HOSTS, SONOS_MAX_VOLUME, SONOS_TIMEOUT_MS,
SONOS_DISCOVERY_MS, SONOS_SPOTIFY_SN. See the README.
`;

async function main(): Promise<void> {
  const cmd = process.argv[2];
  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    process.stdout.write(HELP);
    return;
  }
  if (cmd === "--version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (cmd === "rooms") {
    const rooms = await createHousehold(loadConfig()).rooms();
    for (const r of rooms) {
      const group = r.groupedWith.length ? `  (grouped with ${r.groupedWith.join(", ")})` : "";
      process.stdout.write(`${r.name}  ${r.host}  ${r.members.length} player(s)${group}\n`);
    }
    return;
  }
  if (cmd) {
    process.stderr.write(`Unknown command "${cmd}".\n\n${HELP}`);
    process.exit(2);
  }
  await createServer().connect(new StdioServerTransport());
  process.stderr.write(`[sonos-mcp] ${VERSION} running on stdio\n`);
}

main().catch((error) => {
  process.stderr.write(`[sonos-mcp] ${(error as Error)?.message ?? error}\n`);
  process.exit(1);
});
