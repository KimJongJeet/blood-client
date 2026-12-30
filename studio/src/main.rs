mod compiler;
mod presets;

use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tower_http::cors::{Any, CorsLayer};
use tower_http::limit::RequestBodyLimitLayer;
use tracing_subscriber::EnvFilter;

use crate::compiler::{
    check_source, compile_source, run_in_svm, CompilerCache, ToolchainConfig, ValidationError,
    BLOOD_VERSION, MAX_SOURCE_BYTES, SANDBOX_UNAVAILABLE_CODE,
};

const MAX_HTTP_BODY_BYTES: usize = 128 * 1024;
const RATE_WINDOW: Duration = Duration::from_secs(60);

pub struct RateLimiter {
    per_minute: usize,
    buckets: DashMap<IpAddr, VecDeque<Instant>>,
}

impl RateLimiter {
    pub fn new(per_minute: usize) -> Self {
        Self {
            per_minute: per_minute.max(1),
            buckets: DashMap::new(),
        }
    }

    pub fn allow(&self, ip: IpAddr, now: Instant) -> bool {
        let mut entry = self.buckets.entry(ip).or_default();
        while let Some(&front) = entry.front() {
            if now.duration_since(front) >= RATE_WINDOW {
                entry.pop_front();
            } else {
                break;
            }
        }
        if entry.len() >= self.per_minute {
            return false;
        }
        entry.push_back(now);
        true
    }
}

pub struct AppState {
    pub toolchain: ToolchainConfig,
    pub cache: CompilerCache,
    pub rate_limiter: RateLimiter,
    pub started_at: Instant,
}

#[derive(Debug, Serialize)]
struct HealthResponse {
    ok: bool,
    service: &'static str,
    blood_version: &'static str,
    blood_ready: bool,
    solana_llvm_ready: bool,
    svm_ready: bool,
    bwrap_available: bool,
    bwrap_enabled: bool,
    sandboxed: bool,
    allow_unsandboxed_dev: bool,
    mode: &'static str,
    cache_entries: usize,
    max_source_bytes: usize,
    uptime_ms: u64,
}

#[derive(Debug, Deserialize)]
struct SourceRequest {
    source: String,
}

#[derive(Debug, Deserialize)]
struct RunRequest {
    source: Option<String>,
    so_base64: Option<String>,
    state_before_hex: Option<String>,
    ix_data_hex: Option<String>,
}

#[derive(Debug, Serialize)]
struct ApiErrorBody {
    ok: bool,
    code: String,
    error: String,
}

fn error_status_for(err: &ValidationError) -> StatusCode {
    match err.code.as_str() {
        SANDBOX_UNAVAILABLE_CODE => StatusCode::SERVICE_UNAVAILABLE,
        "source_too_large" => StatusCode::PAYLOAD_TOO_LARGE,
        "rate_limited" | "studio_busy" => StatusCode::TOO_MANY_REQUESTS,
        _ => StatusCode::BAD_REQUEST,
    }
}

fn err_response(status: StatusCode, err: ValidationError) -> (StatusCode, Json<serde_json::Value>) {
    (
        status,
        Json(serde_json::json!(ApiErrorBody {
            ok: false,
            code: err.code,
            error: err.message,
        })),
    )
}

fn client_ip(headers: &HeaderMap, peer: Option<SocketAddr>) -> IpAddr {
    if let Some(xff) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        if let Some(first) = xff.split(',').next().and_then(|s| s.trim().parse::<IpAddr>().ok()) {
            return first;
        }
    }
    peer.map(|s| s.ip()).unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST))
}

async fn handle_health(State(state): State<Arc<AppState>>) -> Json<HealthResponse> {
    let mode = if state.toolchain.sandbox_active() {
        "live_sandboxed"
    } else if state.toolchain.allow_unsandboxed_dev {
        "live_unsandboxed_dev"
    } else {
        "sandbox_unavailable"
    };
    Json(HealthResponse {
        ok: true,
        service: "blood-studio",
        blood_version: BLOOD_VERSION,
        blood_ready: state.toolchain.blood_available(),
        solana_llvm_ready: state.toolchain.solana_llvm_available(),
        svm_ready: state.toolchain.svm_available(),
        bwrap_available: state.toolchain.bwrap_available(),
        bwrap_enabled: state.toolchain.use_bwrap,
        sandboxed: state.toolchain.sandbox_active(),
        allow_unsandboxed_dev: state.toolchain.allow_unsandboxed_dev,
        mode,
        cache_entries: state.cache.len(),
        max_source_bytes: MAX_SOURCE_BYTES,
        uptime_ms: state.started_at.elapsed().as_millis() as u64,
    })
}

