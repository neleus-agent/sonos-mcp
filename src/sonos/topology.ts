/**
 * Rooms from the household topology (ZoneGroupTopology#GetZoneGroupState). A Sonos "room" is one visible
 * player; bonded speakers (stereo pairs, surrounds, subs) appear as invisible members of the same room and
 * are listed under it. Rooms that play together form a group with one coordinator, which owns the queue and
 * the transport: play, pause and skip go to the coordinator, volume goes to the room itself.
 */
import { attributes, elements, tagText } from "./soap.js";
import { speakerHostFromUrl } from "./net.js";

const MAX_ROOM_NAME = 64;

export interface Room {
  name: string;
  uuid: string;
  host: string;
  /** Every player that makes up this room (the visible one first), for line-in sources and diagnostics. */
  members: Array<{ uuid: string; host: string }>;
  coordinatorUuid: string;
  coordinatorHost: string;
  /** Names of the other rooms in the same group, if it is grouped. */
  groupedWith: string[];
}

interface RawMember {
  uuid: string;
  host: string | null;
  name: string;
  invisible: boolean;
  bridge: boolean;
}

/**
 * Parse a GetZoneGroupState response into rooms, sorted by name. `accept` decides which announced hosts
 * may be used (private-network addresses by default); a member whose host is refused is left out.
 */
export function parseTopology(envelope: string, accept?: (host: string) => boolean): Room[] {
  const state = tagText(envelope, "ZoneGroupState") ?? "";
  const rooms: Room[] = [];
  for (const g of elements(state, "ZoneGroup")) {
    const coordinatorUuid = attributes(g.attrs).Coordinator ?? "";
    const members: RawMember[] = [];
    for (const m of elements(g.inner, "ZoneGroupMember")) {
      const a = attributes(m.attrs);
      members.push({
        uuid: a.UUID ?? "",
        host: a.Location ? speakerHostFromUrl(a.Location, accept) : null,
        // Room names come from the network: keep them short so they cannot flood a model context.
        name: (a.ZoneName ?? "").slice(0, MAX_ROOM_NAME),
        invisible: a.Invisible === "1",
        bridge: a.IsZoneBridge === "1",
      });
    }
    const coordinator = members.find((m) => m.uuid === coordinatorUuid);
    if (!coordinator?.host) continue;
    const visible = members.filter((m) => !m.invisible && !m.bridge && m.host && m.name);
    for (const v of visible) {
      const bonded = members.filter((m) => m.name === v.name && m.host && !m.bridge);
      rooms.push({
        name: v.name,
        uuid: v.uuid,
        host: v.host as string,
        members: [v, ...bonded.filter((m) => m.uuid !== v.uuid)].map((m) => ({ uuid: m.uuid, host: m.host as string })),
        coordinatorUuid,
        coordinatorHost: coordinator.host,
        groupedWith: visible.filter((o) => o.name !== v.name).map((o) => o.name),
      });
    }
  }
  return rooms.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Resolve a free-text room name: an exact case-insensitive match wins, then a unique partial match. An
 * ambiguous or missing name throws, listing the rooms, so a tool never acts on a room nobody meant.
 */
export function resolveRoom(rooms: Room[], query: string): Room {
  const q = String(query ?? "").trim().toLowerCase();
  const list = rooms.map((r) => r.name).join(", ") || "(none found)";
  if (!q) throw new Error(`No room given. Rooms: ${list}.`);
  const exact = rooms.find((r) => r.name.toLowerCase() === q);
  if (exact) return exact;
  const partial = rooms.filter((r) => r.name.toLowerCase().includes(q));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) throw new Error(`"${query}" matches several rooms (${partial.map((r) => r.name).join(", ")}). Use the full name.`);
  throw new Error(`No room matching "${query}". Rooms: ${list}.`);
}
