#!/usr/bin/env bash
# Production-ready, idempotent Ubuntu 22.04/24.04 installer for Blood Edge
# (standalone Rust Push-Edge + Regional Write-Relay behind Caddy HTTP/3).
#
# Usage:
#   sudo EDGE_COLO=IST \
#     EDGE_DOMAIN=rpc.bloodclient.app \
#     ORIGIN_HTTP_URL=https://node.bloodclient.app/state/rpc \
#     ORIGIN_WS_URL=wss://node.bloodclient.app/state/ws \
#     ./deploy/edge/install-blood-edge.sh
#
# Re-running this script upgrades the binary atomically, refreshes sysctl/route
# tuning, validates the Caddyfile before reload, and verifies /edge/health.

set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "[blood-edge] ERROR: Please run as root (e.g. sudo -E $0)" >&2
  exit 1
fi

if ! command -v apt-get >/dev/null 2>&1; then
  echo "[blood-edge] ERROR: This installer targets Ubuntu 22.04/24.04 (apt-get required)." >&2
  exit 1
fi

export DEBIAN_FRONTEND=noninteractive

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="${REPO_DIR:-$(cd "${SCRIPT_DIR}/../.." && pwd)}"
BLOOD_EDGE_DIR="${REPO_DIR}/blood-edge"

if [[ ! -f "${BLOOD_EDGE_DIR}/Cargo.toml" ]]; then
  echo "[blood-edge] ERROR: Could not find ${BLOOD_EDGE_DIR}/Cargo.toml (set REPO_DIR to repo root)." >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Configuration (override via environment variables)
# ---------------------------------------------------------------------------
EDGE_COLO="$(printf '%s' "${EDGE_COLO:-IST}" | tr '[:lower:]' '[:upper:]' | tr -d '[:space:]')"
EDGE_DOMAIN="${EDGE_DOMAIN:-rpc.bloodclient.app}"
EDGE_HOST="${EDGE_HOST:-127.0.0.1}"
EDGE_PORT="${EDGE_PORT:-8095}"

ORIGIN_HTTP_URL="${ORIGIN_HTTP_URL:-https://node.bloodclient.app/state/rpc}"
ORIGIN_REST_BASE="${ORIGIN_REST_BASE:-https://node.bloodclient.app/state}"
ORIGIN_WS_URL="${ORIGIN_WS_URL:-wss://node.bloodclient.app/state/ws}"

# Regional Jito Block Engine defaults matched to POP proximity when not explicitly provided.
default_jito_primary=""
default_jito_secondary=""
case "${EDGE_COLO}" in
  IST|FRA|WAW|VIE|MUC|PRG|ZRH|SOF|OTP|ATH)
    default_jito_primary="https://frankfurt.mainnet.block-engine.jito.wtf"
    default_jito_secondary="https://amsterdam.mainnet.block-engine.jito.wtf"
    ;;
  AMS|LON|DUB|PAR|BRU)
    default_jito_primary="https://amsterdam.mainnet.block-engine.jito.wtf"
    default_jito_secondary="https://london.mainnet.block-engine.jito.wtf"
    ;;
  NYC|EWR|IAD|BOS|ORD|MIA|YYZ)
    default_jito_primary="https://ny.mainnet.block-engine.jito.wtf"
    default_jito_secondary="https://slc.mainnet.block-engine.jito.wtf"
    ;;
  SIN|SGP|TYO|NRT|HKG|ICN|SYD)
    default_jito_primary="https://tokyo.mainnet.block-engine.jito.wtf"
    default_jito_secondary="https://singapore.mainnet.block-engine.jito.wtf"
    ;;
  *)
    default_jito_primary="https://frankfurt.mainnet.block-engine.jito.wtf"
    default_jito_secondary="https://amsterdam.mainnet.block-engine.jito.wtf"
    ;;
esac

RELAY_JITO_URL="${RELAY_JITO_URL-${default_jito_primary}}"
RELAY_JITO_SECONDARY_URL="${RELAY_JITO_SECONDARY_URL-${default_jito_secondary}}"
RELAY_JITO_AUTH="${RELAY_JITO_AUTH:-}"
RELAY_SEND_KEY="${RELAY_SEND_KEY:-}"

