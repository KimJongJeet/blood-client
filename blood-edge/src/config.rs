//! Environment-driven configuration for the standalone `blood-edge` Push-Edge
//! and Regional Write-Relay server.

/// Runtime configuration loaded from environment variables or defaults.
#[derive(Clone, Debug)]
pub struct EdgeConfig {
    /// TCP bind host (`EDGE_HOST`, default `"127.0.0.1"`).
    pub host: String,
    /// TCP bind port (`EDGE_PORT`, default `8095`).
    pub port: u16,
    /// Uppercased 3-letter IATA PoP / region code (`EDGE_COLO`, default `"IST"`).
    pub colo: String,
    /// Origin JSON-RPC HTTP endpoint (`ORIGIN_HTTP_URL`).
    pub origin_http_url: String,
    /// Origin REST base URL without trailing slash (`ORIGIN_REST_BASE`).
    pub origin_rest_base: String,
    /// Origin persistent WebSocket push endpoint (`ORIGIN_WS_URL`).
    pub origin_ws_url: String,
    /// Optional nearest regional Jito Block Engine base URL (`RELAY_JITO_URL`).
    pub relay_jito_url: Option<String>,
    /// Optional secondary regional Jito Block Engine base URL (`RELAY_JITO_SECONDARY_URL`).
    pub relay_jito_secondary_url: Option<String>,
    /// Optional Jito authentication UUID sent via `x-jito-auth` (`RELAY_JITO_AUTH`).
    pub relay_jito_auth: Option<String>,
    /// Optional origin write authentication key sent via `X-Send-Key` (`RELAY_SEND_KEY`).
    pub relay_send_key: Option<String>,
    /// Post-write read-your-own-writes cache bypass window in milliseconds (`POST_WRITE_BYPASS_MS`, default `2500`).
    pub post_write_bypass_ms: u64,
    /// Idle TTL in seconds for mirrored hot accounts (`HOT_ACCOUNT_TTL_SECS`, default `300`).
    pub hot_account_ttl_secs: u64,
    /// Maximum number of concurrently mirrored hot accounts (`HOT_ACCOUNT_MAX`, default `8192`).
    pub hot_account_max: usize,
    /// Maximum age in milliseconds before a hot push snapshot is considered stale (`STALE_MAX_AGE_MS`, default `3000`).
    pub stale_max_age_ms: u64,
    /// Origin HTTP proxy timeout in milliseconds (`ORIGIN_TIMEOUT_MS`, default `8000`).
    pub origin_timeout_ms: u64,
    /// Regional write-relay race timeout in milliseconds (`RELAY_TIMEOUT_MS`, default `1800`).
    pub relay_timeout_ms: u64,
    /// Questions per second for one client (`CLIENT_RPS`, default `50`, `0` counts nobody).
    pub client_rps: u64,
    /// Questions one client may ask at once (`CLIENT_BURST`, default `100`).
    pub client_burst: u64,
    /// Open WebSockets for one client (`CLIENT_SOCKETS`, default `10`).
    pub client_sockets: usize,
}

impl Default for EdgeConfig {
    fn default() -> Self {
        Self {
            host: "127.0.0.1".to_string(),
            port: 8095,
            colo: "IST".to_string(),
            origin_http_url: "https://node.bloodclient.app/state/rpc".to_string(),
            origin_rest_base: "https://node.bloodclient.app/state".to_string(),
            origin_ws_url: "wss://node.bloodclient.app/state/ws".to_string(),
            relay_jito_url: None,
            relay_jito_secondary_url: None,
            relay_jito_auth: None,
            relay_send_key: None,
            post_write_bypass_ms: 2500,
            hot_account_ttl_secs: 300,
            hot_account_max: 8192,
            stale_max_age_ms: 3000,
            origin_timeout_ms: 8000,
            relay_timeout_ms: 1800,
            client_rps: 50,
            client_burst: 100,
            client_sockets: 10,
        }
    }
}

