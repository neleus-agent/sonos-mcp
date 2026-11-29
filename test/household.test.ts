import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { Household } from "../src/sonos/household.js";
import { tagText } from "../src/sonos/soap.js";
import { A, B, C, FAVORITES, NO_FAVORITES, SERVICE_LIST, SPOOF, TOPOLOGY, acceptTestNet, envelope, fakeSpeakers } from "./fixtures.js";

const ID = "0000000000000000000001";
const config = (env: Record<string, string> = {}) => loadConfig({ SONOS_HOSTS: A, ...env });
const noDiscovery = async () => [] as string[];

function household(opts: Parameters<typeof fakeSpeakers>[0] = {}, env: Record<string, string> = {}, discover = noDiscovery) {
  const speakers = fakeSpeakers({ ...opts, responses: { GetZoneGroupState: TOPOLOGY, Browse: FAVORITES, ...opts.responses } });
  const h = new Household(config(env), { fetch: speakers.fetch, discover, accept: acceptTestNet });
  return { h, calls: speakers.calls };
}

const arg = (body: string, name: string) => tagText(body, name);

describe("rooms and discovery", () => {
  it("reads rooms from a configured speaker without running discovery", async () => {
    let discovered = false;
    const { h } = household({}, {}, async () => ((discovered = true), []));
    expect((await h.rooms()).map((r) => r.name)).toEqual(["Kitchen", "Living Room", "Study"]);
    expect(discovered).toBe(false);
  });
  it("falls back to discovery when no configured speaker answers", async () => {
    const speakers = fakeSpeakers({ unreachable: [A], responses: { GetZoneGroupState: TOPOLOGY } });
    const h = new Household(config(), { fetch: speakers.fetch, discover: async () => [SPOOF, C], accept: acceptTestNet });
    expect((await h.rooms()).length).toBe(3);
    // the spoofed announcement was never contacted
    expect(speakers.calls.some((c) => c.host === SPOOF)).toBe(false);
    expect(speakers.calls.some((c) => c.host === C)).toBe(true);
  });
  it("says what to do when nothing is found", async () => {
    const speakers = fakeSpeakers({});
    const h = new Household(loadConfig({}), { fetch: speakers.fetch, discover: noDiscovery, accept: acceptTestNet });
    await expect(h.rooms()).rejects.toThrow(/SONOS_HOSTS/);
  });
});

describe("play_spotify", () => {
  it("inserts after the current track on the coordinator, seeks to it and plays", async () => {
    const { h, calls } = household({
      responses: {
        GetPositionInfo: envelope("GetPositionInfo", "<Track>4</Track>"),
        AddURIToQueue: envelope("AddURIToQueue", "<FirstTrackNumberEnqueued>5</FirstTrackNumberEnqueued>"),
      },
    });
    const r = await h.playSpotify("kitchen", `https://open.spotify.com/playlist/${ID}`);
    expect(r).toEqual({ room: "Kitchen", playing: `spotify:playlist:${ID}`, account: "favorites" });
    const transport = calls.filter((c) => c.action !== "GetZoneGroupState" && c.action !== "Browse");
    expect(transport.map((c) => c.action)).toEqual(["SetAVTransportURI", "GetPositionInfo", "AddURIToQueue", "Seek", "Play"]);
    expect(transport.every((c) => c.host === A)).toBe(true); // Kitchen is grouped under Living Room's coordinator
    expect(arg(transport[0].body, "CurrentURI")).toBe("x-rincon-queue:RINCON_AAA01400#0");
    const add = transport[2].body;
    expect(arg(add, "EnqueuedURI")).toBe(`x-rincon-cpcontainer:1006206cspotify%3Aplaylist%3A${ID}?sid=9&flags=8300&sn=2`);
    expect(arg(add, "DesiredFirstTrackNumberEnqueued")).toBe("5");
    expect(arg(transport[3].body, "Target")).toBe("5");
  });
  it("uses the service list and SONOS_SPOTIFY_SN when there are no favourites", async () => {
    const { h, calls } = household({ responses: { Browse: NO_FAVORITES, ListAvailableServices: SERVICE_LIST } }, { SONOS_SPOTIFY_SN: "7" });
    const r = await h.playSpotify("study", `spotify:track:${ID}`);
    expect(r.account).toBe("service-list");
    const add = calls.find((c) => c.action === "AddURIToQueue")!;
    expect(arg(add.body, "EnqueuedURI")).toBe(`x-sonos-spotify:spotify%3Atrack%3A${ID}?sid=9&flags=8232&sn=7`);
    expect(add.host).toBe(C);
  });
  it("rejects something that is not Spotify before touching any speaker", async () => {
    const { h, calls } = household();
    await expect(h.playSpotify("study", "http://203.0.113.5/stream.mp3")).rejects.toThrow(/not a Spotify/);
    expect(calls.length).toBe(0);
  });
});

