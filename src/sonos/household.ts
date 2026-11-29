/**
 * One Sonos household: finds a speaker, reads the topology, and runs playback commands against the right
 * player (the group coordinator for transport, the room itself for volume).
 */
import type { Config } from "../config.js";
import type { Discover } from "./discovery.js";
import { isLanAddress } from "./net.js";
import {
  AV_TRANSPORT,
  CONTENT_DIRECTORY,
  MUSIC_SERVICES,
  RENDERING_CONTROL,
  ZONE_GROUP_TOPOLOGY,
  SonosError,
  soapCall,
  tagText,
  type FetchLike,
  type Service,
} from "./soap.js";
import { parseTopology, resolveRoom, type Room } from "./topology.js";
import {
  accountFromFavorites,
  parseSpotifyRef,
  spotifyEnqueue,
  spotifySidFromServiceList,
  type SpotifyAccount,
} from "./spotify.js";

export interface NowPlaying {
  room: string;
  groupedWith: string[];
  state: string;
  source: "queue" | "line-in" | "tv" | "stream" | "none" | "other";
  title?: string;
  artist?: string;
  album?: string;
  position?: string;
  duration?: string;
  volume?: number;
  muted?: boolean;
}

/** Metadata strings come from whatever is playing; keep them short so they cannot flood a model context. */
const short = (s: string | undefined): string | undefined => (s ? s.slice(0, 200) : undefined);

export interface HouseholdDeps {
  fetch: FetchLike;
  discover: Discover;
  /** Which announced hosts may be contacted. Defaults to private-network IPv4 addresses. */
  accept?: (host: string) => boolean;
}

export class Household {
  private readonly known: string[];
  private readonly accept: (host: string) => boolean;
  private account?: SpotifyAccount;

  constructor(
    private readonly config: Config,
    private readonly deps: HouseholdDeps,
  ) {
    this.known = [...config.hosts];
    const configured = new Set(config.hosts);
    const policy = deps.accept ?? isLanAddress;
    // A host the operator configured is trusted as given; anything announced on the network must pass the policy.
    this.accept = (h) => configured.has(h) || policy(h);
  }

  private call(host: string, service: Service, action: string, args: Array<[string, string | number]> = []) {
    return soapCall(this.deps.fetch, host, service, action, args, this.config.timeoutMs);
  }

  private remember(hosts: string[]): void {
    for (const h of hosts) if (!this.known.includes(h)) this.known.push(h);
  }

  /** All rooms. Tries known speakers first and only runs SSDP discovery when none answers. */
  async rooms(): Promise<Room[]> {
    const attempt = async (hosts: string[]): Promise<Room[] | null> => {
      for (const host of hosts) {
        try {
          const env = await this.call(host, ZONE_GROUP_TOPOLOGY, "GetZoneGroupState");
          const rooms = parseTopology(env, this.accept);
          if (rooms.length) {
            this.remember(rooms.map((r) => r.host));
            return rooms;
          }
        } catch {
          /* try the next one */
        }
      }
      return null;
    };
    const fromKnown = await attempt(this.known);
    if (fromKnown) return fromKnown;
    const found = (await this.deps.discover(this.config.discoveryMs)).filter((h) => this.accept(h));
    this.remember(found);
    const fromFound = await attempt(found);
    if (fromFound) return fromFound;
    throw new SonosError(
      "No Sonos speakers found. Check that this computer is on the same network as the speakers, or set SONOS_HOSTS to a speaker's IP address.",
      "UNREACHABLE",
    );
  }

  async room(query: string): Promise<Room> {
    return resolveRoom(await this.rooms(), query);
  }

