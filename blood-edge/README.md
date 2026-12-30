# `blood-edge` — Standalone Rust Push-Edge & Regional Write-Relay

`blood-edge` is the ultra-low-latency regional RPC POP server for **Blood Client**. Each regional VPS runs a single static Rust binary behind Caddy (TLS 1.3 + HTTP/3 0-RTT + WebSockets), maintaining a persistent push-mirror to the Amsterdam bare-metal origin (`node.bloodclient.app`) and racing writes directly against the nearest Jito Block Engine alongside Amsterdam's Prophet/QUIC leader relay.

---

## Architecture

```text
  Traders / Browsers / Trading Bots (4-18 ms local RTT)
    │  HTTP/3 0-RTT (GET /v1/*, GET /rpc?m=...)
    │  POST /  (Content-Type: text/plain -> zero CORS preflight!)
    │  WSS /ws (bloodStateSubscribe + multiplexed JSON-RPC)
    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Regional Caddy v2  (:443 TCP+UDP, HTTP/1.1 + H2 + H3 0-RTT, zstd/gzip)  │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ 127.0.0.1:8095 (pooled keepalive)
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ blood-edge (Rust / Axum / Tokio — lock-free in-RAM state)               │
│                                                                         │
│  ┌────────────────────────────────────┐  ┌───────────────────────────┐  │
│  │ Push-Mirror RAM State              │  │ Regional Write-Relay      │  │
│  │  • Global tip snapshot (ArcSwap)   │  │  • sendTransaction /      │  │
│  │    slot, blockHeight, blockhash,   │  │    sendBundle             │  │
│  │    fees, schedule -> PUSH-HIT      │  │  • Races local Jito BE vs │  │
│  │  • Hot-account mirror (LRU + TTL)  │  │    Amsterdam Prophet/QUIC │  │
│  │    on-demand accountSubscribe ->   │  │  • Per-endpoint 429       │  │
│  │    PUSH-MIRROR-HIT                 │  │    cooldown guard         │  │
│  │  • 2.5s post-write bypass guard    │  │  • Emits X-Blood-Write-Ts │  │
│  │    (blood_w cookie / header)       │  │    + Set-Cookie: blood_w= │  │
│  └─────────────────▲──────────────────┘  └───────┬─────────────┬─────┘  │
└────────────────────┼─────────────────────────────┼─────────────┼────────┘
                     │ 1 persistent WS             │             │
                     │ bloodStateSubscribe +       │             │
                     │ dynamic accountSubscribe    │             │
                     │                             ▼             ▼
         ┌───────────┴───────────────┐   ┌───────────────┐  ┌────────────┐
         │ Amsterdam Bare-Metal      │   │ Nearest Jito  │  │ Amsterdam  │
         │ Origin (blood-state)      │   │ Block Engine  │  │ Prophet /  │
         │ node.bloodclient.app      │◄──┤ (FRA/AMS/NY/  │  │ Direct     │
         │ HTTP/2 fallback + WS push │   │  TYO)         │  │ QUIC Relay │
         └───────────────────────────┘   └───────────────┘  └────────────┘
```

---

## Zero-Miss Push-Mirror

Traditional pull-through edge caches suffer a cross-region origin miss every 400 ms whenever Solana advances a slot or blockhash. `blood-edge` eliminates the cold-miss loop with four layered mechanics:

1. **Global Tip Push (`PUSH-HIT`):** On boot, `blood-edge` opens a single persistent upstream WebSocket to `ORIGIN_WS_URL`, sends `bloodStateSubscribe`, and receives live `bloodStateNotification` pushes on every slot/blockhash/fee update. Requests for `getSlot`, `getBlockHeight`, `getLatestBlockhash`, `getPriorityFeeEstimate`, `blood_getLive`, `GET /v1/slot`, `GET /v1/blockhash`, `GET /v1/fees`, `GET /v1/schedule`, `GET /v1/live`, and `GET /rpc?m=...` are served straight from RAM with zero origin HTTP calls (`X-Blood-Origin-Ms: 0.00`, `X-Blood-Rpc-Calls: 0`).
2. **Zero-Copy JSON-RPC `id` Splicing & Zero CORS Preflight:** `POST /` and `POST /rpc` accept both `application/json` and `text/plain` (so browser `fetch()` skips `OPTIONS` preflight completely) and splice each caller's exact JSON-RPC `id` (number, string, or `null`) directly onto the cached payload.
3. **Dynamic Hot-Account Mirror (`PUSH-MIRROR-HIT`):** On the first `getBalance` or `getAccountInfo` miss for a pubkey, `blood-edge` fetches the value from Amsterdam and asynchronously sends `accountSubscribe` over the persistent upstream WS. Subsequent pushes (`accountNotification`) keep that account hot in a bounded LRU (`HOT_ACCOUNT_MAX`, `HOT_ACCOUNT_TTL_SECS`), turning repeat wallet/pool reads into local RAM hits with zero origin traffic.
4. **Read-Your-Own-Writes Consistency (`BYPASS-WRITE`) & Stale Resilience (`ORIGIN-FALLBACK`):**
   - Every successful `sendTransaction` or `sendBundle` stamps `X-Blood-Write-Ts: <epoch_ms>` and `Set-Cookie: blood_w=<epoch_ms>; Max-Age=4; Path=/; SameSite=None; Secure`. Any follow-up read arriving within `POST_WRITE_BYPASS_MS` carrying either `Cookie: blood_w=<ts>` or `x-blood-after-write: <ts>` bypasses RAM (`X-Blood-Edge-Cache: BYPASS-WRITE`) and reads straight from Amsterdam.
   - If the upstream WS disconnects or the snapshot exceeds `STALE_MAX_AGE_MS`, reads automatically fall back to the warm HTTP/2 origin pool (`X-Blood-Edge-Cache: ORIGIN-FALLBACK`) instead of serving stale slots.

