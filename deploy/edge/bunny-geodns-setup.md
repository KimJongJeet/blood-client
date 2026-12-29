# Bunny DNS Geo-Routing Setup for Blood Edge (`rpc.bloodclient.app`)

Operational guide for running **Blood Edge** (`blood-edge`) across regional VPS Points of Presence (POPs) behind **Bunny DNS** (`$1/mo`) with health-checked automatic failover to the Amsterdam bare-metal origin (`node.bloodclient.app`).

> **Note on IP addresses:** All IPv4 addresses in this document are RFC 5737 documentation placeholders (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`). Substitute your real VPS and origin IPs only in the Bunny DNS dashboard — never commit production IPs to the repository.

---

## Why Regional Push-Edge + GeoDNS

Routing Solana traders through generic free/pro anycast CDNs introduces two structural latency penalties:

1. **ISP trombone routing (especially in Turkey):** Turkish residential and mobile ISPs (notably Superonline) frequently route Cloudflare Free/Pro anycast prefixes out through Frankfurt or Amsterdam (`50–70 ms` RTT) even when a local POP exists. A regional Istanbul VPS with direct **Radore (`AS42926`)** domestic peering terminates TLS 1.3 and HTTP/3 0-RTT locally in **`4–18 ms`**.
2. **Pull-cache cold misses on 400 ms slots:** A pull-through cache still pays a cross-continent miss on every new slot or blockhash. `blood-edge` maintains a single persistent upstream WebSocket (`bloodStateSubscribe`) to Amsterdam and serves hot reads (`getSlot`, `getLatestBlockhash`, `getBlockHeight`, `getPriorityFeeEstimate`, `blood_getLive`, `/v1/*`) directly from local RAM (`X-Blood-Edge-Cache: PUSH-HIT`, `X-Blood-Origin-Ms: 0.00`).

---

## Multi-Region POP Topology

| Region / POP | Colo Code | Peering / Host Notes | Est. Monthly Cost | Target Client RTT | Regional Jito Racer | Documentation IP (RFC 5737) |
| --- | --- | --- | --- | --- | --- | --- |
| **Istanbul, TR** | `IST` | Radore (`AS42926`) peering; bypasses Superonline Europe trombone | `$6–$8/mo` | `4–18 ms` (Turkey) | Frankfurt -> Amsterdam | `203.0.113.10` |
| **Amsterdam, NL (Origin)** | `AMS` | Direct bare-metal `blood-state` (`node.bloodclient.app`) + default failover | Existing origin | `3–15 ms` (EU) | Amsterdam -> Frankfurt | `198.51.100.20` |
| **New York / Newark, US** | `EWR` | US East VPS (1–2 vCPU, 1–2 GB RAM, BBR + HTTP/3) | `$4–$5/mo` | `4–15 ms` (US East) | New York -> Amsterdam | `192.0.2.30` |
| **Singapore, SG** | `SIN` | APAC VPS (1–2 vCPU, 1–2 GB RAM, BBR + HTTP/3) | `$4–$5/mo` | `4–15 ms` (APAC) | Tokyo -> Amsterdam | `203.0.113.40` |

### Hostname Split (Zero Proxy Loops)

Keep public edge traffic and origin upstream traffic on separate hostnames:

| Hostname | Routing Mode | Target | Purpose |
| --- | --- | --- | --- |
| `node.bloodclient.app` | **Static `A` record** (no GeoDNS) | `198.51.100.20` (Amsterdam Origin) | Direct upstream `ORIGIN_HTTP_URL` and `ORIGIN_WS_URL` for every `blood-edge` POP |
| `rpc.bloodclient.app` | **Bunny DNS Smart Geo-Routing** | Nearest healthy POP -> fallback to `198.51.100.20` | Public Solana JSON-RPC 2.0, `/v1/*`, `/rpc`, and `/ws` endpoint |

Never point `ORIGIN_HTTP_URL` or `ORIGIN_WS_URL` at `rpc.bloodclient.app`; always target `node.bloodclient.app`.

---

## Step-by-Step Bunny DNS Setup

### 1. Provision Each Regional Edge VPS

On each regional Ubuntu 22.04/24.04 VPS (`IST`, `EWR`, `SIN`), clone the repository and run the idempotent installer:

```bash
# Example: Istanbul POP (Radore AS42926)
sudo EDGE_COLO=IST \
  EDGE_DOMAIN=rpc.bloodclient.app \
  ORIGIN_HTTP_URL=https://node.bloodclient.app/state/rpc \
  ORIGIN_REST_BASE=https://node.bloodclient.app/state \
  ORIGIN_WS_URL=wss://node.bloodclient.app/state/ws \
  RELAY_JITO_URL=https://frankfurt.mainnet.block-engine.jito.wtf \
  RELAY_JITO_SECONDARY_URL=https://amsterdam.mainnet.block-engine.jito.wtf \
  ./deploy/edge/install-blood-edge.sh
```

Verify each node locally before adding it to GeoDNS:

```bash
curl -sS http://127.0.0.1:8095/edge/health
```

Expected healthy response includes `"ok": true`, `"wsConnected": true`, `"colo": "IST"`, `"fresh": true`, and a live `"slot"` (detailed counters live at `/edge/metrics`).

### 2. Handle Shared TLS Certificates Across GeoDNS POPs

Because multiple POPs answer for the same hostname (`rpc.bloodclient.app`), standard HTTP-01 ACME validation hits whichever POP Bunny DNS returns to Let's Encrypt's validators. Avoid intermittent renewal failures using one of these two clean patterns:

- **Recommended (DNS-01 per POP):** Build Caddy with `caddy-dns/bunny` (`xcaddy build --with github.com/caddy-dns/bunny`) and configure `tls { dns bunny {env.BUNNY_API_KEY} }` so every POP renews `rpc.bloodclient.app` independently without HTTP-01 routing dependencies.
- **Alternative (Centralized TLS sync):** Renew the cert on Amsterdam Origin via DNS-01 (or HTTP-01 before GeoDNS cutover) and sync the cert/key pair via `rsync`/Ansible to each POP's Caddy TLS block (`tls /etc/caddy/certs/rpc.crt /etc/caddy/certs/rpc.key`), followed by `systemctl reload caddy`.

### 3. Create the Bunny DNS Zone (`$1/mo`)

1. Open the Bunny.net dashboard -> **DNS** -> **Add DNS Zone**.
2. Add `bloodclient.app` (or delegate only the `rpc.bloodclient.app` sub-zone via `NS` records from your apex DNS provider if apex stays elsewhere).
3. Add the static Amsterdam origin record first:
   - **Type:** `A`
   - **Name:** `node` (`node.bloodclient.app`)
   - **Value:** `198.51.100.20`
   - **TTL:** `300` seconds
   - **Monitor:** None (static origin address)

### 4. Add Geo-Routed `A` Records for `rpc.bloodclient.app`

Enable **Accelerated / Smart Geo-Routing** (Latency + Geolocation routing) on `rpc.bloodclient.app` with a **`60s` TTL** so health-check failover converges quickly:

| Record Name | Type | IPv4 (RFC 5737) | TTL | Geolocation / Routing Scope | Role |
| --- | --- | --- | --- | --- | --- |
| `rpc` | `A` | `198.51.100.20` | `60s` | **Default / Europe** (global fallback) | Amsterdam Origin (`AMS`) — serves EU & catches any POP failover |
| `rpc` | `A` | `203.0.113.10` | `60s` | **Turkey (`TR`)** (+ optional `CY`, `GE`, `AZ`, `BG`, `GR`) | Istanbul Push-Edge (`IST`) |
| `rpc` | `A` | `192.0.2.30` | `60s` | **North America** (`US`, `CA`, `MX`) | New York / Newark Push-Edge (`EWR`) |
| `rpc` | `A` | `203.0.113.40` | `60s` | **Asia & Oceania** (`SG`, `JP`, `KR`, `AU`, `IN`, etc.) | Singapore Push-Edge (`SIN`) |

> **Tip:** If you prefer pure latency-based routing instead of explicit country lists, set Bunny DNS Smart Routing mode to **Latency** with coordinates for each POP (`IST`, `AMS`, `EWR`, `SIN`) and keep `198.51.100.20` as the fallback record. For Turkey specifically, an explicit `TR -> 203.0.113.10` rule guarantees Superonline/TurkTelekom/Vodafone TR eyeballs always stay inside Istanbul.

### 5. Configure HTTP Health Checks & Automatic Failover

Attach a Bunny DNS **HTTP/HTTPS Pull Monitor** to every regional `rpc.bloodclient.app` record (`203.0.113.10`, `192.0.2.30`, `203.0.113.40`) — and optionally a monitor on Amsterdam (`198.51.100.20`) with Amsterdam configured as the fallback record:

| Monitor Setting | Value |
| --- | --- |
| **Monitor Type** | `HTTPS` (falls back to `HTTP` on port 80 only if testing pre-TLS) |
| **Host Header** | `rpc.bloodclient.app` |
| **Request Path** | `/edge/health` |
| **Expected HTTP Status** | `200 OK` |
| **Check Interval** | `30s` (or `60s`) |
| **Timeout** | `3s` |
| **Failover Threshold** | `2` consecutive failed checks |
| **Recovery Threshold** | `2` consecutive healthy checks |

#### Failover Behavior

1. **Upstream WS drops while edge VPS stays up:** `blood-edge` automatically switches reads to `ORIGIN-FALLBACK` (direct warm HTTP/2 pool to `node.bloodclient.app`) so requests never break during brief upstream restarts, while `/edge/health` reports `wsConnected: false` and `hotAgeMs` for observability.
2. **Regional edge VPS goes down, reboots, or Caddy fails:** `/edge/health` stops returning `200 OK`. Within `30–60s` (`2` failed probes + `60s` DNS TTL), Bunny DNS removes the failed POP's `A` record and serves the healthy default record (`198.51.100.20`, Amsterdam Origin).
3. **Recovery:** Once the regional POP passes `2` consecutive `/edge/health` checks, Bunny DNS restores the regional `A` record automatically with zero manual intervention.

---

## Post-Cutover Verification

### Verify Each POP Directly (Bypassing DNS Cache)

```bash
# Probe Istanbul POP directly (replace 203.0.113.10 with your IST IP)
curl -sS --resolve rpc.bloodclient.app:443:203.0.113.10 \
  https://rpc.bloodclient.app/edge/health | jq .

# Confirm zero-origin-call PUSH-HIT and HTTP/3 support
curl -sS -D - -o /dev/null --http3-only \
  --resolve rpc.bloodclient.app:443:203.0.113.10 \
  https://rpc.bloodclient.app/v1/slot
```

Look for these response headers:

```text
x-blood-edge-colo: IST
x-blood-edge-cache: PUSH-HIT
x-blood-origin-ms: 0.00
x-blood-source: blood-edge
x-blood-rpc-calls: 0
```

### Verify GeoDNS Resolution & Zero-Preflight Browser POST

```bash
# Confirm local resolver returns your regional POP IP
dig +short rpc.bloodclient.app A

# Confirm zero-CORS-preflight text/plain JSON-RPC POST hits RAM directly
curl -sS -i -X POST https://rpc.bloodclient.app/ \
  -H 'Content-Type: text/plain' \
  --data '{"jsonrpc":"2.0","id":"probe-1","method":"getSlot","params":[]}'
```

### Verify Firewall Ports on Every POP

Ensure both TCP and UDP port `443` are open so HTTP/3 (QUIC 0-RTT) works end-to-end:

- `80/tcp` — ACME HTTP-01 / HTTP -> HTTPS redirect
- `443/tcp` — HTTPS (HTTP/1.1, HTTP/2, WebSocket `/ws`)
- `443/udp` — HTTP/3 (QUIC + 0-RTT)
- `8095/tcp` — **loopback only (`127.0.0.1`)**, never exposed publicly