  async nowPlaying(query: string): Promise<NowPlaying> {
    const room = await this.room(query);
    const c = room.coordinatorHost;
    const [transport, position, media, volume, mute] = await Promise.all([
      this.call(c, AV_TRANSPORT, "GetTransportInfo", [["InstanceID", 0]]),
      this.call(c, AV_TRANSPORT, "GetPositionInfo", [["InstanceID", 0]]),
      this.call(c, AV_TRANSPORT, "GetMediaInfo", [["InstanceID", 0]]),
      this.call(room.host, RENDERING_CONTROL, "GetVolume", [["InstanceID", 0], ["Channel", "Master"]]),
      this.call(room.host, RENDERING_CONTROL, "GetMute", [["InstanceID", 0], ["Channel", "Master"]]),
    ]);
    const uri = tagText(media, "CurrentURI") ?? "";
    const source: NowPlaying["source"] = !uri
      ? "none"
      : uri.startsWith("x-rincon-queue:")
        ? "queue"
        : uri.startsWith("x-rincon-stream:")
          ? "line-in"
          : uri.startsWith("x-sonos-htastream:")
            ? "tv"
            : /^(x-sonosapi-stream|x-sonosapi-radio|x-rincon-mp3radio|aac|hls|http)/.test(uri)
              ? "stream"
              : "other";
    const meta = tagText(position, "TrackMetaData") ?? "";
    const dur = tagText(position, "TrackDuration");
    return {
      room: room.name,
      groupedWith: room.groupedWith,
      state: tagText(transport, "CurrentTransportState") ?? "UNKNOWN",
      source,
      title: short(tagText(meta, "title") ?? tagText(meta, "streamContent")),
      artist: short(tagText(meta, "creator")),
      album: short(tagText(meta, "album")),
      position: tagText(position, "RelTime"),
      duration: dur && dur !== "NOT_IMPLEMENTED" && dur !== "0:00:00" ? dur : undefined,
      volume: Number(tagText(volume, "CurrentVolume")),
      muted: tagText(mute, "CurrentMute") === "1",
    };
  }

  /** The household's Spotify account, learned once from Sonos Favorites (or the service list). */
  async spotifyAccount(host: string): Promise<SpotifyAccount> {
    if (this.account) return this.account;
    let learned: Omit<SpotifyAccount, "source"> | null = null;
    try {
      const fav = await this.call(host, CONTENT_DIRECTORY, "Browse", [
        ["ObjectID", "FV:2"],
        ["BrowseFlag", "BrowseDirectChildren"],
        ["Filter", "*"],
        ["StartingIndex", 0],
        ["RequestedCount", 200],
        ["SortCriteria", ""],
      ]);
      learned = accountFromFavorites(fav);
    } catch {
      /* fall back to the service list */
    }
    let account: SpotifyAccount;
    if (learned) {
      account = { ...learned, source: "favorites" };
    } else {
      const sid = spotifySidFromServiceList(await this.call(host, MUSIC_SERVICES, "ListAvailableServices"));
      if (sid == null) throw new SonosError("Spotify is not available on this Sonos system.", "UPNP_ERROR");
      account = { sid, sn: 1, token: "0", source: "service-list" };
    }
    if (this.config.spotifySn != null) account = { ...account, sn: this.config.spotifySn };
    this.account = account;
    return account;
  }

