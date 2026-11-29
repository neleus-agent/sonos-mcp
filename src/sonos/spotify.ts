/**
 * Spotify content on Sonos. A speaker plays Spotify through its own linked Spotify account, so this needs
 * no Spotify credentials at all: we hand the speaker a Sonos URI plus a small DIDL-Lite description, and the
 * speaker fetches the music itself.
 *
 * The URI carries the household's Spotify service id (`sid`) and account serial (`sn`), which differ per
 * household and per linked account. We learn them from the household's own Sonos Favorites (any Spotify
 * favourite carries both, plus the account token Sonos expects in the description), and fall back to the
 * service list when there are none.
 */
import { attributes, tagText, xmlEscape, xmlUnescape } from "./soap.js";

export type SpotifyKind = "track" | "album" | "playlist";
export interface SpotifyRef {
  kind: SpotifyKind;
  id: string;
}

/** Accepts spotify:track:<id>, spotify:album:<id>, spotify:playlist:<id> and open.spotify.com links. */
export function parseSpotifyRef(input: string): SpotifyRef | null {
  const s = String(input ?? "").trim();
  let m = /^spotify:(track|album|playlist):([A-Za-z0-9]{22})$/.exec(s);
  if (!m) m = /^https:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(track|album|playlist)\/([A-Za-z0-9]{22})(?:[/?#].*)?$/.exec(s);
  return m ? { kind: m[1] as SpotifyKind, id: m[2] } : null;
}

export interface SpotifyAccount {
  /** Sonos music-service id of Spotify in this household. */
  sid: number;
  /** Account serial of the linked Spotify account. */
  sn: number;
  /** Account token Sonos expects in the description ("0" works for most single-account households). */
  token: string;
  source: "favorites" | "service-list";
}

/** Sonos service type for a service id, as used in the description: sid * 256 + 7. */
export const serviceType = (sid: number): number => sid * 256 + 7;

/**
 * Learn the Spotify account from a ContentDirectory Browse of FV:2 (Sonos Favorites). When favourites use
 * more than one linked account, the one used most often wins.
 */
export function accountFromFavorites(browseEnvelope: string): Omit<SpotifyAccount, "source"> | null {
  const didl = tagText(browseEnvelope, "Result") ?? "";
  const tally = new Map<string, { sid: number; sn: number; token: string; n: number }>();
  for (const item of didl.matchAll(/<item\b[\s\S]*?<\/item>/g)) {
    const res = xmlUnescape(/<res\b[^>]*>([^<]*)<\/res>/.exec(item[0])?.[1] ?? "");
    if (!/spotify%3a/i.test(res)) continue;
    const sid = Number(/[?&]sid=(\d+)/.exec(res)?.[1]);
    const sn = Number(/[?&]sn=(\d+)/.exec(res)?.[1]);
    if (!Number.isFinite(sid) || !Number.isFinite(sn)) continue;
    const meta = xmlUnescape(tagText(item[0], "resMD") ?? "");
    const token = /_X_#Svc\d+-([^-<]+)-Token/.exec(meta)?.[1] ?? "0";
    const key = `${sid}/${sn}/${token}`;
    const t = tally.get(key) ?? { sid, sn, token, n: 0 };
    t.n += 1;
    tally.set(key, t);
  }
  const best = [...tally.values()].sort((a, b) => b.n - a.n)[0];
  return best ? { sid: best.sid, sn: best.sn, token: best.token } : null;
}

/** Spotify's service id from MusicServices#ListAvailableServices, or null if Spotify is not offered. */
export function spotifySidFromServiceList(envelope: string): number | null {
  const list = tagText(envelope, "AvailableServiceDescriptorList") ?? "";
  for (const m of list.matchAll(/<Service\b([^>]*)>/g)) {
    const a = attributes(m[1]);
    if (a.Name === "Spotify" && a.Id) return Number(a.Id);
  }
  return null;
}

const KINDS: Record<SpotifyKind, { key: string; cls: string; flags: number; container: boolean }> = {
  track: { key: "00032020", cls: "object.item.audioItem.musicTrack", flags: 8232, container: false },
  album: { key: "1004206c", cls: "object.container.album.musicAlbum", flags: 108, container: true },
  playlist: { key: "1006206c", cls: "object.container.playlistContainer", flags: 8300, container: true },
};

/** The URI and description to enqueue a Spotify item on a speaker. */
export function spotifyEnqueue(ref: SpotifyRef, account: Omit<SpotifyAccount, "source">): { uri: string; metadata: string } {
  const k = KINDS[ref.kind];
  const encoded = encodeURIComponent(`spotify:${ref.kind}:${ref.id}`);
  const query = `?sid=${account.sid}&flags=${k.flags}&sn=${account.sn}`;
  const uri = k.container ? `x-rincon-cpcontainer:${k.key}${encoded}${query}` : `x-sonos-spotify:${encoded}${query}`;
  const st = serviceType(account.sid);
  const metadata =
    `<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" ` +
    `xmlns:r="urn:schemas-rinconnetworks-com:metadata-1-0/" xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/">` +
    `<item id="${xmlEscape(k.key + encoded)}" parentID="-1" restricted="true"><dc:title></dc:title>` +
    `<upnp:class>${k.cls}</upnp:class>` +
    `<desc id="cdudn" nameSpace="urn:schemas-rinconnetworks-com:metadata-1-0/">SA_RINCON${st}_X_#Svc${st}-${xmlEscape(account.token)}-Token</desc>` +
    `</item></DIDL-Lite>`;
  return { uri, metadata };
}
