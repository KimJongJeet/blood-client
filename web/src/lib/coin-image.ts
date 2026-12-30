import { PublicKey } from "@solana/web3.js";
import { isPublicIp } from "./about-read.ts";

// Pure Metaplex PDA derivation, SSRF-hardened image URL validation, the kinds of pictures and their size,
// and bounded LRU byte cache for `/api/coin-image/[mint]`.

export const METAPLEX_METADATA_PROGRAM_ID = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
/** How large the file of a stranger may be. What we hand out is drawn anew from it and small. */
export const COIN_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const COIN_IMAGE_CACHE_CONTROL = "public, max-age=86400, immutable";
export const COIN_IMAGE_TTL_MS = 24 * 60 * 60 * 1_000;

const METAPLEX_PUBKEY = new PublicKey(METAPLEX_METADATA_PROGRAM_ID);
const METADATA_SEED = new TextEncoder().encode("metadata");

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const IPFS_CID = /^[A-Za-z0-9]{4,128}$/;
const ARWEAVE_ID = /^[A-Za-z0-9_-]{32,64}$/;
const IPV4_RE = /^(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/;

const IPFS_MIRROR = "ipfs.filebase.io";
const RATE_LIMITED_IPFS_HOSTS = new Set([
  "ipfs.io",
  "dweb.link",
  "cf-ipfs.com",
  "w3s.link",
  "nftstorage.link",
]);

/** Derives the canonical Metaplex Token Metadata PDA for a Solana SPL mint address. */
export function deriveMetaplexMetadataPda(mint: string): string | null {
  try {
    const mintKey = new PublicKey(mint);
    const [pda] = PublicKey.findProgramAddressSync(
      [METADATA_SEED, METAPLEX_PUBKEY.toBytes(), mintKey.toBytes()],
      METAPLEX_PUBKEY,
    );
    return pda.toBase58();
  } catch {
    return null;
  }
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

function isDisallowedHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, "");
  if (!lower || !lower.includes(".")) return true;
  if (lower.startsWith("[") || lower.endsWith("]") || lower.includes(":")) return true;
  if (IPV4_RE.test(lower) || /^\d+$/.test(lower) || /^0x[0-9a-f]+$/i.test(lower)) return true;
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower.endsWith(".home.arpa")
  ) {
    return true;
  }
  return false;
}

/**
 * Validates an upstream token image or metadata URI strictly against SSRF:
 * - HTTPS-only (normalizes `ipfs://` and `ar://` schemes to public HTTPS gateways)
 * - No credentials, no custom ports, no IP literals, no localhost/private hostnames, no path traversal
 */