POST_WRITE_BYPASS_MS="${POST_WRITE_BYPASS_MS:-2500}"
HOT_ACCOUNT_TTL_SECS="${HOT_ACCOUNT_TTL_SECS:-300}"
HOT_ACCOUNT_MAX="${HOT_ACCOUNT_MAX:-8192}"
STALE_MAX_AGE_MS="${STALE_MAX_AGE_MS:-3000}"
ORIGIN_TIMEOUT_MS="${ORIGIN_TIMEOUT_MS:-8000}"
RELAY_TIMEOUT_MS="${RELAY_TIMEOUT_MS:-1800}"
RUST_LOG="${RUST_LOG:-info,blood_edge=info}"

log() {
  echo "[blood-edge] $*"
}

log "Installing Blood Edge for colo=${EDGE_COLO} domain=${EDGE_DOMAIN} listen=${EDGE_HOST}:${EDGE_PORT}"

# ---------------------------------------------------------------------------
# 1. Base system dependencies
# ---------------------------------------------------------------------------
log "Ensuring base packages are installed..."
apt-get update -qq
apt-get install -y -qq \
  ca-certificates \
  curl \
  gnupg \
  debian-keyring \
  debian-archive-keyring \
  apt-transport-https \
  build-essential \
  pkg-config \
  iproute2 \
  jq

# ---------------------------------------------------------------------------
# 2. Linux TCP / BBR / fq / UDP QUIC buffer sysctls & initcwnd/initrwnd tuning
# ---------------------------------------------------------------------------
log "Applying Linux BBR, fq, TCP fast-start, and UDP QUIC buffer sysctls..."
modprobe tcp_bbr 2>/dev/null || true

cat >/etc/sysctl.d/99-blood-edge.conf <<'EOF'
# Blood Edge network tuning: BBR + fq + zero idle slow-start + HTTP/3 QUIC UDP buffers
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
net.ipv4.tcp_slow_start_after_idle = 0
net.ipv4.tcp_fastopen = 3
net.ipv4.tcp_tw_reuse = 1
net.ipv4.tcp_mtu_probing = 1

# Generous socket buffers for HTTP/3 QUIC (Caddy UDP) and upstream WS burst absorption
net.core.rmem_max = 16777216
net.core.wmem_max = 16777216
net.core.rmem_default = 2097152
net.core.wmem_default = 2097152
net.ipv4.udp_rmem_min = 16384
net.ipv4.udp_wmem_min = 16384

# High-concurrency listen queues and file descriptors
net.core.netdev_max_backlog = 16384
net.core.somaxconn = 65535
net.ipv4.tcp_max_syn_backlog = 16384
fs.file-max = 2097152
EOF

sysctl --system >/dev/null

log "Installing persistent initcwnd=32 / initrwnd=32 default-route tuner..."
cat >/usr/local/sbin/blood-edge-route-tune.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

tune_family() {
  local family="$1"
  while IFS= read -r route_line; do
    [[ -z "${route_line}" ]] && continue
    local cleaned
    cleaned="$(printf '%s\n' "${route_line}" | sed -E 's/[[:space:]]+initcwnd[[:space:]]+[0-9]+//g; s/[[:space:]]+initrwnd[[:space:]]+[0-9]+//g; s/[[:space:]]+$//')"
    # shellcheck disable=SC2086
    ip "${family}" route change ${cleaned} initcwnd 32 initrwnd 32 2>/dev/null || true
  done < <(ip "${family}" route show default 2>/dev/null || true)
}

tune_family -4
tune_family -6
EOF
chmod 0755 /usr/local/sbin/blood-edge-route-tune.sh

cat >/etc/systemd/system/blood-edge-route-tune.service <<'EOF'
[Unit]
Description=Apply Blood Edge TCP initcwnd 32 / initrwnd 32 on default routes
After=network-online.target systemd-networkd.service
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/blood-edge-route-tune.sh
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
EOF

# Also hook into networkd-dispatcher when present so DHCP renewals retain initcwnd/initrwnd.
if [[ -d /etc/networkd-dispatcher/routable.d ]]; then
  ln -sf /usr/local/sbin/blood-edge-route-tune.sh /etc/networkd-dispatcher/routable.d/50-blood-edge-route-tune
fi

/usr/local/sbin/blood-edge-route-tune.sh

# ---------------------------------------------------------------------------
# 3. Install Rust toolchain (if missing)
# ---------------------------------------------------------------------------
export CARGO_HOME="${CARGO_HOME:-/root/.cargo}"
export RUSTUP_HOME="${RUSTUP_HOME:-/root/.rustup}"
export PATH="${CARGO_HOME}/bin:${PATH}"

if ! command -v cargo >/dev/null 2>&1; then
  log "Installing Rust stable toolchain via rustup..."
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
    | sh -s -- -y --profile minimal --default-toolchain stable --no-modify-path
  export PATH="${CARGO_HOME}/bin:${PATH}"
