/**
 * Test fixtures shaped like real speaker responses. Addresses are from the documentation ranges
 * (192.0.2.0/24 and 203.0.113.0/24), room names and ids are invented.
 */
import { xmlEscape } from "../src/sonos/soap.js";
import type { FetchLike } from "../src/sonos/soap.js";

export const A = "192.0.2.10"; // Living Room (visible)
export const A2 = "192.0.2.11"; // Living Room bonded partner (invisible)
export const B = "192.0.2.20"; // Kitchen, grouped with Living Room
export const C = "192.0.2.30"; // Study, its own group
export const SPOOF = "203.0.113.5"; // a member announced outside the accepted range

/** Accept only the 192.0.2.0/24 test network, standing in for the private-network policy. */
export const acceptTestNet = (h: string): boolean => h.startsWith("192.0.2.");

const member = (uuid: string, host: string, name: string, extra = ""): string =>
  `<ZoneGroupMember UUID="${uuid}" Location="http://${host}:1400/xml/device_description.xml" ZoneName="${name}" ${extra}/>`;

export const TOPOLOGY_STATE =
  `<ZoneGroupState><ZoneGroups>` +
  `<ZoneGroup Coordinator="RINCON_AAA01400" ID="RINCON_AAA01400:1">` +
  member("RINCON_AAA01400", A, "Living Room") +
  member("RINCON_AA201400", A2, "Living Room", 'Invisible="1"') +
  member("RINCON_BBB01400", B, "Kitchen") +
  `</ZoneGroup>` +
  `<ZoneGroup Coordinator="RINCON_CCC01400" ID="RINCON_CCC01400:2">` +
  member("RINCON_CCC01400", C, "Study") +
  `</ZoneGroup>` +
  `<ZoneGroup Coordinator="RINCON_DDD01400" ID="RINCON_DDD01400:3">` +
  member("RINCON_DDD01400", SPOOF, "Elsewhere") +
  `</ZoneGroup>` +
  `<ZoneGroup Coordinator="RINCON_EEE01400" ID="RINCON_EEE01400:4">` +
  member("RINCON_EEE01400", "192.0.2.40", "Boost", 'IsZoneBridge="1"') +
  `</ZoneGroup>` +
  `</ZoneGroups></ZoneGroupState>`;

export const envelope = (action: string, inner: string): string =>
  `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>` +
  `<u:${action}Response xmlns:u="urn:x">${inner}</u:${action}Response></s:Body></s:Envelope>`;

export const TOPOLOGY = envelope("GetZoneGroupState", `<ZoneGroupState>${xmlEscape(TOPOLOGY_STATE)}</ZoneGroupState>`);

const favItem = (res: string, token: string): string => {
  const inner =
    `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/"><item id="x"><upnp:class>object.container.playlistContainer</upnp:class>` +
    `<desc id="cdudn" nameSpace="urn:schemas-rinconnetworks-com:metadata-1-0/">SA_RINCON2311_X_#Svc2311-${token}-Token</desc></item></DIDL-Lite>`;
  return `<item id="FV:2/1" parentID="FV:2" restricted="false"><dc:title>Fav</dc:title><res protocolInfo="x">${xmlEscape(res)}</res><r:resMD>${xmlEscape(inner)}</r:resMD></item>`;
};

/** Favourites with three Spotify items on account 2 (token aaaa1111), one on account 3, and a radio station. */
export const FAVORITES_DIDL =
  `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/">` +
  favItem("x-rincon-cpcontainer:1006206cspotify%3Aplaylist%3A0000000000000000000001?sid=9&flags=8300&sn=2", "aaaa1111") +
  favItem("x-rincon-cpcontainer:1006206cspotify%3Aplaylist%3A0000000000000000000002?sid=9&flags=10348&sn=2", "aaaa1111") +
  favItem("x-rincon-cpcontainer:1006206cspotify%3Aplaylist%3A0000000000000000000003?sid=9&flags=8300&sn=3", "bbbb2222") +
  favItem("x-rincon-cpcontainer:1006206cspotify%3Aplaylist%3A0000000000000000000004?sid=9&flags=8300&sn=2", "aaaa1111") +
  favItem("x-sonosapi-stream:s1234?sid=333&flags=8292&sn=4", "cccc3333") +
  `</DIDL-Lite>`;

export const FAVORITES = envelope("Browse", `<Result>${xmlEscape(FAVORITES_DIDL)}</Result><NumberReturned>5</NumberReturned>`);
export const NO_FAVORITES = envelope("Browse", `<Result>${xmlEscape("<DIDL-Lite></DIDL-Lite>")}</Result>`);

export const SERVICE_LIST = envelope(
  "ListAvailableServices",
  `<AvailableServiceDescriptorList>${xmlEscape(
    '<Services><Service Id="303" Name="TuneIn" Version="1.1"></Service><Service Id="9" Name="Spotify" Version="1.1" Uri="https://example.invalid/smapi"></Service></Services>',
  )}</AvailableServiceDescriptorList>`,
);

export interface Call {
  host: string;
  action: string;
  body: string;
}

/**
 * A fake household. `responses` maps a SOAP action to a response envelope (or a function of the call);
 * unreachable hosts throw like a refused connection; a `fault` returns a UPnP error.
 */
export function fakeSpeakers(opts: {
  responses?: Record<string, string | ((c: Call) => string)>;
  unreachable?: string[];
  fault?: Record<string, number>;
}) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const host = new URL(url).hostname;
    const action = /#(\w+)"$/.exec(init.headers.SOAPACTION)?.[1] ?? "";
    const call = { host, action, body: init.body };
    calls.push(call);
    if (opts.unreachable?.includes(host)) throw new Error("connect ECONNREFUSED");
    const fault = opts.fault?.[action];
    if (fault) {
      const text = `<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>${fault}</errorCode></UPnPError></detail></s:Fault></s:Body></s:Envelope>`;
      return { ok: false, status: 500, text: async () => text };
    }
    const r = opts.responses?.[action];
    const text = typeof r === "function" ? r(call) : (r ?? envelope(action, ""));
    return { ok: true, status: 200, text: async () => text };
  };
  return { fetch, calls };
}