  /** Play a Spotify track, album or playlist in a room now, keeping the rest of its queue. */
  async playSpotify(query: string, input: string): Promise<{ room: string; playing: string; account: string }> {
    const ref = parseSpotifyRef(input);
    if (!ref) {
      throw new Error(
        `"${input}" is not a Spotify track, album or playlist. Pass a spotify: URI or an open.spotify.com link.`,
      );
    }
    const room = await this.room(query);
    const c = room.coordinatorHost;
    const account = await this.spotifyAccount(c);
    const { uri, metadata } = spotifyEnqueue(ref, account);
    // Point the transport at the queue first, so the track number we read is a queue position.
    await this.call(c, AV_TRANSPORT, "SetAVTransportURI", [
      ["InstanceID", 0],
      ["CurrentURI", `x-rincon-queue:${room.coordinatorUuid}#0`],
      ["CurrentURIMetaData", ""],
    ]);
    const pos = await this.call(c, AV_TRANSPORT, "GetPositionInfo", [["InstanceID", 0]]);
    const current = Number(tagText(pos, "Track")) || 0;
    const added = await this.call(c, AV_TRANSPORT, "AddURIToQueue", [
      ["InstanceID", 0],
      ["EnqueuedURI", uri],
      ["EnqueuedURIMetaData", metadata],
      ["DesiredFirstTrackNumberEnqueued", current + 1],
      ["EnqueueAsNext", 1],
    ]);
    const first = Number(tagText(added, "FirstTrackNumberEnqueued")) || current + 1;
    await this.call(c, AV_TRANSPORT, "Seek", [["InstanceID", 0], ["Unit", "TRACK_NR"], ["Target", first]]);
    await this.call(c, AV_TRANSPORT, "Play", [["InstanceID", 0], ["Speed", 1]]);
    return { room: room.name, playing: `spotify:${ref.kind}:${ref.id}`, account: account.source };
  }

  async pause(query: string): Promise<{ room: string }> {
    const room = await this.room(query);
    try {
      await this.call(room.coordinatorHost, AV_TRANSPORT, "Pause", [["InstanceID", 0]]);
    } catch (e) {
      // Line-in and some radio streams cannot pause; stopping is the equivalent there.
      if (!(e instanceof SonosError && e.upnpCode === 701)) throw e;
      await this.call(room.coordinatorHost, AV_TRANSPORT, "Stop", [["InstanceID", 0]]);
    }
    return { room: room.name };
  }

  async resume(query: string): Promise<{ room: string }> {
    const room = await this.room(query);
    await this.call(room.coordinatorHost, AV_TRANSPORT, "Play", [["InstanceID", 0], ["Speed", 1]]);
    return { room: room.name };
  }

  async skip(query: string, direction: "next" | "previous"): Promise<{ room: string; direction: string }> {
    const room = await this.room(query);
    await this.call(room.coordinatorHost, AV_TRANSPORT, direction === "next" ? "Next" : "Previous", [["InstanceID", 0]]);
    return { room: room.name, direction };
  }

  async setVolume(query: string, level: number): Promise<{ room: string; volume: number; capped: boolean }> {
    const room = await this.room(query);
    const wanted = Math.round(Math.max(0, Math.min(100, level)));
    const volume = Math.min(wanted, this.config.maxVolume);
    await this.call(room.host, RENDERING_CONTROL, "SetVolume", [
      ["InstanceID", 0],
      ["Channel", "Master"],
      ["DesiredVolume", volume],
    ]);
    return { room: room.name, volume, capped: volume < wanted };
  }

  /**
   * Play a line-in. `source` is the room (or player uuid) whose line-in input to play; it defaults to the
   * room itself. In a bonded room the input may sit on a hidden member: pass that member's uuid.
   */
  async playLineIn(query: string, source?: string): Promise<{ room: string; source: string }> {
    const rooms = await this.rooms();
    const room = resolveRoom(rooms, query);
    let uuid = room.uuid;
    let label = room.name;
    if (source && source.trim()) {
      const s = source.trim();
      const member = rooms.flatMap((r) => r.members.map((m) => ({ ...m, room: r.name }))).find((m) => m.uuid === s);
      if (member) {
        uuid = member.uuid;
        label = `${member.room} (${member.uuid})`;
      } else {
        const src = resolveRoom(rooms, s);
        uuid = src.uuid;
        label = src.name;
      }
    }
    await this.call(room.coordinatorHost, AV_TRANSPORT, "SetAVTransportURI", [
      ["InstanceID", 0],
      ["CurrentURI", `x-rincon-stream:${uuid}`],
      ["CurrentURIMetaData", ""],
    ]);
    await this.call(room.coordinatorHost, AV_TRANSPORT, "Play", [["InstanceID", 0], ["Speed", 1]]);
    return { room: room.name, source: label };
  }
}