describe("transport and volume", () => {
  it("caps volume at SONOS_MAX_VOLUME and sends it to the room itself", async () => {
    const { h, calls } = household({}, { SONOS_MAX_VOLUME: "40" });
    expect(await h.setVolume("kitchen", 90)).toEqual({ room: "Kitchen", volume: 40, capped: true });
    const set = calls.find((c) => c.action === "SetVolume")!;
    expect(set.host).toBe(B);
    expect(arg(set.body, "DesiredVolume")).toBe("40");
    expect(await h.setVolume("kitchen", 12.4)).toEqual({ room: "Kitchen", volume: 12, capped: false });
  });
  it("stops instead when the source cannot pause", async () => {
    const { h, calls } = household({ fault: { Pause: 701 } });
    await h.pause("study");
    expect(calls.map((c) => c.action)).toContain("Stop");
  });
  it("does not swallow other pause errors", async () => {
    const { h } = household({ fault: { Pause: 800 } });
    await expect(h.pause("study")).rejects.toThrow(/800/);
  });
  it("skips on the coordinator", async () => {
    const { h, calls } = household();
    await h.skip("kitchen", "previous");
    expect(calls.find((c) => c.action === "Previous")?.host).toBe(A);
  });
});

describe("line-in", () => {
  it("plays a room's own line-in by default", async () => {
    const { h, calls } = household();
    await h.playLineIn("study");
    expect(arg(calls.find((c) => c.action === "SetAVTransportURI")!.body, "CurrentURI")).toBe("x-rincon-stream:RINCON_CCC01400");
  });
  it("accepts a hidden bonded player as the source", async () => {
    const { h, calls } = household();
    const r = await h.playLineIn("study", "RINCON_AA201400");
    expect(r.source).toContain("Living Room");
    expect(arg(calls.find((c) => c.action === "SetAVTransportURI")!.body, "CurrentURI")).toBe("x-rincon-stream:RINCON_AA201400");
  });
});

describe("now_playing", () => {
  it("reports state, source and track, with metadata truncated", async () => {
    const meta = `<DIDL-Lite><item><dc:title>${"T".repeat(500)}</dc:title><dc:creator>Artist</dc:creator><upnp:album>Album</upnp:album></item></DIDL-Lite>`;
    const { h } = household({
      responses: {
        GetTransportInfo: envelope("GetTransportInfo", "<CurrentTransportState>PLAYING</CurrentTransportState>"),
        GetPositionInfo: envelope("GetPositionInfo", `<TrackDuration>0:03:00</TrackDuration><TrackMetaData>${meta.replace(/</g, "&lt;").replace(/>/g, "&gt;")}</TrackMetaData><RelTime>0:01:00</RelTime>`),
        GetMediaInfo: envelope("GetMediaInfo", "<CurrentURI>x-rincon-queue:RINCON_AAA01400#0</CurrentURI>"),
        GetVolume: envelope("GetVolume", "<CurrentVolume>22</CurrentVolume>"),
        GetMute: envelope("GetMute", "<CurrentMute>0</CurrentMute>"),
      },
    });
    const np = await h.nowPlaying("living");
    expect(np).toMatchObject({ room: "Living Room", state: "PLAYING", source: "queue", artist: "Artist", album: "Album", volume: 22, muted: false, duration: "0:03:00", position: "0:01:00" });
    expect(np.title?.length).toBe(200);
  });
});
