/**
 * Runtime configuration, read from the environment. Every setting is optional: with none set, the server
 * finds the speakers itself (SSDP on the local network) and caps volume at a safe default.
 */

export interface Config {
  /** Speakers to try first, as host names or IPv4 addresses (port 1400 is implied). Skips discovery. */
  hosts: string[];
  /** Timeout for one request to a speaker, in ms. */
  timeoutMs: number;
  /** How long one SSDP discovery round listens for answers, in ms. */
  discoveryMs: number;
  /** Highest volume any tool may set (0-100). Requests above it are lowered to it. */
  maxVolume: number;
  /** Override the Spotify account serial (`sn`) Sonos uses, when automatic detection picks the wrong one. */
  spotifySn?: number;
}

const int = (v: string | undefined): number | undefined => {
  if (v == null || v.trim() === "") return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : undefined;
};

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

/** Strip a scheme, port and path off a configured host: "http://h:1400/x" -> "h". */
export function normaliseHost(raw: string): string {
  return raw
    .trim()
    .replace(/^[a-z]+:\/\//i, "")
    .replace(/\/.*$/, "")
    .replace(/:\d+$/, "")
    .toLowerCase();
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const hosts = (env.SONOS_HOSTS ?? "")
    .split(/[\s,;]+/)
    .map(normaliseHost)
    .filter(Boolean);
  return {
    hosts: [...new Set(hosts)],
    timeoutMs: clamp(int(env.SONOS_TIMEOUT_MS) ?? 5000, 500, 60000),
    discoveryMs: clamp(int(env.SONOS_DISCOVERY_MS) ?? 3000, 500, 30000),
    maxVolume: clamp(int(env.SONOS_MAX_VOLUME) ?? 80, 0, 100),
    spotifySn: int(env.SONOS_SPOTIFY_SN),
  };
}
