/**
 * SSDP discovery: one M-SEARCH for Sonos players, sent from every IPv4 network interface (machines with
 * virtual adapters otherwise send it to the wrong network), answers collected for a short window. Only the
 * LOCATION header is used, and only when it points at a private-network address on the Sonos port.
 */
import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { speakerHostFromUrl } from "./net.js";

const SSDP_ADDR = "239.255.255.250";
const SSDP_PORT = 1900;
const SEARCH =
  "M-SEARCH * HTTP/1.1\r\n" +
  `HOST: ${SSDP_ADDR}:${SSDP_PORT}\r\n` +
  'MAN: "ssdp:discover"\r\n' +
  "MX: 1\r\n" +
  "ST: urn:schemas-upnp-org:device:ZonePlayer:1\r\n\r\n";

export type Discover = (timeoutMs: number) => Promise<string[]>;

/** Speaker host from one SSDP answer, or null. */
export function hostFromSsdpResponse(message: string): string | null {
  const m = /^location:\s*(\S+)/im.exec(message);
  return m ? speakerHostFromUrl(m[1]) : null;
}

function localAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) out.push(a.address);
  }
  return out.length ? out : ["0.0.0.0"];
}

export const ssdpDiscover: Discover = (timeoutMs) =>
  new Promise((resolve) => {
    const found = new Set<string>();
    const sockets = localAddresses().map((address) => {
      const s = createSocket({ type: "udp4", reuseAddr: true });
      s.on("error", () => s.close());
      s.on("message", (msg) => {
        const host = hostFromSsdpResponse(msg.toString("utf8"));
        if (host) found.add(host);
      });
      s.bind(0, address, () => {
        const buf = Buffer.from(SEARCH);
        s.send(buf, SSDP_PORT, SSDP_ADDR);
        setTimeout(() => s.send(buf, SSDP_PORT, SSDP_ADDR), 300);
      });
      return s;
    });
    setTimeout(() => {
      for (const s of sockets) {
        try {
          s.close();
        } catch {
          /* already closed */
        }
      }
      resolve([...found]);
    }, timeoutMs);
  });