export function validateCoinImageUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2_000) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1_000 || CONTROL.test(trimmed) || trimmed.includes("\\")) {
    return null;
  }

  let candidate = trimmed;
  if (/^ipfs:\/\//i.test(trimmed)) {
    let rest = trimmed.slice(7);
    if (/^ipfs\//i.test(rest)) rest = rest.slice(5);
    if (!rest || hasUnsafePath(rest, true)) return null;
    const cid = rest.split(/[/?#]/, 1)[0];
    if (!IPFS_CID.test(cid)) return null;
    candidate = `https://${IPFS_MIRROR}/ipfs/${rest}`;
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
  if (isDisallowedHostname(hostname)) return null;

  // Rewrite heavily rate-limited public IPFS gateways to a fast mirror when path is `/ipfs/...`.
  if (RATE_LIMITED_IPFS_HOSTS.has(hostname) && url.pathname.startsWith("/ipfs/")) {
    return `https://${IPFS_MIRROR}${url.pathname}${url.search}`;
  }

  return url.href;
}

/** Where a file can be had, the best way first. One on IPFS has the same name everywhere, so our mirror has it too. */
export function waysTo(raw: unknown): string[] {
  const first = validateCoinImageUrl(raw);
  if (!first) return [];
  const { hostname, pathname, search } = new URL(first);
  // Some have the name of the file in front of their own.
  const [, cid] = /^([a-z0-9]{46,})\.ipfs\./.exec(hostname) ?? [];
  const path = cid ? `/ipfs/${cid}${pathname}`.replace(/\/$/, "") : pathname;
  const mirror = `https://${IPFS_MIRROR}${path}${search}`;
  return !path.startsWith("/ipfs/") || mirror === first ? [first] : [mirror, first];
}

/** An SVG, with what may stand before its first element. One that brings definitions of its own is none. */
const SVG = /^(?:\s|<\?xml[^>]*\?>|<!--[^]*?-->|<!doctype\s+svg[^>[]*>)*<svg[\s>/]/i;

/** What kind of picture these bytes are, whatever the place that they come from calls them, or null. */
export function pictureType(bytes: Uint8Array): string | null {
  const text = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (text(0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (text(0, 3) === "\xff\xd8\xff") return "image/jpeg";
  if (/^GIF8[79]a$/.test(text(0, 6))) return "image/gif";
  if (text(0, 4) === "RIFF" && text(8, 12) === "WEBP") return "image/webp";
  if (text(4, 8) === "ftyp" && text(8, 40).includes("avif")) return "image/avif";
  return SVG.test(new TextDecoder().decode(bytes.subarray(0, 4_096))) ? "image/svg+xml" : null;
}

/** Checks that every DNS-resolved address for an upstream fetch host is a globally routable public IP. */
export function allIpsPublic(addresses: readonly string[]): boolean {
  return addresses.length > 0 && addresses.every((addr) => isPublicIp(addr));
}

/** Extracts the first SSRF-safe image URL from an untrusted off-chain metadata JSON object. */
export function extractMetadataImageUrl(rawJson: unknown): string | null {
  if (typeof rawJson !== "object" || rawJson === null || Array.isArray(rawJson)) return null;
  const rec = rawJson as Record<string, unknown>;
  for (const field of [rec.image, rec.icon, rec.logoURI]) {
    const valid = validateCoinImageUrl(field);
    if (valid) return valid;
  }
  return null;
}

/** Streams up to `maxBytes` from a Fetch `Response`, aborting and returning `null` if exceeded. */
export async function readBoundedBytes(
  response: Response,
  maxBytes = COIN_IMAGE_MAX_BYTES,
): Promise<Uint8Array | null> {
  const lengthHeader = response.headers.get("content-length");
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel();
      return null;
    }
  }

  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    return buf.byteLength > 0 && buf.byteLength <= maxBytes ? buf : null;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (total === 0) return null;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export interface CachedCoinImage {
  bytes: Uint8Array;
  contentType: string;
  cachedAt: number;
}

/**
 * Bounded LRU byte cache with both entry-count and total-memory caps plus TTL expiration.
 * Guarantees each coin's image is fetched once and served directly from our own origin.
 */
export class BoundedImageLruCache {
  private readonly store = new Map<string, CachedCoinImage>();
  private totalBytes = 0;
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly ttlMs: number;

  constructor(opts?: { maxEntries?: number; maxTotalBytes?: number; ttlMs?: number }) {
    this.maxEntries = Math.max(1, opts?.maxEntries ?? 256);
    this.maxTotalBytes = Math.max(COIN_IMAGE_MAX_BYTES, opts?.maxTotalBytes ?? 32 * 1024 * 1024);
    this.ttlMs = Math.max(1_000, opts?.ttlMs ?? COIN_IMAGE_TTL_MS);
  }

  get(key: string, now = Date.now()): CachedCoinImage | null {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (now - entry.cachedAt > this.ttlMs) {
      this.delete(key);
      return null;
    }
    // Refresh recency for LRU ordering.
    this.store.delete(key);
    this.store.set(key, entry);
    return entry;
  }

  set(key: string, bytes: Uint8Array, contentType: string, now = Date.now()): void {
    if (bytes.byteLength === 0 || bytes.byteLength > this.maxTotalBytes) return;
    if (this.store.has(key)) this.delete(key);

    // Purge expired entries first.
    for (const [k, entry] of this.store) {
      if (now - entry.cachedAt > this.ttlMs) this.delete(k);
    }

    // Evict least-recently-used entries until both entry count and byte caps fit.
    while (
      this.store.size >= this.maxEntries ||
      this.totalBytes + bytes.byteLength > this.maxTotalBytes
    ) {
      const oldest = this.store.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }

    this.store.set(key, { bytes, contentType, cachedAt: now });
    this.totalBytes += bytes.byteLength;
  }

  delete(key: string): boolean {
    const existing = this.store.get(key);
    if (!existing) return false;
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes.byteLength);
    return this.store.delete(key);
  }

  get size(): number {
    return this.store.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  clear(): void {
    this.store.clear();
    this.totalBytes = 0;
  }
}