async fn handle_presets() -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "ok": true,
        "presets": presets::all_presets(),
    }))
}

async fn handle_check(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    peer: Option<ConnectInfo<SocketAddr>>,
    Json(req): Json<SourceRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    let ip = client_ip(&headers, peer.map(|c| c.0));
    if !state.rate_limiter.allow(ip, Instant::now()) {
        return err_response(
            StatusCode::TOO_MANY_REQUESTS,
            ValidationError {
                code: "rate_limited".into(),
                message: "Rate limit exceeded. Slow down and retry.".into(),
            },
        );
    }
    match check_source(&state.toolchain, &state.cache, &req.source).await {
        Ok(resp) => (StatusCode::OK, Json(serde_json::json!(resp))),
        Err(err) => err_response(error_status_for(&err), err),
    }
}

async fn handle_compile(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    peer: Option<ConnectInfo<SocketAddr>>,
    Json(req): Json<SourceRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    let ip = client_ip(&headers, peer.map(|c| c.0));
    if !state.rate_limiter.allow(ip, Instant::now()) {
        return err_response(
            StatusCode::TOO_MANY_REQUESTS,
            ValidationError {
                code: "rate_limited".into(),
                message: "Rate limit exceeded. Slow down and retry.".into(),
            },
        );
    }
    match compile_source(&state.toolchain, &state.cache, &req.source).await {
        Ok(resp) => (StatusCode::OK, Json(serde_json::json!(resp))),
        Err(err) => err_response(error_status_for(&err), err),
    }
}

async fn handle_run(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    peer: Option<ConnectInfo<SocketAddr>>,
    Json(req): Json<RunRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    let ip = client_ip(&headers, peer.map(|c| c.0));
    if !state.rate_limiter.allow(ip, Instant::now()) {
        return err_response(
            StatusCode::TOO_MANY_REQUESTS,
            ValidationError {
                code: "rate_limited".into(),
                message: "Rate limit exceeded. Slow down and retry.".into(),
            },
        );
    }

    let so_bytes = if let Some(b64) = req.so_base64.as_deref().filter(|s| !s.trim().is_empty()) {
        match base64::engine::general_purpose::STANDARD.decode(b64.trim()) {
            Ok(bytes) => bytes,
            Err(_) => {
                return err_response(
                    StatusCode::BAD_REQUEST,
                    ValidationError {
                        code: "invalid_base64".into(),
                        message: "so_base64 could not be decoded.".into(),
                    },
                )
            }
        }
    } else if let Some(source) = req.source.as_deref() {
        match compile_source(&state.toolchain, &state.cache, source).await {
            Ok(compiled) if compiled.ok => match base64::engine::general_purpose::STANDARD.decode(&compiled.so_base64) {
                Ok(bytes) => bytes,
                Err(_) => {
                    return err_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        ValidationError {
                            code: "elf_decode_error".into(),
                            message: "Compiled ELF could not be decoded.".into(),
                        },
                    )
                }
            },
            Ok(compiled) => {
                return err_response(
                    StatusCode::BAD_REQUEST,
                    ValidationError {
                        code: "compile_failed".into(),
                        message: compiled
                            .error
                            .unwrap_or_else(|| "Source failed Blood 0.0.23 compilation.".into()),
                    },
                )
            }
            Err(err) => return err_response(error_status_for(&err), err),
        }
    } else {
        return err_response(
            StatusCode::BAD_REQUEST,
            ValidationError {
                code: "missing_program".into(),
                message: "Provide either `source` or `so_base64`.".into(),
            },
        );
    };

    let state_before = match req.state_before_hex.as_deref() {
        Some(h) if !h.trim().is_empty() => match hex::decode(h.trim()) {
            Ok(b) if b.len() <= 1024 => b,
            _ => {
                return err_response(
                    StatusCode::BAD_REQUEST,
                    ValidationError {
                        code: "invalid_state_hex".into(),
                        message: "state_before_hex must be valid hex (<= 1024 bytes).".into(),
                    },
                )
            }
        },
        _ => vec![0u8; 64],
    };
    let ix_data = match req.ix_data_hex.as_deref() {
        Some(h) if !h.trim().is_empty() => match hex::decode(h.trim()) {
            Ok(b) if b.len() <= 1024 => b,
            _ => {
                return err_response(
                    StatusCode::BAD_REQUEST,
                    ValidationError {
                        code: "invalid_ix_hex".into(),
                        message: "ix_data_hex must be valid hex (<= 1024 bytes).".into(),
                    },
                )
            }
        },
        _ => vec![0u8; 16],
    };

    match run_in_svm(&state.toolchain, &so_bytes, &state_before, &ix_data).await {
        Ok(resp) => (StatusCode::OK, Json(serde_json::json!(resp))),
        Err(err) => err_response(error_status_for(&err), err),
    }
}