---

## Regional Jito / Prophet Write-Racing

Write methods (`sendTransaction`, `sendBundle`) never wait serially on a single upstream path. `blood-edge` races the nearest regional Jito Block Engine(s) concurrently against Amsterdam's Prophet/QUIC origin relay and returns the first valid `200 OK` response (`X-Blood-Edge-Cache: RELAY-WRITE`):

| Edge POP | Colo | Primary Local Jito Racer | Secondary Jito Racer | Origin Racer | Typical `X-Blood-Relay-Winner` |
| --- | --- | --- | --- | --- | --- |
| **Istanbul, TR** | `IST` | `frankfurt.mainnet.block-engine.jito.wtf` | `amsterdam.mainnet.block-engine.jito.wtf` | `node.bloodclient.app` (Prophet/QUIC) | `local-jito:frankfurt` or `origin-prophet` |
| **Amsterdam, NL** | `AMS` | `frankfurt.mainnet.block-engine.jito.wtf` | `amsterdam.mainnet.block-engine.jito.wtf` | `node.bloodclient.app` (Prophet/QUIC) | `local-jito:frankfurt` or `origin-prophet` |
| **New York / Newark, US** | `EWR` | `ny.mainnet.block-engine.jito.wtf` | `slc.mainnet.block-engine.jito.wtf` | `node.bloodclient.app` (Prophet/QUIC) | `local-jito:ny` or `origin-prophet` |
| **Singapore, SG** | `SIN` | `tokyo.mainnet.block-engine.jito.wtf` | `singapore.mainnet.block-engine.jito.wtf` | `node.bloodclient.app` (Prophet/QUIC) | `local-jito:tokyo` or `origin-prophet` |

- **Automatic HTTP `429` Cooldown:** When a local Jito endpoint responds with HTTP `429` (or JSON-RPC `-32097`), `blood-edge` immediately marks that endpoint in cooldown so subsequent writes skip it until recovery, while the concurrent `origin-prophet` leg completes the current transaction seamlessly.

---

## HTTP & WebSocket Endpoints

| Route | Method | Behavior |
| --- | --- | --- |
| `/`, `/rpc` | `POST` | Solana JSON-RPC 2.0 (`application/json` or zero-preflight `text/plain`), batch-safe, exact `id` splicing |
| `/rpc?m=<method>` | `GET` | HTTP/3 0-RTT read-only RPC shortcut (returns `405 Method Not Allowed` for write methods like `sendTransaction`) |
| `/v1/slot`, `/v1/blockhash`, `/v1/fees`, `/v1/schedule`, `/v1/live` | `GET` | Compact JSON endpoints served straight from push-mirrored RAM (`PUSH-HIT`) |
| `/v1/overview`, `/v1/tx/:sig`, `/v1/block/:slot` | `GET` | Warm HTTP/2 origin passthrough for explorer overview and immutable transaction/block lookups |
| `/ws` | `GET` (WS) | Downstream WebSocket serving local `bloodStateSubscribe` pushes and local multiplexed reads (`getSlot`, etc.) |
| `/edge/health` | `GET` | POP health probe (`colo`, `wsConnected`, `fresh`, `slot`, `hotAgeMs`, `mirroredAccounts`, `relay`) used by Bunny DNS monitors |
| `/edge/metrics` | `GET` | Full lock-free operational telemetry (`pushHits`, `mirrorHits`, `edgeHitRatio`, `currentSlot`, `relay` stats) |

### Diagnostic Response Headers

| Header | Values / Meaning |
| --- | --- |
| `X-Blood-Edge-Colo` | POP identifier (e.g. `IST`, `EWR`, `SIN`, `LOCAL`) |
| `X-Blood-Edge-Cache` | `PUSH-HIT` \| `PUSH-MIRROR-HIT` \| `BYPASS-WRITE` \| `ORIGIN-FALLBACK` \| `RELAY-WRITE` |
| `X-Blood-Edge-Ms` | Total edge processing time in milliseconds |
| `X-Blood-Origin-Ms` | Origin round-trip in milliseconds (`0.00` on RAM hits) |
| `X-Blood-Source` | `blood-edge` on local edge responses |
| `X-Blood-Rpc-Calls` | External third-party RPC call count (`0`) |
| `X-Blood-Write-Ts` | Epoch millisecond timestamp emitted on write responses (`sendTransaction`, `sendBundle`) |
| `Set-Cookie` | `blood_w=<epoch_ms>; Max-Age=4; Path=/; SameSite=None; Secure` on writes |
| `X-Blood-Relay-Winner` | Winning write leg (`local-jito:...` or `origin-prophet`) |