fi
log "Using $(rustc --version) / $(cargo --version)"

# ---------------------------------------------------------------------------
# 4. Install Caddy from official apt repository (if missing)
# ---------------------------------------------------------------------------
if ! command -v caddy >/dev/null 2>&1; then
  log "Installing Caddy from official stable apt repository..."
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    >/etc/apt/sources.list.d/caddy-stable.list
  chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  chmod o+r /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq
  apt-get install -y -qq caddy
fi
log "Using $(caddy version)"

# ---------------------------------------------------------------------------
# 5. Build blood-edge (--release, target-cpu=native) and install binary
# ---------------------------------------------------------------------------
log "Building blood-edge release binary (RUSTFLAGS=\"-C target-cpu=native\")..."
RUSTFLAGS="-C target-cpu=native" cargo build --release --manifest-path "${BLOOD_EDGE_DIR}/Cargo.toml"

BUILT_BIN="${BLOOD_EDGE_DIR}/target/release/blood-edge"
if [[ ! -x "${BUILT_BIN}" ]]; then
  echo "[blood-edge] ERROR: Expected compiled binary at ${BUILT_BIN}" >&2
  exit 1
fi

install -d -m 0755 -o root -g root /opt/blood-edge
install -m 0755 -o root -g root "${BUILT_BIN}" /opt/blood-edge/blood-edge.new
mv -f /opt/blood-edge/blood-edge.new /opt/blood-edge/blood-edge
log "Installed /opt/blood-edge/blood-edge"

# ---------------------------------------------------------------------------
# 6. Create unprivileged bloodedge system user
# ---------------------------------------------------------------------------
if ! id -u bloodedge >/dev/null 2>&1; then
  log "Creating unprivileged system user 'bloodedge'..."
  useradd --system --no-create-home --home-dir /opt/blood-edge --shell /usr/sbin/nologin bloodedge
fi

# ---------------------------------------------------------------------------
# 7. Write /etc/blood-edge/env atomically (0640 root:bloodedge)
# ---------------------------------------------------------------------------
log "Writing /etc/blood-edge/env..."
install -d -m 0750 -o root -g bloodedge /etc/blood-edge
tmp_env="$(mktemp /etc/blood-edge/.env.XXXXXX)"
chmod 0640 "${tmp_env}"
chown root:bloodedge "${tmp_env}"

{
  echo "# Managed by deploy/edge/install-blood-edge.sh"
  echo "EDGE_HOST=${EDGE_HOST}"
  echo "EDGE_PORT=${EDGE_PORT}"
  echo "EDGE_COLO=${EDGE_COLO}"
  echo "ORIGIN_HTTP_URL=${ORIGIN_HTTP_URL}"
  echo "ORIGIN_REST_BASE=${ORIGIN_REST_BASE}"
  echo "ORIGIN_WS_URL=${ORIGIN_WS_URL}"
  if [[ -n "${RELAY_JITO_URL}" ]]; then
    echo "RELAY_JITO_URL=${RELAY_JITO_URL}"
  fi
  if [[ -n "${RELAY_JITO_SECONDARY_URL}" ]]; then
    echo "RELAY_JITO_SECONDARY_URL=${RELAY_JITO_SECONDARY_URL}"
  fi
  if [[ -n "${RELAY_JITO_AUTH}" ]]; then
    echo "RELAY_JITO_AUTH=${RELAY_JITO_AUTH}"
  fi
  if [[ -n "${RELAY_SEND_KEY}" ]]; then
    echo "RELAY_SEND_KEY=${RELAY_SEND_KEY}"
  fi
  echo "POST_WRITE_BYPASS_MS=${POST_WRITE_BYPASS_MS}"
  echo "HOT_ACCOUNT_TTL_SECS=${HOT_ACCOUNT_TTL_SECS}"
  echo "HOT_ACCOUNT_MAX=${HOT_ACCOUNT_MAX}"
  echo "STALE_MAX_AGE_MS=${STALE_MAX_AGE_MS}"
  echo "ORIGIN_TIMEOUT_MS=${ORIGIN_TIMEOUT_MS}"
  echo "RELAY_TIMEOUT_MS=${RELAY_TIMEOUT_MS}"
  echo "RUST_LOG=${RUST_LOG}"
} >"${tmp_env}"

mv -f "${tmp_env}" /etc/blood-edge/env