impl EdgeConfig {
    /// Reads configuration from process environment variables, falling back to
    /// [`EdgeConfig::default`] for any missing, empty, or unparseable value.
    pub fn from_env() -> Self {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    /// Formats the `host:port` bind address string.
    pub fn bind_addr(&self) -> String {
        format!("{}:{}", self.host, self.port)
    }

    fn from_lookup<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let defaults = Self::default();

        let opt_str = |key: &str| -> Option<String> {
            lookup(key)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };

        let str_or = |key: &str, default: String| -> String {
            opt_str(key).unwrap_or(default)
        };

        let u16_or = |key: &str, default: u16| -> u16 {
            opt_str(key)
                .and_then(|v| v.parse::<u16>().ok())
                .unwrap_or(default)
        };

        let u64_or = |key: &str, default: u64| -> u64 {
            opt_str(key)
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(default)
        };

        let usize_or = |key: &str, default: usize| -> usize {
            opt_str(key)
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(default)
        };

        let colo = str_or("EDGE_COLO", defaults.colo).to_ascii_uppercase();
        let origin_rest_base = str_or("ORIGIN_REST_BASE", defaults.origin_rest_base)
            .trim_end_matches('/')
            .to_string();

        Self {
            host: str_or("EDGE_HOST", defaults.host),
            port: u16_or("EDGE_PORT", defaults.port),
            colo,
            origin_http_url: str_or("ORIGIN_HTTP_URL", defaults.origin_http_url),
            origin_rest_base,
            origin_ws_url: str_or("ORIGIN_WS_URL", defaults.origin_ws_url),
            relay_jito_url: opt_str("RELAY_JITO_URL"),
            relay_jito_secondary_url: opt_str("RELAY_JITO_SECONDARY_URL"),
            relay_jito_auth: opt_str("RELAY_JITO_AUTH"),
            relay_send_key: opt_str("RELAY_SEND_KEY"),
            post_write_bypass_ms: u64_or("POST_WRITE_BYPASS_MS", defaults.post_write_bypass_ms),
            hot_account_ttl_secs: u64_or("HOT_ACCOUNT_TTL_SECS", defaults.hot_account_ttl_secs),
            hot_account_max: usize_or("HOT_ACCOUNT_MAX", defaults.hot_account_max),
            stale_max_age_ms: u64_or("STALE_MAX_AGE_MS", defaults.stale_max_age_ms),
            origin_timeout_ms: u64_or("ORIGIN_TIMEOUT_MS", defaults.origin_timeout_ms),
            relay_timeout_ms: u64_or("RELAY_TIMEOUT_MS", defaults.relay_timeout_ms),
            client_rps: u64_or("CLIENT_RPS", defaults.client_rps),
            client_burst: u64_or("CLIENT_BURST", defaults.client_burst),
            client_sockets: usize_or("CLIENT_SOCKETS", defaults.client_sockets),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn default_config_matches_contract() {
        let cfg = EdgeConfig::default();
        assert_eq!(cfg.host, "127.0.0.1");
        assert_eq!(cfg.port, 8095);
        assert_eq!(cfg.colo, "IST");
        assert_eq!(cfg.origin_http_url, "https://node.bloodclient.app/state/rpc");
        assert_eq!(cfg.origin_rest_base, "https://node.bloodclient.app/state");
        assert_eq!(cfg.origin_ws_url, "wss://node.bloodclient.app/state/ws");
        assert!(cfg.relay_jito_url.is_none());
        assert!(cfg.relay_jito_secondary_url.is_none());
        assert!(cfg.relay_jito_auth.is_none());
        assert!(cfg.relay_send_key.is_none());
        assert_eq!(cfg.post_write_bypass_ms, 2500);
        assert_eq!(cfg.hot_account_ttl_secs, 300);
        assert_eq!(cfg.hot_account_max, 8192);
        assert_eq!(cfg.stale_max_age_ms, 3000);
        assert_eq!(cfg.origin_timeout_ms, 8000);
        assert_eq!(cfg.relay_timeout_ms, 1800);
    }

    #[test]
    fn lookup_parses_overrides_uppercases_colo_and_trims_slashes() {
        let env: HashMap<&str, &str> = HashMap::from([
            ("EDGE_HOST", "0.0.0.0"),
            ("EDGE_PORT", "9001"),
            ("EDGE_COLO", " fra "),
            ("ORIGIN_HTTP_URL", "http://127.0.0.1:8090/state/rpc"),
            ("ORIGIN_REST_BASE", "http://127.0.0.1:8090/state///"),
            ("ORIGIN_WS_URL", "ws://127.0.0.1:8090/state/ws"),
            ("RELAY_JITO_URL", "https://frankfurt.mainnet.block-engine.jito.wtf"),
            ("RELAY_JITO_SECONDARY_URL", "  "),
            ("POST_WRITE_BYPASS_MS", "4000"),
            ("HOT_ACCOUNT_TTL_SECS", "120"),
            ("HOT_ACCOUNT_MAX", "2048"),
            ("STALE_MAX_AGE_MS", "1500"),
            ("ORIGIN_TIMEOUT_MS", "5000"),
            ("RELAY_TIMEOUT_MS", "1200"),
        ]);

        let cfg = EdgeConfig::from_lookup(|k| env.get(k).map(|v| (*v).to_string()));
        assert_eq!(cfg.host, "0.0.0.0");
        assert_eq!(cfg.port, 9001);
        assert_eq!(cfg.colo, "FRA");
        assert_eq!(cfg.origin_http_url, "http://127.0.0.1:8090/state/rpc");
        assert_eq!(cfg.origin_rest_base, "http://127.0.0.1:8090/state");
        assert_eq!(cfg.origin_ws_url, "ws://127.0.0.1:8090/state/ws");
        assert_eq!(
            cfg.relay_jito_url.as_deref(),
            Some("https://frankfurt.mainnet.block-engine.jito.wtf")
        );
        assert!(cfg.relay_jito_secondary_url.is_none());
        assert_eq!(cfg.post_write_bypass_ms, 4000);
        assert_eq!(cfg.hot_account_ttl_secs, 120);
        assert_eq!(cfg.hot_account_max, 2048);
        assert_eq!(cfg.stale_max_age_ms, 1500);
        assert_eq!(cfg.origin_timeout_ms, 5000);
        assert_eq!(cfg.relay_timeout_ms, 1200);
        assert_eq!(cfg.bind_addr(), "0.0.0.0:9001");
    }
}
