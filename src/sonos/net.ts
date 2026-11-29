/**
 * Which hosts the server will talk to. A discovered speaker announces its own address (SSDP LOCATION, or
 * the Location attribute in the group topology); anyone on the network can send such an announcement, so
 * an address we did not configure ourselves is only used when it is a private-network IPv4 address on the
 * Sonos control port. That keeps a spoofed announcement from turning the server into a request relay to
 * the internet or to other services on the machine.
 */

export const SONOS_PORT = 1400;

/** True for RFC 1918 and link-local IPv4 literals (10/8, 172.16/12, 192.168/16, 169.254/16 minus the metadata address). */
export function isLanAddress(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some((n) => n > 255)) return false;
  const [a, b, c, d] = o;
  if (a === 169 && b === 254 && c === 169 && d === 254) return false; // cloud metadata endpoint, never a speaker
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** Host of a speaker URL such as http://h:1400/xml/device_description.xml, or null if it is not one. */
export function speakerHostFromUrl(url: string, accept: (host: string) => boolean = isLanAddress): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" || Number(u.port) !== SONOS_PORT) return null;
  return accept(u.hostname) ? u.hostname : null;
}
