import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadConfig, normaliseHost } from "../src/config.js";
import { isLanAddress, speakerHostFromUrl } from "../src/sonos/net.js";
import { hostFromSsdpResponse } from "../src/sonos/discovery.js";
import { soapCall, SonosError, tagText, xmlEscape, xmlUnescape, AV_TRANSPORT } from "../src/sonos/soap.js";
import { parseTopology, resolveRoom } from "../src/sonos/topology.js";
import {
  accountFromFavorites,
  parseSpotifyRef,
  serviceType,
  spotifyEnqueue,
  spotifySidFromServiceList,
} from "../src/sonos/spotify.js";
import { VERSION } from "../src/version.js";
import { A, A2, B, C, FAVORITES, NO_FAVORITES, SERVICE_LIST, TOPOLOGY, acceptTestNet, fakeSpeakers } from "./fixtures.js";

/** Build an address from octets, so no private address literal appears in the repository. */
const ip = (...o: number[]): string => o.join(".");
const ID = "0000000000000000000001";

describe("config", () => {
  it("has safe defaults with nothing set", () => {
    expect(loadConfig({})).toEqual({ hosts: [], timeoutMs: 5000, discoveryMs: 3000, maxVolume: 80, spotifySn: undefined });
  });
  it("normalises configured hosts and clamps numbers", () => {
    const c = loadConfig({ SONOS_HOSTS: `http://${A}:1400/x, ${B};${B}  speaker.local`, SONOS_MAX_VOLUME: "250", SONOS_TIMEOUT_MS: "1" });
    expect(c.hosts).toEqual([A, B, "speaker.local"]);
    expect(c.maxVolume).toBe(100);
    expect(c.timeoutMs).toBe(500);
    expect(normaliseHost(" HTTP://Speaker.Local:1400 ")).toBe("speaker.local");
  });
});

describe("network policy", () => {
  it("accepts private and link-local IPv4 only", () => {
    for (const h of [ip(10, 1, 2, 3), ip(172, 16, 0, 1), ip(172, 31, 255, 255), ip(192, 168, 1, 9), ip(169, 254, 3, 4)]) {
      expect(isLanAddress(h), h).toBe(true);
    }
    for (const h of [ip(172, 32, 0, 1), ip(8, 8, 8, 8), "127.0.0.1", "203.0.113.5", "example.com", ip(10, 0, 0, 300), "::1"]) {
      expect(isLanAddress(h), h).toBe(false);
    }
  });
  it("only takes http URLs on the Sonos port", () => {
    const lan = ip(192, 168, 1, 9);
    expect(speakerHostFromUrl(`http://${lan}:1400/xml/device_description.xml`)).toBe(lan);
    expect(speakerHostFromUrl(`http://${lan}:8080/`)).toBeNull();
    expect(speakerHostFromUrl(`https://${lan}:1400/`)).toBeNull();
    expect(speakerHostFromUrl("http://203.0.113.5:1400/")).toBeNull();
    expect(speakerHostFromUrl("not a url")).toBeNull();
  });
  it("reads the speaker host from an SSDP answer and refuses a spoofed public one", () => {
    const lan = ip(192, 168, 1, 9);
    expect(hostFromSsdpResponse(`HTTP/1.1 200 OK\r\nLOCATION: http://${lan}:1400/xml/device_description.xml\r\n`)).toBe(lan);
    expect(hostFromSsdpResponse("HTTP/1.1 200 OK\r\nLocation: http://203.0.113.5:1400/x\r\n")).toBeNull();
    expect(hostFromSsdpResponse("HTTP/1.1 200 OK\r\n")).toBeNull();
  });
});

describe("soap", () => {
  it("escapes and unescapes XML", () => {
    const s = `a&b<c>"d"'e'`;
    expect(xmlUnescape(xmlEscape(s))).toBe(s);
    expect(xmlUnescape("&amp;lt;")).toBe("&lt;");
    expect(tagText("<u:X><CurrentVolume>12</CurrentVolume></u:X>", "CurrentVolume")).toBe("12");
    expect(tagText("<dc:title>Hi &amp; bye</dc:title>", "title")).toBe("Hi & bye");
  });
  it("sends a well-formed request with escaped arguments", async () => {
    const { fetch, calls } = fakeSpeakers({});
    await soapCall(fetch, A, AV_TRANSPORT, "SetAVTransportURI", [["CurrentURI", "a&b<c>"]], 1000);
    expect(calls[0].host).toBe(A);
    expect(calls[0].body).toContain("<CurrentURI>a&amp;b&lt;c&gt;</CurrentURI>");
    expect(calls[0].body).toContain('xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"');
  });
  it("turns a UPnP fault into a readable error", async () => {
    const { fetch } = fakeSpeakers({ fault: { Pause: 701 } });
    const err = await soapCall(fetch, A, AV_TRANSPORT, "Pause", [], 1000).catch((e) => e);
    expect(err).toBeInstanceOf(SonosError);
    expect(err.upnpCode).toBe(701);
    expect(err.message).toMatch(/not possible right now/);
  });
  it("reports an unreachable speaker", async () => {
    const { fetch } = fakeSpeakers({ unreachable: [A] });
    await expect(soapCall(fetch, A, AV_TRANSPORT, "Play", [], 1000)).rejects.toMatchObject({ code: "UNREACHABLE" });
  });
  it("refuses an oversized response", async () => {
    const big = "x".repeat(4 * 1024 * 1024 + 1);
    const { fetch } = fakeSpeakers({ responses: { Play: big } });
    await expect(soapCall(fetch, A, AV_TRANSPORT, "Play", [], 1000)).rejects.toMatchObject({ code: "TOO_LARGE" });
  });
});

