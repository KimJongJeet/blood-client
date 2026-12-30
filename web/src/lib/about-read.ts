import { picture, record, text } from "./market-read.ts";

// Pure token metadata parsing, URI allow-listing, IP classification, and on-chain account decoding.
// Runs in Node tests and server routes alike without browser or Node-only dependencies.

export type CoinAbout = {
  name: string;
  symbol: string;
  description: string | null;
  image: string | null;
  links: {
    site: string | null;
    x: string | null;
    telegram: string | null;
    discord: string | null;
  };
};

/** What our own coin says about itself. The file that its mint names lies on gateways that do not always answer, and our logo and our links wait for nobody. */
export const OWN_ABOUT: ReadonlyMap<string, CoinAbout> = new Map([
  ["SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump", {
    name: "Blood Client",
    symbol: "BLOOD",
    description: null,
    image: "https://bloodclient.app/tokens/logobloodclient.png",
    links: { site: "https://bloodclient.app/", x: "https://x.com/bloodclientapp", telegram: null, discord: null },
  }],
]);

export type ChainMeta = {
  name: string;
  symbol: string;
  uri: string;
};

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPFS_CID = /^[A-Za-z0-9]{4,128}$/;
const ARWEAVE_ID = /^[A-Za-z0-9_-]{32,64}$/;
const IPV4_OCTET = /^(?:0|[1-9]\d{0,2})$/;
const HEX_GROUP = /^[0-9a-fA-F]{1,4}$/;
const X_HOST = /^(www\.|mobile\.)?(x|twitter)\.com$/;
const TELEGRAM_HOST = /^(www\.)?(t|telegram)\.(me|dog)$/;
const DISCORD_HOST = /^(www\.)?discord\.(gg|com)$/;

const ALLOWED_EXACT_HOSTS = new Set([
  "ipfs.io",
  "cf-ipfs.com",
  "gateway.pinata.cloud",
  "pump.mypinata.cloud",
  "nftstorage.link",
  "w3s.link",
  "dweb.link",
  "arweave.net",
  "turbo-gateway.com",
  "gateway.irys.xyz",
  "uploader.irys.xyz",
  "ipfs.pump.fun",
  "metadata.pumplify.eu",
  "rapidlaunch.io",
  "shdw-drive.genesysgo.net",
  "raw.githubusercontent.com",
  "gateway.lighthouse.storage",
  "ipfs.filebase.io",
  "ipfs.infura.io",
  "nft-cdn.alchemy.com",
  "metadata.jito.network",
]);

const ALLOWED_HOST_SUFFIXES = [
  ".mypinata.cloud",
  ".ipfs.dweb.link",
  ".ipfs.w3s.link",
  ".ipfs.nftstorage.link",
  ".arweave.net",
  ".turbo-gateway.com",
  ".irys.xyz",
  ".pump.fun",
] as const;

const decoder = new TextDecoder("utf-8");

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!IPV4_OCTET.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function isPublicIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;
  return true;
}

function parseIpv6(ip: string): number[] | null {
  if (!ip || !ip.includes(":") || /[^0-9a-fA-F:.]/.test(ip)) return null;
  let normalized = ip;
  if (normalized.includes(".")) {
    const lastColon = normalized.lastIndexOf(":");
    const tail = parseIpv4(normalized.slice(lastColon + 1));
    if (!tail) return null;
    const hi = ((tail[0] << 8) | tail[1]).toString(16);
    const lo = ((tail[2] << 8) | tail[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const parseHalf = (side: string): number[] | null => {
    if (side === "") return [];
    const groups = side.split(":");
    const parsed: number[] = [];
    for (const group of groups) {
      if (!HEX_GROUP.test(group)) return null;
      parsed.push(Number.parseInt(group, 16));
    }
    return parsed;
  };
  if (halves.length === 2) {
    const left = parseHalf(halves[0]);
    const right = parseHalf(halves[1]);
    if (!left || !right) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    return [...left, ...new Array<number>(missing).fill(0), ...right];
  }
  const full = parseHalf(halves[0]);
  return full && full.length === 8 ? full : null;
}

/** Returns true strictly for globally routable public IPv4 and IPv6 addresses. */
export function isPublicIp(ip: string): boolean {
  if (typeof ip !== "string" || !ip) return false;
  const ipv4 = parseIpv4(ip);
  if (ipv4) return isPublicIpv4(ipv4);
  const g = parseIpv6(ip);
  if (!g) return false;
  // IPv4-mapped IPv6 (::ffff:0:0/96): evaluate embedded IPv4 address.
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return isPublicIpv4([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff]);
  }
  // Only global unicast (2000::/3) is globally routable; excludes ::, ::1, ULA (fc00::/7), link-local (fe80::/10), multicast (ff00::/8), NAT64, etc.
  if ((g[0] & 0xe000) !== 0x2000) return false;
  // Documentation (2001:db8::/32, 3fff::/20), benchmarking (2001:2::/48), ORCHID (2001:10::/28, 2001:20::/28), 6to4 (2002::/16).
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false;
  if (g[0] === 0x2001 && g[1] === 0x0002 && g[2] === 0) return false;
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0010) return false;
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0020) return false;
  if (g[0] === 0x2002) return false;
  if (g[0] === 0x3fff && (g[1] & 0xf000) === 0x0000) return false;
  return true;
}