---

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `EDGE_HOST` | `127.0.0.1` | Bind address for the HTTP/WS listener (keep on loopback behind Caddy) |
| `EDGE_PORT` | `8095` | TCP listen port |
| `EDGE_COLO` | `IST` | 3-letter POP IATA code reported in `X-Blood-Edge-Colo` and `/edge/health` |
| `ORIGIN_HTTP_URL` | `https://node.bloodclient.app/state/rpc` | Amsterdam origin JSON-RPC endpoint for fallback reads and origin write-racing |
| `ORIGIN_REST_BASE` | `https://node.bloodclient.app/state` | Amsterdam origin REST base URL for `/v1/*` fallback |
| `ORIGIN_WS_URL` | `wss://node.bloodclient.app/state/ws` | Amsterdam origin WebSocket endpoint for `bloodStateSubscribe` and `accountSubscribe` |
| `RELAY_JITO_URL` | *(colo-matched)* | Optional primary regional Jito Block Engine base URL (auto-selected from `EDGE_COLO` if unset) |
| `RELAY_JITO_SECONDARY_URL` | *(colo-matched)* | Optional secondary regional Jito Block Engine base URL |
| `RELAY_JITO_AUTH` | *(unset)* | Optional Jito UUID sent as `x-jito-auth` |
| `RELAY_SEND_KEY` | *(unset)* | Optional `X-Send-Key` / `X-Blood-Send-Key` header forwarded to Amsterdam origin write endpoints |
| `POST_WRITE_BYPASS_MS` | `2500` | Read-your-own-writes bypass window in milliseconds after `sendTransaction` / `sendBundle` |
| `HOT_ACCOUNT_TTL_SECS` | `300` | Idle TTL in seconds for dynamically mirrored `accountSubscribe` entries |
| `HOT_ACCOUNT_MAX` | `8192` | Maximum concurrent hot accounts held in the dynamic mirror |
| `STALE_MAX_AGE_MS` | `3000` | Maximum push snapshot age in milliseconds before transparently falling back to origin |
| `ORIGIN_TIMEOUT_MS` | `8000` | Upstream HTTP request timeout to Amsterdam origin in milliseconds |
| `RELAY_TIMEOUT_MS` | `1800` | Per-attempt write-relay timeout to regional Jito / origin in milliseconds |
| `CLIENT_RPS` | `50` | Questions per second for one client address, in a batch each counts, and every 32 KB of an answer as one more (`0` counts nobody) |
| `CLIENT_BURST` | `100` | Questions one client may ask at once |
| `CLIENT_SOCKETS` | `10` | Open WebSockets for one client |
| `RUST_LOG` | `info` | `tracing-subscriber` log filter (e.g. `info,blood_edge=debug`) |

---

## Local Development & Testing

```bash
# Run unit and end-to-end integration tests (spins up local mock Amsterdam + mock Jito)
cargo test --manifest-path blood-edge/Cargo.toml

# Run locally against Amsterdam origin on http://127.0.0.1:8095
EDGE_COLO=LOCAL \
ORIGIN_HTTP_URL=https://node.bloodclient.app/state/rpc \
ORIGIN_REST_BASE=https://node.bloodclient.app/state \
ORIGIN_WS_URL=wss://node.bloodclient.app/state/ws \
cargo run --release --manifest-path blood-edge/Cargo.toml

# Quick local smoke checks
curl -sS http://127.0.0.1:8095/edge/health
curl -sS -i http://127.0.0.1:8095/v1/slot
curl -sS -i -X POST http://127.0.0.1:8095/ \
  -H 'Content-Type: text/plain' \
  --data '{"jsonrpc":"2.0","id":"dev-1","method":"getSlot","params":[]}'
```

---

## 1-Command VPS Deployment (Ubuntu 22.04 / 24.04)

Run the idempotent installer from the repository root on any fresh regional Ubuntu VPS. It tunes Linux BBR/fq/`initcwnd 32`/`initrwnd 32`/UDP buffers, installs Rust and Caddy if missing, builds `blood-edge --release` (`-C target-cpu=native`), creates the unprivileged `bloodedge` user, installs the hardened systemd unit and HTTP/3 Caddyfile, validates Caddy, starts both services, and prints the live `/edge/health` check:

```bash
sudo EDGE_COLO=IST \
  EDGE_DOMAIN=rpc.bloodclient.app \
  ORIGIN_HTTP_URL=https://node.bloodclient.app/state/rpc \
  ORIGIN_REST_BASE=https://node.bloodclient.app/state \
  ORIGIN_WS_URL=wss://node.bloodclient.app/state/ws \
  ./deploy/edge/install-blood-edge.sh
```

For multi-region GeoDNS setup, HTTP `/edge/health` failover monitoring, and multi-POP TLS certificate management on Bunny DNS, see [deploy/edge/bunny-geodns-setup.md](../deploy/edge/bunny-geodns-setup.md).