describe("topology", () => {
  const rooms = parseTopology(TOPOLOGY, acceptTestNet);
  it("lists visible rooms only, with bonded players under their room", () => {
    expect(rooms.map((r) => r.name)).toEqual(["Kitchen", "Living Room", "Study"]);
    const living = rooms.find((r) => r.name === "Living Room")!;
    expect(living.members.map((m) => m.host)).toEqual([A, A2]);
    expect(living.groupedWith).toEqual(["Kitchen"]);
  });
  it("routes a grouped room's transport to its coordinator", () => {
    const kitchen = rooms.find((r) => r.name === "Kitchen")!;
    expect(kitchen.host).toBe(B);
    expect(kitchen.coordinatorHost).toBe(A);
    expect(rooms.find((r) => r.name === "Study")!.coordinatorHost).toBe(C);
  });
  it("drops a group whose announced address is outside the policy", () => {
    expect(rooms.some((r) => r.name === "Elsewhere")).toBe(false);
  });
  it("resolves exact, unique partial, and refuses ambiguous or unknown names", () => {
    expect(resolveRoom(rooms, "kitchen").name).toBe("Kitchen");
    expect(resolveRoom(rooms, "stu").name).toBe("Study");
    expect(() => resolveRoom(rooms, "i")).toThrow(/several rooms/);
    expect(() => resolveRoom(rooms, "garage")).toThrow(/Kitchen, Living Room, Study/);
    expect(() => resolveRoom(rooms, " ")).toThrow(/No room given/);
  });
});

describe("spotify", () => {
  it("parses URIs and links, and rejects anything else", () => {
    expect(parseSpotifyRef(`spotify:playlist:${ID}`)).toEqual({ kind: "playlist", id: ID });
    expect(parseSpotifyRef(`https://open.spotify.com/intl-nl/album/${ID}?si=abc`)).toEqual({ kind: "album", id: ID });
    expect(parseSpotifyRef(`https://open.spotify.com/track/${ID}`)).toEqual({ kind: "track", id: ID });
    expect(parseSpotifyRef("bohemian rhapsody")).toBeNull();
    expect(parseSpotifyRef(`spotify:artist:${ID}`)).toBeNull();
    expect(parseSpotifyRef(`https://evil.example/playlist/${ID}`)).toBeNull();
    expect(parseSpotifyRef(`spotify:track:${ID}&x=1`)).toBeNull();
  });
  it("learns the most-used Spotify account from favourites", () => {
    expect(accountFromFavorites(FAVORITES)).toEqual({ sid: 9, sn: 2, token: "aaaa1111" });
    expect(accountFromFavorites(NO_FAVORITES)).toBeNull();
  });
  it("finds Spotify's service id in the service list", () => {
    expect(spotifySidFromServiceList(SERVICE_LIST)).toBe(9);
    expect(serviceType(9)).toBe(2311);
  });
  it("builds the enqueue URI and description", () => {
    const acct = { sid: 9, sn: 2, token: "aaaa1111" };
    const pl = spotifyEnqueue({ kind: "playlist", id: ID }, acct);
    expect(pl.uri).toBe(`x-rincon-cpcontainer:1006206cspotify%3Aplaylist%3A${ID}?sid=9&flags=8300&sn=2`);
    expect(pl.metadata).toContain("object.container.playlistContainer");
    expect(pl.metadata).toContain("SA_RINCON2311_X_#Svc2311-aaaa1111-Token");
    const tr = spotifyEnqueue({ kind: "track", id: ID }, acct);
    expect(tr.uri).toBe(`x-sonos-spotify:spotify%3Atrack%3A${ID}?sid=9&flags=8232&sn=2`);
  });
});

describe("package", () => {
  it("VERSION matches package.json", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(VERSION).toBe(pkg.version);
    expect(pkg.name).toBe("@neleus/sonos-mcp");
    expect(pkg.license).toBe("MIT");
  });
});