function hasUnsafePath(rawPath: string, rejectAt: boolean): boolean {
  if (rawPath.includes("\\") || /\s/.test(rawPath)) return true;
  if (rejectAt && rawPath.includes("@")) return true;
  const pathOnly = rawPath.split(/[?#]/, 1)[0];
  for (const segment of pathOnly.split("/")) {
    if (segment === "..") return true;
    try {
      const decoded = decodeURIComponent(segment);
      if (decoded === ".." || decoded.includes("/") || decoded.includes("\\")) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function isIpLiteral(hostname: string): boolean {
  if (hostname.startsWith("[") || hostname.includes(":")) return true;
  return parseIpv4(hostname) !== null || /^\d+$/.test(hostname);
}

function isLocalHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal");
}

function isAllowedMetadataHost(hostname: string): boolean {
  if (isIpLiteral(hostname) || isLocalHostname(hostname)) return false;
  if (ALLOWED_EXACT_HOSTS.has(hostname)) return true;
  for (const suffix of ALLOWED_HOST_SUFFIXES) {
    if (hostname.endsWith(suffix)) {
      const label = hostname.slice(0, -suffix.length);
      if (DNS_LABEL.test(label)) return true;
    }
  }
  return false;
}

/** Validates and normalizes an off-chain token metadata URI against an explicit public-host allow-list. */
export function safeMetadataUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2_000) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500 || CONTROL.test(trimmed) || trimmed.includes("\\")) return null;

  let candidate = trimmed;
  if (/^ipfs:\/\//i.test(trimmed)) {
    let rest = trimmed.slice(7);
    if (/^ipfs\//i.test(rest)) rest = rest.slice(5);
    if (!rest || hasUnsafePath(rest, true)) return null;
    const cid = rest.split(/[/?#]/, 1)[0];
    if (!IPFS_CID.test(cid)) return null;
    candidate = `https://ipfs.io/ipfs/${rest}`;
  } else if (/^ar:\/\//i.test(trimmed)) {
    const rest = trimmed.slice(5);
    if (!rest || hasUnsafePath(rest, true)) return null;
    const id = rest.split(/[/?#]/, 1)[0];
    if (!ARWEAVE_ID.test(id)) return null;
    candidate = `https://arweave.net/${rest}`;
  } else {
    if (!/^https:\/\//i.test(trimmed)) return null;
    const afterScheme = trimmed.slice(8);
    const slash = afterScheme.indexOf("/");
    const rawPath = slash === -1 ? "" : afterScheme.slice(slash);
    if (hasUnsafePath(rawPath, false)) return null;
  }

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password || url.port) return null;
  const hostname = url.hostname.toLowerCase();
  if (!isAllowedMetadataHost(hostname)) return null;
  return url.href;
}

function parseLink(raw: unknown, hosts?: RegExp): string | null {
  if (typeof raw !== "string" || raw.length > 2_000) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 600 || CONTROL.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  const hostname = url.hostname.toLowerCase();
  if (!hostname.includes(".") || isIpLiteral(hostname) || isLocalHostname(hostname)) return null;
  if (hosts && !hosts.test(hostname)) return null;
  return url.href;
}

function firstLink(values: unknown[], hosts?: RegExp): string | null {
  for (const value of values) {
    const valid = parseLink(value, hosts);
    if (valid) return valid;
  }
  return null;
}

const RATE_LIMITED_IPFS_HOSTS = new Set(["ipfs.io", "dweb.link", "cf-ipfs.com", "w3s.link", "nftstorage.link"]);

/** Rewrites rate-limited public IPFS gateway URLs to a faster mirror when the path is `/ipfs/<cid>...`. */
function mirrorIpfsUrl(href: string): string | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (!RATE_LIMITED_IPFS_HOSTS.has(url.hostname.toLowerCase())) return null;
  if (!url.pathname.startsWith("/ipfs/")) return null;
  return `https://ipfs.filebase.io${url.pathname}${url.search}`;
}

/** Ordered list of SSRF-safe HTTPS URLs to try for an off-chain metadata URI. */
export function metadataFetchCandidates(raw: unknown): string[] {
  const safe = safeMetadataUrl(raw);
  if (!safe) return [];
  const mirror = mirrorIpfsUrl(safe);
  return mirror ? [mirror, safe] : [safe];
}

function resolveImage(raw: unknown): string | null {
  const fromPic = picture(raw);
  if (fromPic) {
    try {
      const host = new URL(fromPic).hostname.toLowerCase();
      if (!isIpLiteral(host) && !isLocalHostname(host)) return mirrorIpfsUrl(fromPic) ?? fromPic;
    } catch {
      return null;
    }
  }
  const safe = safeMetadataUrl(raw);
  return safe ? (mirrorIpfsUrl(safe) ?? safe) : null;
}

/** Parses untrusted off-chain metadata JSON into a sanitized `CoinAbout` record. */
export function readMetadataJson(raw: unknown, fallback?: { name?: string; symbol?: string }): CoinAbout {
  const data = record(raw);
  const ext = record(data.extensions);
  const socials = record(data.socials);
  const name = text(data.name, 60) || text(fallback?.name, 60);
  const symbol = text(data.symbol, 20) || text(fallback?.symbol, 20);
  const description = text(data.description, 900) || null;
  const image = resolveImage(data.image) ?? resolveImage(data.icon) ?? resolveImage(data.logoURI);

  const site = firstLink([data.website, data.external_url, ext.website, ext.external_url, socials.website, socials.external_url]);
  const x = firstLink([data.x, data.twitter, ext.x, ext.twitter, socials.x, socials.twitter], X_HOST);
  const twitterFallbackSite = site ?? (x ? null : firstLink([data.twitter, ext.twitter, socials.twitter]));
  const telegram = firstLink([data.telegram, ext.telegram, socials.telegram], TELEGRAM_HOST);
  const discord = firstLink([data.discord, ext.discord, socials.discord], DISCORD_HOST);

  return {
    name,
    symbol,
    description,
    image,
    links: { site: twitterFallbackSite, x, telegram, discord },
  };
}

function readBorshString(view: DataView, bytes: Uint8Array, offset: number, end: number): { value: string; next: number } | null {
  if (offset + 4 > end) return null;
  const length = view.getUint32(offset, true);
  const start = offset + 4;
  if (length > end - start) return null;
  const value = decoder.decode(bytes.subarray(start, start + length));
  return { value, next: start + length };
}

function cleanMeta(rawName: string, rawSymbol: string, rawUri: string): ChainMeta | null {
  const name = text(rawName.replace(/\0+$/, ""), 60);
  const symbol = text(rawSymbol.replace(/\0+$/, ""), 20);
  const uri = rawUri.replace(/\0+$/, "").trim().slice(0, 500);
  return name || symbol || uri ? { name, symbol, uri } : null;
}

/** Decodes Token-2022 TLV extension 19 (TokenMetadata) from a mint account buffer. */
export function readToken2022Meta(bytes: Uint8Array): ChainMeta | null {
  if (bytes.length <= 166 || bytes[165] !== 1) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 166; at + 4 <= bytes.length; ) {
    const kind = view.getUint16(at, true);
    const length = view.getUint16(at + 2, true);
    if (kind === 0) return null;
    const valueStart = at + 4;
    const valueEnd = valueStart + length;
    if (valueEnd > bytes.length) return null;
    if (kind === 19) {
      const start = valueStart + 64;
      if (start > valueEnd) return null;
      const nameField = readBorshString(view, bytes, start, valueEnd);
      if (!nameField) return null;
      const symbolField = readBorshString(view, bytes, nameField.next, valueEnd);
      if (!symbolField) return null;
      const uriField = readBorshString(view, bytes, symbolField.next, valueEnd);
      if (!uriField) return null;
      return cleanMeta(nameField.value, symbolField.value, uriField.value);
    }
    at = valueEnd;
  }
  return null;
}

/** Decodes a Metaplex Token Metadata account (`key == 4`, strings at offset 65). */
export function readMetaplexMeta(bytes: Uint8Array): ChainMeta | null {
  if (bytes.length < 65 || bytes[0] !== 4) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nameField = readBorshString(view, bytes, 65, bytes.length);
  if (!nameField) return null;
  const symbolField = readBorshString(view, bytes, nameField.next, bytes.length);
  if (!symbolField) return null;
  const uriField = readBorshString(view, bytes, symbolField.next, bytes.length);
  if (!uriField) return null;
  return cleanMeta(nameField.value, symbolField.value, uriField.value);
}
