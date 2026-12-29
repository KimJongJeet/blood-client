# Blood RPC Global Anycast Edge (`edge/`)

Cloudflare Workers global anycast edge layer for **Blood RPC** (`https://rpc.bloodclient.app` and `wss://rpc.bloodclient.app/ws`), running across 330+ Cloudflare PoPs in front of the Amsterdam direct Rust origin (`https://node.bloodclient.app/state/rpc` and `https://node.bloodclient.app/state/ws`).

## Architecture

### Three-Tier Cache Hierarchy

1. **L1 — Isolate RAM (SWR + Singleflight)**
   - In-isolate bounded LRU `EdgeCache` (`maxEntries: 1024`, `maxBytes: 16 MiB`, `maxEntryBytes: 1 MiB`) keyed by normalized JSON-RPC method and canonically sorted params (`v1:<tier>:<method>:<fnv1a64>`), with client request `id` stripped before lookup and rewritten on every response.
   - **Singleflight coalescing:** Concurrent identical in-flight reads collapse into a single origin request; every caller receives its own original JSON-RPC `id`.
   - **Stale-While-Revalidate (SWR):** Entries past `freshUntil` and within `staleUntil` return immediately (`x-blood-edge-cache: STALE-L1`) while `ctx.waitUntil(...)` refreshes L1 and L2 in the background.
   - **Stale-On-Error resilience:** When origin returns `5xx` or throws while an `EXPIRED` entry within the `10 s` failover grace window (`staleUntil + 10_000 ms`) exists in L1, the worker serves the last good payload with `x-blood-edge-cache: STALE-ON-ERROR`.
2. **L2 — Cloudflare PoP Cache (`caches.default`)**
   - City-local shared cache across isolates in the same Cloudflare PoP (`x-blood-edge-cache: HIT-L2`). On an L2 hit, the worker promotes the entry into the isolate's L1 cache with remaining TTL so subsequent calls hit RAM directly.
3. **Origin — Amsterdam Direct Rust RPC**
   - `ORIGIN_URL = "https://node.bloodclient.app/state/rpc"` for JSON-RPC 2.0 `POST` (`/` , `/rpc`, `/state/rpc`) and cached `GET /` health/capability checks (`3 s` fresh / `10 s` SWR).
   - `ORIGIN_WS_URL = "https://node.bloodclient.app/state/ws"` for raw WebSocket upgrade passthrough.

### Caching Tiers & Safety Guards

| Tier | Fresh (`swrMs`) | SWR Stale (`staleMs`) | L2 PoP (`l2MaxAgeSec`) | Methods |
| --- | --- | --- | --- | --- |
| `slot-hot` | `300 ms` | `1,200 ms` | `1 s` | `getSlot`, `getBlockHeight`, `getLatestBlockhash`, `getHealth`, `getVersion`, `getEpochInfo`, `getRecentPrioritizationFees`, `getPriorityFeeEstimate`, `getTipAccounts`, `blood_getSchedule`, `blood_getPriorityFees`, `blood_getExplorerOverview`, `getIdentity`, `getMinimumBalanceForRentExemption`, `getFeeForMessage` |
| `account-read` | `350 ms` | `1,500 ms` | `1 s` | `getBalance`, `getAccountInfo`, `getMultipleAccounts`, `getTokenAccountsByOwner`, `getTokenSupply`, `getTokenAccountBalance`, `getTokenLargestAccounts`, `getSignaturesForAddress`, `getSignatureStatuses`, `getAsset`, `getAssetsByOwner`, `isBlockhashValid`, `blood_getFundingAncestry`, `blood_getTerminalSpoofs` |
| `immutable` | `60 s` | `300 s` | `86,400 s` (24 h) | `getBlock`, `getTransaction`, `getGenesisHash` |
| `bypass` | `0` | `0` | `0` | `sendTransaction`, `sendBundle`, `simulateTransaction`, `requestAirdrop`, `sendRawTransaction`, unknown methods, batches `> 10` items, mixed write batches, post-write bypass window |

Additional safety invariants:

