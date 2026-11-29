/**
 * The UPnP/SOAP layer. Sonos speakers expose their control services on http://<speaker>:1400; every
 * action is one POST with a small XML envelope. No dependency: the few values we read are pulled out by
 * linear scanning, never by evaluating the document. Responses come from the network and may be forged,
 * so reading is size-capped while streaming, and no parser here can be driven into super-linear work.
 */
import { SONOS_PORT } from "./net.js";

export interface FetchResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<FetchResponse>;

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

/** Largest response we accept from a speaker, in bytes. A long favourites list is a few hundred KB at most. */
export const MAX_RESPONSE_BYTES = 1024 * 1024;

export function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

export function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d{1,7});/g, (m, d: string) => (Number(d) <= 0x10ffff ? String.fromCodePoint(Number(d)) : m))
    .replace(/&#x([0-9a-f]{1,6});/gi, (m, h: string) => (Number.parseInt(h, 16) <= 0x10ffff ? String.fromCodePoint(Number.parseInt(h, 16)) : m))
    .replace(/&amp;/g, "&");
}

export interface XmlElement {
  /** Raw text between the tag name and the closing `>` of the start tag. */
  attrs: string;
  /** Raw content between the start and end tag ("" for a self-closing tag). */
  inner: string;
  /** Index just past the element. */
  end: number;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The next <name …>…</name> or <name …/> at or after `from` (a namespace prefix is allowed), or null when
 * there is none or it is unterminated. Each call scans forward once, so a whole document is read in
 * linear time however it is crafted. Elements of the same name are assumed not to nest (true for every
 * Sonos response we read).
 */
export function nextElement(xml: string, name: string, from = 0): XmlElement | null {
  const n = escapeRe(name);
  const open = new RegExp(`<(?:[\\w-]+:)?${n}(?=[\\s/>])`, "g");
  open.lastIndex = from;
  const m = open.exec(xml);
  if (!m) return null;
  const gt = xml.indexOf(">", m.index + m[0].length);
  if (gt < 0) return null;
  const attrs = xml.slice(m.index + m[0].length, gt);
  if (attrs.endsWith("/")) return { attrs: attrs.slice(0, -1), inner: "", end: gt + 1 };
  const close = new RegExp(`</(?:[\\w-]+:)?${n}>`, "g");
  close.lastIndex = gt + 1;
  const c = close.exec(xml);
  if (!c) return null;
  return { attrs, inner: xml.slice(gt + 1, c.index), end: c.index + c[0].length };
}

/** Every <name> element in document order (stops at the first unterminated one). */
export function* elements(xml: string, name: string): Generator<XmlElement> {
  let from = 0;
  for (;;) {
    const e = nextElement(xml, name, from);
    if (!e) return;
    yield e;
    from = e.end;
  }
}

/** Text of the first <name>…</name> (namespace prefix allowed), unescaped once. */
export function tagText(xml: string, name: string): string | undefined {
  const e = nextElement(xml, name);
  return e ? xmlUnescape(e.inner) : undefined;
}

/** Attributes of a start tag body (`a="1" b="2"`), unescaped. Linear: never rescans a stretch it has read. */
export function attributes(tagBody: string): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  const len = tagBody.length;
  while (i < len) {
    const c = tagBody.charCodeAt(i);
    const isName = (ch: number) =>
      (ch >= 48 && ch <= 58) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 45;
    if (!isName(c)) {
      i++;
      continue;
    }
    let j = i;
    while (j < len && isName(tagBody.charCodeAt(j))) j++;
    const key = tagBody.slice(i, j);
    if (tagBody[j] === "=" && tagBody[j + 1] === '"') {
      const close = tagBody.indexOf('"', j + 2);
      if (close < 0) break;
      out[key] = xmlUnescape(tagBody.slice(j + 2, close));
      i = close + 1;
    } else {
      i = j;
    }
  }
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

/** Read a response body, refusing it as soon as it passes the cap (never after buffering it whole). */
export async function readCapped(res: FetchResponse, host: string, max = MAX_RESPONSE_BYTES): Promise<string> {
  const tooLarge = () => new SonosError(`Response from ${host} is larger than ${max} bytes`, "TOO_LARGE");
  const declared = Number(res.headers?.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > max) throw tooLarge();
  if (!res.body) {
    const text = await res.text();
    if (text.length > max) throw tooLarge();
    return text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    out += decoder.decode(value, { stream: true });
  }
  return out + decoder.decode();
}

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
  let res: FetchResponse;
  let text: string;
  try {
    res = await fetchImpl(`http://${host}:${SONOS_PORT}${service.path}`, {
      method: "POST",
      headers: { "Content-Type": 'text/xml; charset="utf-8"', SOAPACTION: `"${service.urn}#${action}"` },
      body,
      signal: controller.signal,
    });
    // The timeout covers the body too: a speaker that trickles bytes is cut off like one that never answers.
    text = await readCapped(res, host);
  } catch (e) {
    if (e instanceof SonosError) throw e;
    throw new SonosError(`Cannot reach the speaker at ${host}: ${(e as Error)?.message ?? e}`, "UNREACHABLE");
  } finally {
    clearTimeout(timer);
  }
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
