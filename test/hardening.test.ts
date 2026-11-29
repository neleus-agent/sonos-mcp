/** Forged-speaker resistance: size caps while streaming, linear parsing, the default network policy. */
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { isLanAddress } from "../src/sonos/net.js";
import { Household } from "../src/sonos/household.js";
import { attributes, nextElement, readCapped, soapCall, tagText, xmlEscape, AV_TRANSPORT, type FetchLike } from "../src/sonos/soap.js";
import { parseTopology } from "../src/sonos/topology.js";
import { accountFromFavorites } from "../src/sonos/spotify.js";
import { envelope } from "./fixtures.js";

const ip = (...o: number[]): string => o.join(".");

/** A body stream that never ends on its own: 64 KB chunks forever. */
function endless(): ReadableStream<Uint8Array> {
  const chunk = new Uint8Array(64 * 1024).fill(120);
  return new ReadableStream({ pull: (c) => c.enqueue(chunk) });
}

describe("size cap", () => {
  it("stops reading a streamed body as soon as it passes the cap", async () => {
    await expect(readCapped({ ok: true, status: 200, body: endless(), text: async () => "" }, "h", 256 * 1024)).rejects.toMatchObject({
      code: "TOO_LARGE",
    });
  });
  it("refuses a declared Content-Length over the cap before reading", async () => {
    let read = false;
    const res = { ok: true, status: 200, headers: { get: () => "999999999" }, text: async () => ((read = true), "") };
    await expect(readCapped(res, "h")).rejects.toMatchObject({ code: "TOO_LARGE" });
    expect(read).toBe(false);
  });
  it("applies through soapCall, and an endless speaker is cut off", async () => {
    const fetch: FetchLike = async () => ({ ok: true, status: 200, body: endless(), text: async () => "" });
    await expect(soapCall(fetch, "h", AV_TRANSPORT, "Play", [], 5000)).rejects.toMatchObject({ code: "TOO_LARGE" });
  });
});

describe("linear parsing of hostile input", () => {
  const MB = 1024 * 1024;
  const time = (fn: () => unknown): number => {
    const t = performance.now();
    fn();
    return performance.now() - t;
  };
  it("unterminated opening tags do not stall the parsers", () => {
    const groups = "<ZoneGroup ".repeat(MB / 11);
    const members = `<ZoneGroupState><ZoneGroup Coordinator="x">${"<ZoneGroupMember ".repeat(MB / 17)}`;
    const items = `<Result>${xmlEscape("<item>".repeat(MB / 6))}</Result>`;
    const ms = time(() => {
      parseTopology(envelope("GetZoneGroupState", `<ZoneGroupState>${xmlEscape(groups)}</ZoneGroupState>`));
      parseTopology(envelope("GetZoneGroupState", `<ZoneGroupState>${xmlEscape(members)}</ZoneGroupState>`));
      accountFromFavorites(items);
      tagText("<title ".repeat(MB / 7), "title");
      attributes('a="'.repeat(MB / 3));
      attributes("a".repeat(MB));
    });
    expect(ms).toBeLessThan(2000);
  });
  it("still reads normal elements, attributes and self-closing tags", () => {
    expect(nextElement('<a x="1"/><a>two</a>', "a")).toMatchObject({ attrs: ' x="1"', inner: "" });
    expect(tagText("<u:R><dc:title>T &amp; U</dc:title></u:R>", "title")).toBe("T & U");
    expect(tagText("<r:resMD>m</r:resMD><res>r</res>", "res")).toBe("r");
    expect(attributes(' UUID="R_1" Location="http://x:1400/" Invisible="1"')).toEqual({ UUID: "R_1", Location: "http://x:1400/", Invisible: "1" });
  });
  it("caps room names from the network", () => {
    const lan = ip(192, 168, 1, 9);
    const state = `<ZoneGroups><ZoneGroup Coordinator="R1"><ZoneGroupMember UUID="R1" Location="http://${lan}:1400/x" ZoneName="${"N".repeat(5000)}"/></ZoneGroup></ZoneGroups>`;
    const rooms = parseTopology(envelope("GetZoneGroupState", `<ZoneGroupState>${xmlEscape(state)}</ZoneGroupState>`));
    expect(rooms[0].name.length).toBe(64);
  });
});

describe("default network policy", () => {
  it("never treats the cloud metadata address as a speaker", () => {
    expect(isLanAddress(ip(169, 254, 169, 254))).toBe(false);
    expect(isLanAddress(ip(169, 254, 1, 2))).toBe(true);
  });
  it("without an injected policy, uses private addresses, refuses others, and trusts SONOS_HOSTS as given", async () => {
    const lan = ip(192, 168, 1, 9);
    const state =
      `<ZoneGroups>` +
      `<ZoneGroup Coordinator="R1"><ZoneGroupMember UUID="R1" Location="http://${lan}:1400/x" ZoneName="Den"/></ZoneGroup>` +
      `<ZoneGroup Coordinator="R2"><ZoneGroupMember UUID="R2" Location="http://203.0.113.5:1400/x" ZoneName="Far"/></ZoneGroup>` +
      `<ZoneGroup Coordinator="R3"><ZoneGroupMember UUID="R3" Location="http://speaker.local:1400/x" ZoneName="Named"/></ZoneGroup>` +
      `</ZoneGroups>`;
    const hosts: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      hosts.push(new URL(url).hostname);
      const action = /#(\w+)"$/.exec(init.headers.SOAPACTION)?.[1] ?? "";
      const text = action === "GetZoneGroupState" ? envelope(action, `<ZoneGroupState>${xmlEscape(state)}</ZoneGroupState>`) : envelope(action, "");
      return { ok: true, status: 200, text: async () => text };
    };
    const h = new Household(loadConfig({ SONOS_HOSTS: "speaker.local" }), { fetch, discover: async () => [] });
    expect((await h.rooms()).map((r) => r.name)).toEqual(["Den", "Named"]);
    await h.pause("den");
    expect(hosts).not.toContain("203.0.113.5");
    expect(hosts).toContain(lan);
  });
});