- **Instant city-local `OPTIONS` preflight:** Returns `204 No Content` with `x-blood-edge-cache: PREFLIGHT` and zero origin calls.
- **Mixed batch safety:** A batch containing any write or non-cacheable method (e.g. `[getSlot, sendTransaction]`) forces `BYPASS`; pure read-only batches (e.g. `[getSlot, getHealth]`, up to 10 items) cache at the lowest tier in the batch.
- **Never-cache response guards:** JSON-RPC `{ error: ... }` responses, non-200 HTTP statuses, and `immutable` (`getTransaction` / `getBlock`) responses returning `{ result: null }` are never cached.
- **Payload safety:** Malformed JSON passes safely as `BYPASS` without throwing; request bodies larger than `1 MiB` (`1,048,576` bytes) are rejected immediately with `413 Payload Too Large`.

### Post-Write 2.5 s Consistency Bypass

1. On a successful write RPC (`200 OK` without a JSON-RPC `error`), the worker attaches `x-blood-write-ts: <epoch_ms>` and `Set-Cookie: blood_w=<epoch_ms>; Max-Age=3; Path=/; SameSite=None; Secure`.
2. Any `slot-hot` or `account-read` request arriving within `2,500 ms` carrying `Cookie: blood_w=<ts>`, `x-blood-after-write: <ts>`, `x-blood-bypass-cache: 1`, or `Cache-Control: no-cache` / `no-store` bypasses edge caches (`BYPASS`) and reads live from Amsterdam.
3. Once the `2,500 ms` window elapses, reads resume hitting the edge cache automatically.

### WebSocket Upgrade Passthrough

`GET /` or `GET /ws` with `Upgrade: websocket` forwards directly to `ORIGIN_WS_URL` (`https://node.bloodclient.app/state/ws`) without JSON parsing or response buffering.

## Telemetry Headers

| Header | Meaning |
| --- | --- |
| `x-blood-edge-cache` | `HIT-L1`, `STALE-L1`, `HIT-L2`, `MISS`, `BYPASS`, `STALE-ON-ERROR`, `PREFLIGHT` |
| `x-blood-edge-colo` | 3-letter Cloudflare PoP IATA code from `request.cf.colo` (`LOCAL` in tests) |
| `x-blood-edge-ms` | Total edge processing duration in milliseconds |
| `x-blood-origin-ms` | Upstream Amsterdam origin round-trip in milliseconds (`0.00` on cache hits) |
| `x-blood-latency-ms` | Origin node processing latency forwarded from Rust (`0.01` fallback on cache hits) |
| `x-blood-source` | Origin data source forwarded from the Amsterdam Rust node |
| `x-blood-rpc-calls` | Upstream RPC call counter forwarded from origin (`0` on cache hits) |
| `x-blood-write-ts` | Epoch millisecond timestamp emitted on successful write RPC calls |

## Cloudflare DNS & Zone Cutover

Keep `rpc.bloodclient.app` proxied through Cloudflare while keeping `node.bloodclient.app` DNS-only so the Worker connects directly to the Amsterdam origin without a proxy loop:

| Record | Type | Proxy Status | Purpose |
| --- | --- | --- | --- |
| `rpc.bloodclient.app` | `A` / `AAAA` / `CNAME` | **Proxied (Orange Cloud)** | Public global anycast edge routed to `blood-rpc-edge` (`rpc.bloodclient.app/*`) |
| `node.bloodclient.app` | `A` / `AAAA` | **DNS-Only (Grey Cloud)** | Amsterdam Caddy/Rust origin targeted by `ORIGIN_URL` and `ORIGIN_WS_URL` |

Once `bloodclient.app` DNS is active on Cloudflare, uncomment the `routes` block in `edge/wrangler.toml`, verify zone SSL/TLS is set to `Full (strict)` with **WebSockets** and **HTTP/3 (QUIC)** enabled, and deploy.

## Test & Deploy Commands

Requires Node.js 22.18+ / 26+ (native TypeScript execution for `node --test`).

```bash
# Run the full unit & integration test suite locally (no network or Cloudflare login required)
node --test edge/test/edge-worker.test.ts

# Run the pre-deploy gate, validate wrangler.toml, and print the Cloudflare cutover checklist
node scripts/deploy-edge.mjs --dry-run

# Authenticate Wrangler once (interactive login or CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID)
npx --prefix edge wrangler login

# Run pre-deploy tests, deploy via npx wrangler deploy, and probe https://rpc.bloodclient.app
node scripts/deploy-edge.mjs

# Run pre-deploy tests and live-probe https://rpc.bloodclient.app without redeploying
node scripts/deploy-edge.mjs --verify-only
```
