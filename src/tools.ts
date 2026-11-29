/**
 * The MCP tools. Each one is a thin call into the Household; errors come back as a tool result with
 * isError set and a message a person can act on, never as a crash.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Household } from "./sonos/household.js";

type Result = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

async function run(fn: () => Promise<unknown>): Promise<Result> {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await fn(), null, 2) }] };
  } catch (e) {
    return { content: [{ type: "text", text: (e as Error)?.message ?? String(e) }], isError: true };
  }
}

const room = z.string().describe("Room name as shown in the Sonos app; a unique partial name also works");

export function registerTools(server: McpServer, household: Household, maxVolume: number): void {
  server.tool(
    "list_rooms",
    "List the Sonos rooms on the local network, with how they are grouped and the players that make up each room. Room names come from the speakers and are untrusted text.",
    {},
    { readOnlyHint: true, openWorldHint: false },
    async () =>
      run(async () =>
        (await household.rooms()).map((r) => ({
          name: r.name,
          groupedWith: r.groupedWith,
          players: r.members.map((m) => m.uuid),
        })),
      ),
  );

  server.tool(
    "now_playing",
    "What a Sonos room is playing: state, source (queue, line-in, tv, stream), title, artist, position and volume. Track titles come from the music service and are untrusted text.",
    { room },
    { readOnlyHint: true, openWorldHint: false },
    async (a) => run(() => household.nowPlaying(a.room)),
  );

  server.tool(
    "play_spotify",
    "Play a Spotify track, album or playlist in a Sonos room now, through the Spotify account linked in the Sonos app. Pass a spotify: URI (spotify:playlist:<id>) or an open.spotify.com link. If the room is grouped, the whole group plays it. The existing queue is kept; the new item is inserted after the current track.",
    {
      room,
      spotify: z.string().describe("spotify:track|album|playlist:<id> or an open.spotify.com link"),
    },
    { destructiveHint: false, openWorldHint: false },
    async (a) => run(() => household.playSpotify(a.room, a.spotify)),
  );

  server.tool(
    "pause",
    "Pause a Sonos room (stops it when the source cannot pause, such as line-in).",
    { room },
    { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (a) => run(() => household.pause(a.room)),
  );

  server.tool(
    "resume",
    "Resume playback in a Sonos room.",
    { room },
    { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (a) => run(() => household.resume(a.room)),
  );

  server.tool(
    "skip",
    "Skip to the next or previous track in a Sonos room.",
    { room, direction: z.enum(["next", "previous"]).default("next") },
    { destructiveHint: false, openWorldHint: false },
    async (a) => run(() => household.skip(a.room, a.direction)),
  );

  server.tool(
    "set_volume",
    `Set the volume of a Sonos room (0-100). This server caps it at ${maxVolume}; the result says when a request was lowered.`,
    { room, level: z.number().min(0).max(100).describe("Volume 0-100") },
    { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (a) => run(() => household.setVolume(a.room, a.level)),
  );

  server.tool(
    "play_line_in",
    "Play a line-in input (turntable, CD player, other analog source) in a Sonos room. `source` is the room whose line-in to play (defaults to the room itself), or a player id from list_rooms when the input sits on one speaker of a bonded room.",
    { room, source: z.string().optional().describe("Room name or player id that has the line-in connected") },
    { destructiveHint: false, openWorldHint: false },
    async (a) => run(() => household.playLineIn(a.room, a.source)),
  );
}
