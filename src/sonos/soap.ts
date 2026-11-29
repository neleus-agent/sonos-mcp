/**
 * The UPnP/SOAP layer. Sonos speakers expose their control services on http://<speaker>:1400; every
 * action is one POST with a small XML envelope. No dependency: the few values we read are pulled out with
 * narrow patterns, never by evaluating the document.
 */
import { SONOS_PORT } from "./net.js";

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface Service {
  path: string;
  urn: string;
}

export const AV_TRANSPORT: Service = {
  path: "/MediaRenderer/AVTransport/Control",
  urn: "urn:schemas-upnp-org:service:AVTransport:1",
};
export const RENDERING_CONTROL: Service = {
  path: "/MediaRenderer/RenderingControl/Control",
  urn: "urn:schemas-upnp-org:service:RenderingControl:1",
};
export const ZONE_GROUP_TOPOLOGY: Service = {
  path: "/ZoneGroupTopology/Control",
  urn: "urn:schemas-upnp-org:service:ZoneGroupTopology:1",
};
export const CONTENT_DIRECTORY: Service = {
  path: "/MediaServer/ContentDirectory/Control",
  urn: "urn:schemas-upnp-org:service:ContentDirectory:1",
};
export const MUSIC_SERVICES: Service = {
  path: "/MusicServices/Control",
  urn: "urn:schemas-upnp-org:service:MusicServices:1",
};

/** Largest response we read from a speaker. The biggest real one (a long favourites list) is well under. */
const MAX_RESPONSE_CHARS = 4 * 1024 * 1024;

export function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

export function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

/** Text of the first <name>…</name> (namespace prefix allowed), unescaped once. */
export function tagText(xml: string, name: string): string | undefined {
  const re = new RegExp(`<(?:[\\w-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>`);
  const m = re.exec(xml);
  return m ? xmlUnescape(m[1]) : undefined;
}

/** Attributes of an XML start tag body (`a="1" b="2"`), unescaped. */
export function attributes(tagBody: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tagBody.matchAll(/([\w:-]+)="([^"]*)"/g)) out[m[1]] = xmlUnescape(m[2]);
  return out;
}

export class SonosError extends Error {
  constructor(
    message: string,
    readonly code: "UNREACHABLE" | "UPNP_ERROR" | "HTTP_ERROR" | "TOO_LARGE",
    readonly upnpCode?: number,
  ) {
    super(message);
    this.name = "SonosError";
  }
}

/** What some UPnP error codes mean on a Sonos speaker, for messages a person can act on. */
const UPNP_HINTS: Record<number, string> = {
  701: "that transition is not possible right now (for example pausing something that is already stopped)",
  711: "the requested track number does not exist in the queue",
  714: "the speaker does not support that content",
  800: "the speaker refused the command (it may be grouped, or the source does not allow it)",
  804: "the content could not be found or is not available on this account",
};

/** Call one SOAP action on a speaker and return the response envelope. */
export async function soapCall(
  fetchImpl: FetchLike,
  host: string,
  service: Service,
  action: string,
  args: Array<[string, string | number]>,
  timeoutMs: number,
): Promise<string> {
  const body =
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
    `<s:Body><u:${action} xmlns:u="${service.urn}">` +
    args.map(([k, v]) => `<${k}>${xmlEscape(String(v))}</${k}>`).join("") +
    `</u:${action}></s:Body></s:Envelope>`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Awaited<ReturnType<FetchLike>>;
  let text: string;
  try {
    res = await fetchImpl(`http://${host}:${SONOS_PORT}${service.path}`, {
      method: "POST",
      headers: { "Content-Type": 'text/xml; charset="utf-8"', SOAPACTION: `"${service.urn}#${action}"` },
      body,
      signal: controller.signal,
    });
    text = await res.text();
  } catch (e) {
    throw new SonosError(`Cannot reach the speaker at ${host}: ${(e as Error)?.message ?? e}`, "UNREACHABLE");
  } finally {
    clearTimeout(timer);
  }
  if (text.length > MAX_RESPONSE_CHARS) throw new SonosError(`Response from ${host} is too large`, "TOO_LARGE");
  if (!res.ok) {
    const code = Number(tagText(text, "errorCode"));
    if (Number.isFinite(code) && code > 0) {
      const hint = UPNP_HINTS[code] ? `: ${UPNP_HINTS[code]}` : "";
      throw new SonosError(`${action} failed with UPnP error ${code}${hint}`, "UPNP_ERROR", code);
    }
    throw new SonosError(`${action} failed with HTTP ${res.status}`, "HTTP_ERROR");
  }
  return text;
}