# ---------------------------------------------------------------------------
# 8. Install systemd service unit
# ---------------------------------------------------------------------------
log "Installing /etc/systemd/system/blood-edge.service..."
if [[ ! -f "${SCRIPT_DIR}/blood-edge.service" ]]; then
  echo "[blood-edge] ERROR: Missing ${SCRIPT_DIR}/blood-edge.service" >&2
  exit 1
fi
install -m 0644 -o root -g root "${SCRIPT_DIR}/blood-edge.service" /etc/systemd/system/blood-edge.service

# ---------------------------------------------------------------------------
# 9. Render and validate /etc/caddy/Caddyfile (HTTP/3 + 0-RTT + WS + unary)
# ---------------------------------------------------------------------------
log "Rendering and validating /etc/caddy/Caddyfile for ${EDGE_DOMAIN}..."
if [[ ! -f "${SCRIPT_DIR}/Caddyfile.edge" ]]; then
  echo "[blood-edge] ERROR: Missing ${SCRIPT_DIR}/Caddyfile.edge" >&2
  exit 1
fi

install -d -m 0755 -o root -g root /etc/caddy
if [[ -f /etc/caddy/Caddyfile ]] && [[ ! -f /etc/caddy/Caddyfile.pre-blood-edge.bak ]]; then
  if ! grep -q "Blood Edge reverse proxy" /etc/caddy/Caddyfile 2>/dev/null; then
    cp -p /etc/caddy/Caddyfile /etc/caddy/Caddyfile.pre-blood-edge.bak
  fi
fi

tmp_caddy="$(mktemp /etc/caddy/.Caddyfile.XXXXXX)"
sed \
  -e "s|{\\\$EDGE_DOMAIN:rpc.bloodclient.app}|${EDGE_DOMAIN}|g" \
  -e "s|127.0.0.1:8095|${EDGE_HOST}:${EDGE_PORT}|g" \
  "${SCRIPT_DIR}/Caddyfile.edge" >"${tmp_caddy}"

caddy validate --config "${tmp_caddy}" --adapter caddyfile
chmod 0644 "${tmp_caddy}"
chown root:root "${tmp_caddy}"
mv -f "${tmp_caddy}" /etc/caddy/Caddyfile

# Open HTTP/HTTPS + HTTP/3 QUIC UDP 443 when UFW is active
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  log "Ensuring UFW allows 80/tcp, 443/tcp, and 443/udp (HTTP/3 QUIC)..."
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
  ufw allow 443/udp >/dev/null
fi

# ---------------------------------------------------------------------------
# 10. Enable and start services
# ---------------------------------------------------------------------------
log "Reloading systemd and starting blood-edge + caddy..."
systemctl daemon-reload
systemctl enable --now blood-edge-route-tune.service
systemctl enable blood-edge.service caddy.service
systemctl restart blood-edge.service
systemctl reload-or-restart caddy.service

# ---------------------------------------------------------------------------
# 11. Verify live /edge/health endpoint
# ---------------------------------------------------------------------------
HEALTH_URL="http://${EDGE_HOST}:${EDGE_PORT}/edge/health"
log "Waiting for ${HEALTH_URL} to report 200 OK..."

health_body=""
for _ in $(seq 1 30); do
  if health_body="$(curl -fsS --max-time 2 "${HEALTH_URL}" 2>/dev/null)"; then
    break
  fi
  sleep 0.5
done

if [[ -z "${health_body}" ]]; then
  echo "[blood-edge] ERROR: blood-edge failed health check at ${HEALTH_URL}" >&2
  journalctl -u blood-edge.service -n 40 --no-pager >&2 || true
  exit 1
fi

log "blood-edge is live! /edge/health response:"
if command -v jq >/dev/null 2>&1; then
  printf '%s\n' "${health_body}" | jq .
else
  printf '%s\n' "${health_body}"
fi

log "Deployment summary:"
log "  Colo           : ${EDGE_COLO}"
log "  Public Domain  : https://${EDGE_DOMAIN}"
log "  Origin HTTP    : ${ORIGIN_HTTP_URL}"
log "  Origin WS      : ${ORIGIN_WS_URL}"
log "  Primary Jito   : ${RELAY_JITO_URL:-disabled}"
log "  Secondary Jito : ${RELAY_JITO_SECONDARY_URL:-disabled}"
log "  Jito Auth      : $([[ -n "${RELAY_JITO_AUTH}" ]] && echo "[configured]" || echo "[unset]")"
log "  Send Key       : $([[ -n "${RELAY_SEND_KEY}" ]] && echo "[configured]" || echo "[unset]")"
log "Next check: curl -sS -I --http3-only https://${EDGE_DOMAIN}/v1/slot"