pub fn build_router(state: Arc<AppState>) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);

    Router::new()
        .route("/health", get(handle_health))
        .route("/presets", get(handle_presets))
        .route("/check", post(handle_check))
        .route("/compile", post(handle_compile))
        .route("/run", post(handle_run))
        .layer(RequestBodyLimitLayer::new(MAX_HTTP_BODY_BYTES))
        .layer(cors)
        .with_state(state)
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
        .init();

    let bind = std::env::var("STUDIO_BIND").unwrap_or_else(|_| "127.0.0.1:4795".to_string());
    let per_min = std::env::var("STUDIO_RATE_LIMIT_PER_MIN")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(60);

    let state = Arc::new(AppState {
        toolchain: ToolchainConfig::from_env(),
        cache: CompilerCache::new(),
        rate_limiter: RateLimiter::new(per_min),
        started_at: Instant::now(),
    });

    if !state.toolchain.sandbox_active() && state.toolchain.allow_unsandboxed_dev {
        tracing::warn!(
            allow_unsandboxed_dev = true,
            bwrap_available = state.toolchain.bwrap_available(),
            use_bwrap = state.toolchain.use_bwrap,
            "SECURITY WARNING: STUDIO_ALLOW_UNSANDBOXED_DEV=1 is enabled; untrusted compiler and SVM workloads will run WITHOUT bubblewrap isolation! Never use in production."
        );
    } else if !state.toolchain.can_execute() {
        tracing::error!(
            bwrap_available = state.toolchain.bwrap_available(),
            use_bwrap = state.toolchain.use_bwrap,
            "SANDBOX_UNAVAILABLE: bubblewrap (/usr/bin/bwrap) is missing and STUDIO_ALLOW_UNSANDBOXED_DEV is not set; /check, /compile, and /run will fail closed with HTTP 503."
        );
    }

    tracing::info!(
        bind = %bind,
        blood_ready = state.toolchain.blood_available(),
        solana_llvm_ready = state.toolchain.solana_llvm_available(),
        svm_ready = state.toolchain.svm_available(),
        bwrap_available = state.toolchain.bwrap_available(),
        bwrap_enabled = state.toolchain.use_bwrap,
        sandboxed = state.toolchain.sandbox_active(),
        allow_unsandboxed_dev = state.toolchain.allow_unsandboxed_dev,
        "Blood Studio compiler microservice starting"
    );

    let listener = tokio::net::TcpListener::bind(&bind)
        .await
        .expect("failed to bind STUDIO_BIND listener");
    axum::serve(
        listener,
        build_router(state).into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
    .expect("blood-studio server exited with error");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compiler::{
        annotate_objdump, compute_cache_key, murmur3_32, parse_blood_diagnostics, retarget_ir,
        validate_source,
    };
    use axum::body::{to_bytes, Body};
    use http::Request;
    use tower::ServiceExt;

    fn test_state(per_min: usize) -> Arc<AppState> {
        Arc::new(AppState {
            toolchain: ToolchainConfig::from_env(),
            cache: CompilerCache::new(),
            rate_limiter: RateLimiter::new(per_min),
            started_at: Instant::now(),
        })
    }

    #[test]
    fn validator_rejects_allow_ffi_escalation() {
        let evil = r#"
            namespace studio
            // Trying to inject allow_ffi: true
            pub fn main() { let _ = "allow_ffi: true" }
        "#;
        let err = validate_source(evil).unwrap_err();
        assert_eq!(err.code, "sandbox_forbidden_token");
        assert!(err.message.contains("allow_ffi"));
    }

    #[test]
    fn validator_rejects_forbidden_syscalls_and_host_apis() {
        let bad_syscall = r#"
            namespace studio
            priv extern service Host {
                fn exec(cmd: u64) -> u64 = "system"
            }
        "#;
        let err = validate_source(bad_syscall).unwrap_err();
        assert_eq!(err.code, "forbidden_syscall");
        assert!(err.message.contains("system"));

        let bad_libc = "namespace studio\npub fn main() needs { std.os.Libc } {}";
        assert_eq!(validate_source(bad_libc).unwrap_err().code, "sandbox_forbidden_token");

        let bad_fs = "namespace studio\npub fn main() needs { std.sys.Fs } {}";
        assert_eq!(validate_source(bad_fs).unwrap_err().code, "sandbox_forbidden_token");

        let bad_import = "import other.pkg\nnamespace studio\npub fn main() {}";
        assert_eq!(validate_source(bad_import).unwrap_err().code, "forbidden_import");

        let bad_export = "namespace studio\n@export(\"main_override\")\npub fn x() -> u64 { 0 }";
        assert_eq!(validate_source(bad_export).unwrap_err().code, "forbidden_export");
    }

    #[test]
    fn validator_rejects_oversized_input() {
        let oversized = "a".repeat(MAX_SOURCE_BYTES + 1);
        let err = validate_source(&oversized).unwrap_err();
        assert_eq!(err.code, "source_too_large");
    }

    #[test]
    fn validator_accepts_all_presets_and_forces_empty_caps() {
        assert_eq!(presets::all_presets().len(), 6);
        for preset in presets::all_presets() {
            let v = validate_source(preset.safe_source)
                .unwrap_or_else(|e| panic!("preset {} safe source failed validation: {:?}", preset.id, e));
            assert!(
                v.package_manifest.contains("caps: []"),
                "generated manifest for {} must force caps: []",
                preset.id
            );
            assert!(v.ffi_symbols.contains(&"entrypoint".to_string()));
            if let Some(exp) = preset.exploit_source {
                let ev = validate_source(exp).unwrap_or_else(|e| {
                    panic!("preset {} exploit source must pass sandbox to reach Blood checker: {:?}", preset.id, e)
                });
                assert!(ev.package_manifest.contains("caps: []"));
            }
        }
    }

    #[test]
    fn sha256_cache_key_is_deterministic_and_sensitive() {
        let k1 = compute_cache_key("compile", "namespace studio\npub fn main() {}", "");
        let k2 = compute_cache_key("compile", "namespace studio\npub fn main() {}", "");
        let k3 = compute_cache_key("check", "namespace studio\npub fn main() {}", "");
        let k4 = compute_cache_key("compile", "namespace studio\npub fn main() { }", "");
        assert_eq!(k1.len(), 64);
        assert_eq!(k1, k2);
        assert_ne!(k1, k3);
        assert_ne!(k1, k4);
    }

    #[test]
    fn murmur3_hashes_and_objdump_annotator_handle_signed_and_unsigned() {
        assert_eq!(murmur3_32("abort"), 0xb6fc_1a11);
        assert_eq!(murmur3_32("sol_memcpy_"), 0x717c_c4a3);
        assert_eq!(murmur3_32("sol_invoke_signed_c"), 0xa22b_9c85);
        assert_eq!(murmur3_32("sol_try_find_program_address"), 0x4850_4a38);

        let sample = "\
100000030: 85 00 00 00 11 1a fc b6     \tcall -0x4903e5ef
100000038: 85 00 00 00 85 9c 2b a2     \tcall -0x5dd4637b
100000040: 85 00 00 00 38 4a 50 48     \tcall 0x48504a38
";
        let (annotated, refs) = annotate_objdump(sample);
        assert!(annotated.contains("; 0xb6fc1a11 -> abort"));
        assert!(annotated.contains("; 0xa22b9c85 -> sol_invoke_signed_c"));
        assert!(annotated.contains("; 0x48504a38 -> sol_try_find_program_address"));
        assert_eq!(refs.len(), 3);
    }

    #[test]
    fn ir_retargeter_strips_host_runtime_and_hooks_trap() {
        let sample = r#"target triple = "aarch64-unknown-linux-gnu"
@llvm.global_ctors = appending global [1 x { i32, ptr, ptr }] zeroinitializer
@__blood_rt_tls = thread_local global [64 x i64] zeroinitializer
declare void @__blood_trap_bounds(i64)
declare void @__blood_export_enter()
define i64 @entrypoint(i64 %p0) align 8 #0 {
  %t = call ptr @llvm.threadlocal.address.p0(ptr @__blood_rt_tls)
  ret i64 0
}
attributes #0 = { "target-cpu"="generic" "frame-pointer"="non-leaf" }
"#;
        let out = retarget_ir(sample);
        assert!(!out.contains("@llvm.global_ctors"));
        assert!(!out.contains("thread_local"));
        assert!(!out.contains("target-cpu"));
        assert!(!out.contains("align 8"));
        assert!(out.contains("define internal void @__blood_trap_bounds(i64) {\n  call void @abort()\n  unreachable\n}"));
        assert!(out.contains("define internal void @__blood_export_enter() {\n  ret void\n}"));
        assert!(out.contains("getelementptr i8, ptr @__blood_rt_tls, i64 0"));
        assert!(out.contains("attributes #0 = { minsize optsize"));
    }

    #[test]
    fn diagnostic_parser_extracts_blood_code_line_and_hint() {
        let raw = vec![
            "[access] rejected linear_not_consumed: linear value `receipt` must be consumed before scope exit (studio:studio.run_flash_loan) at main.blood:51:19 (expr 19)\n  --> main.blood:51:19\n   |\n51 |     let receipt = borrow_flash(vault_at, amount, 9)?\n  hint: consume `receipt` on every exit path".to_string(),
        ];
        let parsed = parse_blood_diagnostics(&raw);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].stage, "access");
        assert_eq!(parsed[0].code, "linear_not_consumed");
        assert_eq!(parsed[0].line, Some(51));
        assert_eq!(parsed[0].column, Some(19));
        assert!(parsed[0].hint.as_deref().unwrap().contains("consume `receipt`"));
    }

    #[test]
    fn rate_limiter_enforces_per_ip_quota() {
        let limiter = RateLimiter::new(2);
        let ip = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1));
        let t0 = Instant::now();
        assert!(limiter.allow(ip, t0));
        assert!(limiter.allow(ip, t0 + Duration::from_secs(1)));
        assert!(!limiter.allow(ip, t0 + Duration::from_secs(2)));
        assert!(limiter.allow(ip, t0 + Duration::from_secs(61)));
    }

    #[tokio::test]
    async fn api_routes_health_presets_and_sandbox_rejection() {
        let app = build_router(test_state(30));

        // GET /health
        let resp = app
            .clone()
            .oneshot(Request::builder().uri("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = to_bytes(resp.into_body(), 64 * 1024).await.unwrap();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["ok"], true);
        assert_eq!(json["service"], "blood-studio");

        // GET /presets
        let resp = app
            .clone()
            .oneshot(Request::builder().uri("/presets").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = to_bytes(resp.into_body(), 256 * 1024).await.unwrap();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["presets"].as_array().unwrap().len(), 6);

        // POST /check rejects allow_ffi: true with 400
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/check")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"source":"namespace s\n// allow_ffi: true\npub fn main() {}"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

        // POST /compile rejects oversized source (>32 KB) with 413
        let big = serde_json::json!({ "source": "x".repeat(MAX_SOURCE_BYTES + 10) }).to_string();
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/compile")
                    .header("content-type", "application/json")
                    .body(Body::from(big))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);

        // POST /run rejects invalid ELF with 400
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/run")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"so_base64":"bm90LWFuLWVsZg=="}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn api_routes_return_503_sandbox_unavailable_when_bwrap_missing() {
        let mut toolchain = ToolchainConfig::from_env_lookup(|_| None);
        toolchain.use_bwrap = true;
        toolchain.bwrap_bin = None;
        toolchain.allow_unsandboxed_dev = false;

        let state = Arc::new(AppState {
            toolchain,
            cache: CompilerCache::new(),
            rate_limiter: RateLimiter::new(30),
            started_at: Instant::now(),
        });
        let app = build_router(state);

        let valid_src = serde_json::json!({
            "source": "namespace studio\n@export(\"entrypoint\")\npub fn entrypoint(input: u64) -> u64 { input }\npub fn main() {}\n"
        })
        .to_string();

        for uri in ["/check", "/compile", "/run"] {
            let resp = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri(uri)
                        .header("content-type", "application/json")
                        .body(Body::from(valid_src.clone()))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::SERVICE_UNAVAILABLE,
                "{uri} must fail closed with HTTP 503 when bwrap is unavailable"
            );
            let body = to_bytes(resp.into_body(), 64 * 1024).await.unwrap();
            let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(json["code"], SANDBOX_UNAVAILABLE_CODE);
            assert!(
                json["error"]
                    .as_str()
                    .unwrap_or("")
                    .contains("SANDBOX_UNAVAILABLE"),
                "{uri} error body must include SANDBOX_UNAVAILABLE"
            );
        }
    }

    #[tokio::test]
    async fn live_compiler_and_svm_end_to_end_when_toolchain_installed() {
        let state = test_state(60);
        if !state.toolchain.blood_available() || !state.toolchain.solana_llvm_available() {
            return;
        }
        let flash = presets::find_preset("linear-flash-loan").unwrap();

        // 1. Safe flash loan compiles cleanly inside bubblewrap and hits cache on second compile
        let c1 = compile_source(&state.toolchain, &state.cache, flash.safe_source)
            .await
            .expect("safe flash loan should compile");
        assert!(c1.ok);
        assert!(!c1.cache_hit);
        if state.toolchain.sandbox_active() {
            assert!(c1.sandboxed, "live compile must run sandboxed when bwrap is active");
            assert_eq!(c1.mode, "live_sandboxed");
        }
        assert!(c1.elf_size_bytes > 500 && c1.elf_size_bytes < 2048);
        assert!(c1.annotated_disassembly.contains("0xb6fc1a11 -> abort"));

        let c2 = compile_source(&state.toolchain, &state.cache, flash.safe_source)
            .await
            .expect("cached compile should succeed");
        assert!(c2.cache_hit);
        assert!(c2.elapsed_ms <= 5, "cache hit took {} ms", c2.elapsed_ms);

        // 2. Exploit flash loan is refused at compile time with linear_not_consumed
        let exp = check_source(&state.toolchain, &state.cache, flash.exploit_source.unwrap())
            .await
            .expect("exploit check should complete");
        assert!(!exp.ok);
        assert_eq!(exp.diagnostics[0].code, "linear_not_consumed");

        // 3. Compiled .so executes inside Blood SVM (within bwrap) when svm binary is present
        if state.toolchain.svm_available() {
            let so_bytes = base64::engine::general_purpose::STANDARD
                .decode(&c1.so_base64)
                .unwrap();
            let state_before = hex::decode(flash.state_before_hex).unwrap();
            let ix_data = hex::decode(flash.ix_data_hex).unwrap();
            let run = run_in_svm(&state.toolchain, &so_bytes, &state_before, &ix_data)
                .await
                .expect("Blood SVM execution should succeed");
            assert!(run.ok);
            if state.toolchain.sandbox_active() {
                assert!(run.sandboxed, "live SVM run must execute sandboxed when bwrap is active");
                assert_eq!(run.mode, "live_sandboxed");
            }
            assert_eq!(run.return_code, 0);
            assert!(run.compute_units > 0 && run.compute_units < 500);
        }
    }
}
