use base64::Engine;
use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};
use tempfile::TempDir;
use tokio::process::Command;

use crate::queue::{Place, Turn};

pub const BLOOD_VERSION: &str = "0.0.28";
pub const MAX_SOURCE_BYTES: usize = 32 * 1024;
pub const MAX_ELF_BYTES: usize = 256 * 1024;
pub const MAX_CMD_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
/// How long one step of the pipeline may run. A build takes 2 to 5 seconds, and more than 10 when the machine is busy.
pub const HARD_TIMEOUT: Duration = Duration::from_secs(20);
/// What one process of the pipeline may take of the machine. The compiler needs a third of this memory. Its addresses are
/// not limited: it reserves 2 GB of them and uses few.
pub const PROCESS_LIMITS: &[&str] = &["--data=1073741824", "--cpu=20", "--fsize=67108864", "--core=0"];
pub const MAX_CACHE_ENTRIES: usize = 256;
pub const SANDBOX_UNAVAILABLE_CODE: &str = "SANDBOX_UNAVAILABLE";
pub const SANDBOX_UNAVAILABLE_MESSAGE: &str =
    "SANDBOX_UNAVAILABLE: bubblewrap (/usr/bin/bwrap) is required; refusing unsandboxed execution";

/// Builds the source, which has been checked before. The compiler needs what it knows of its library for that, k2-std in its
/// cache: the image has it (deploy/studio/Dockerfile), and a build takes half a second of the processor. Without it, it would take
/// 30. Then a check in the same sandbox comes first, whose work the build finds in the cache, and both take two seconds.
const BUILD: &str = r#"[ -d "$HOME/.cache/blood/k2-std" ] || "$0" check >&2 || exit; exec "$0" build "$@""#;

/// Exact sBPF v3 linker script matching Solana's official v3 program layout.
pub const PROGRAM_LD: &str = r#"/* The shape of a program of version 3, as in Solana's own compiler. */
SECTIONS
{
  .rodata 0x000000000 : SUBALIGN(8) {
    BYTE(0);
    *(.rodata*)
    *(.data.rel.ro*)
    . = ALIGN(8);
  } :rodata
  .text 0x100000000 : {
     *(.text*)
  } :text
  /DISCARD/ : {
      *(.comment*)
      *(.eh_frame*)
      *(*hash*)
      *(.bss*)
      *(.data*)
      *(.rel.dyn*)
      *(.dynamic)
      *(.dynsym)
      *(.dynstr)
    }
}

PHDRS
{
  rodata PT_LOAD FLAGS(4);
  text PT_LOAD FLAGS(1);
  other PT_NULL FLAGS(0);
}
"#;

/// Strictly whitelisted Solana sBPF syscalls permitted inside Blood Studio programs.
pub const ALLOWED_SYSCALLS: &[&str] = &[
    "entrypoint",
    "abort",
    "sol_panic_",
    "sol_log_",
    "sol_log_64_",
    "sol_log_compute_units_",
    "sol_log_pubkey",
    "sol_log_data",
    "sol_invoke_signed_c",
    "sol_invoke_signed_rust",
    "sol_try_find_program_address",
    "sol_create_program_address",
    "sol_memcpy_",
    "sol_memmove_",
    "sol_memset_",
    "sol_memcmp_",
    "sol_sha256",
    "sol_keccak256",
    "sol_sha512",
    "sol_blake3",
    "sol_set_return_data",
    "sol_get_return_data",
    "sol_get_stack_height",
    "sol_get_processed_sibling_instruction",
    "sol_get_sysvar",
    "sol_get_clock_sysvar",
    "sol_get_rent_sysvar",
    "sol_get_epoch_schedule_sysvar",
    "sol_get_epoch_rewards_sysvar",
    "sol_get_last_restart_slot",
    "sol_get_epoch_stake",
    "sol_secp256k1_recover",
    "sol_poseidon",
    "sol_curve_validate_point",
    "sol_curve_group_op",
    "sol_curve_multiscalar_mul",
    "sol_alt_bn128_group_op",
    "sol_alt_bn128_compression",
    "sol_alloc_free_",
];

/// Forbidden tokens that indicate FFI escalation, host OS escape, or unsupported import directives.
const FORBIDDEN_PATTERNS: &[(&str, &str)] = &[
    ("allow_ffi", "manifest escalation `allow_ffi` is forbidden in Blood Studio"),
    ("allow_callbacks", "manifest escalation `allow_callbacks` is forbidden in Blood Studio"),
    ("std.os.Libc", "direct `std.os.Libc` host FFI is forbidden in Blood Studio"),
    ("std.os.unix", "direct `std.os.unix` access is forbidden in Blood Studio"),
    ("std.os.win", "direct `std.os.win` access is forbidden in Blood Studio"),
    ("std.sys.Process", "host `std.sys.Process` spawning is forbidden in Blood Studio"),
    ("std.sys.Fs", "host `std.sys.Fs` filesystem access is forbidden in Blood Studio"),
    ("std.sys.Net", "host `std.sys.Net` network access is forbidden in Blood Studio"),
    ("std.sys.Host", "ambient `std.sys.Host` wiring is forbidden in Blood Studio"),
    ("std.sys.Threads", "host `std.sys.Threads` access is forbidden in Blood Studio"),
    ("std.tasks.PoolTasks", "host thread-pool capability is forbidden in Blood Studio"),
    ("std.rt.", "internal runtime hook `std.rt.*` is forbidden in Blood Studio"),
    ("@c_fn", "raw `@c_fn` foreign callback attribute is forbidden in Blood Studio"),
    ("@objc_block", "raw `@objc_block` attribute is forbidden in Blood Studio"),
    ("include_bytes", "filesystem `include_bytes` is forbidden in Blood Studio"),
    ("include_str", "filesystem `include_str` is forbidden in Blood Studio"),
];

#[derive(Debug, Clone)]
pub struct ToolchainConfig {
    pub blood_bin: PathBuf,
    pub llvm_bin: PathBuf,
    pub solana_llvm_bin: PathBuf,
    pub svm_bin: PathBuf,
    pub bwrap_bin: Option<PathBuf>,
    pub use_bwrap: bool,
    pub allow_unsandboxed_dev: bool,
}

impl ToolchainConfig {
    pub fn from_env() -> Self {
        Self::from_env_lookup(|key| std::env::var(key).ok())
    }

    pub fn from_env_lookup<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let home = lookup("HOME").unwrap_or_else(|| "/tmp".to_string());
        let blood_bin = lookup("BLOOD_BIN")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(format!("{home}/.blood/bin/blood")));
        let llvm_bin = lookup("LLVM_BIN")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/usr/bin"));
        let solana_llvm_bin = lookup("SOLANA_LLVM_BIN")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(format!("{home}/.cache/solana/v1.57/platform-tools/llvm/bin"))
            });
        let svm_bin = lookup("SVM_BIN")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(format!("{home}/.cache/blood-svm/runtime/bin/svm")));
        let bwrap_path = lookup("STUDIO_BWRAP_BIN")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/usr/bin/bwrap"));
        let bwrap_bin = if bwrap_path.exists() { Some(bwrap_path) } else { None };
        // Fail-closed default: bubblewrap sandboxing is ON by default.
        let use_bwrap = lookup("STUDIO_USE_BWRAP")
            .map(|v| !matches!(v.to_ascii_lowercase().as_str(), "0" | "false" | "no"))
            .unwrap_or(true);
        // Unsandboxed execution is strictly opt-in for local dev ONLY.
        let allow_unsandboxed_dev = lookup("STUDIO_ALLOW_UNSANDBOXED_DEV")
            .map(|v| v == "1")
            .unwrap_or(false);

        Self {
            blood_bin,
            llvm_bin,
            solana_llvm_bin,
            svm_bin,
            bwrap_bin,
            use_bwrap,
            allow_unsandboxed_dev,
        }
    }

    pub fn blood_available(&self) -> bool {
        self.blood_bin.exists()
    }

    pub fn solana_llvm_available(&self) -> bool {
        self.solana_llvm_bin.join("clang").exists()
            && self.solana_llvm_bin.join("ld.lld").exists()
            && self.solana_llvm_bin.join("llvm-objdump").exists()
    }

    pub fn svm_available(&self) -> bool {
        self.svm_bin.exists()
    }

    pub fn bwrap_available(&self) -> bool {
        self.bwrap_bin.as_ref().is_some_and(|p| p.exists())
    }

    pub fn sandbox_active(&self) -> bool {
        self.use_bwrap && self.bwrap_available()
    }

    pub fn can_execute(&self) -> bool {
        self.sandbox_active() || self.allow_unsandboxed_dev
    }

    pub fn execution_mode(&self) -> &'static str {
        if self.sandbox_active() {
            "live_sandboxed"
        } else {
            "live_unsandboxed_dev"
        }
    }

    /// Fail-closed sandbox policy check before launching any compiler or SVM subprocess.
    pub fn resolve_sandbox(&self) -> Result<Option<&Path>, ValidationError> {
        if self.use_bwrap {
            if let Some(bwrap) = self.bwrap_bin.as_deref().filter(|p| p.exists()) {
                return Ok(Some(bwrap));
            }
            if self.allow_unsandboxed_dev {
                return Ok(None);
            }
            return Err(ValidationError {
                code: SANDBOX_UNAVAILABLE_CODE.to_string(),
                message: SANDBOX_UNAVAILABLE_MESSAGE.to_string(),
            });
        }

        if self.allow_unsandboxed_dev {
            Ok(None)
        } else {
            Err(ValidationError {
                code: SANDBOX_UNAVAILABLE_CODE.to_string(),
                message: SANDBOX_UNAVAILABLE_MESSAGE.to_string(),
            })
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedSource {
    pub entry_pkg: String,
    pub ffi_symbols: Vec<String>,
    pub package_manifest: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ValidationError {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiagnosticItem {
    pub stage: String,
    pub code: String,
    pub message: String,
    pub line: Option<u32>,
    pub column: Option<u32>,
    pub snippet: Option<String>,
    pub hint: Option<String>,
    pub raw: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckResponse {
    pub ok: bool,
    pub elapsed_ms: u64,
    pub cache_hit: bool,
    pub sha256: String,
    pub blood_version: String,
    pub diagnostics: Vec<DiagnosticItem>,
    pub mode: String,
    pub sandboxed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IrStats {
    pub globals_count: usize,
    pub tls_count: usize,
    pub function_count: usize,
    pub ir_lines: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ElfSection {
    pub name: String,
    pub address: String,
    pub offset: u64,
    pub size: u64,
    pub flags: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyscallRef {
    pub hash_hex: String,
    pub name: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompileResponse {
    pub ok: bool,
    pub elapsed_ms: u64,
    pub cache_hit: bool,
    pub sha256: String,
    pub blood_version: String,
    pub llvm_ir: String,
    pub ir_stats: IrStats,
    pub disassembly: String,
    pub annotated_disassembly: String,
    pub syscalls_used: Vec<SyscallRef>,
    pub elf_sections: Vec<ElfSection>,
    pub elf_size_bytes: usize,
    pub text_size_bytes: u64,
    pub rodata_size_bytes: u64,
    pub so_base64: String,
    pub diagnostics: Vec<DiagnosticItem>,
    pub error: Option<String>,
    pub mode: String,
    pub sandboxed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountDeltaEntry {
    pub label: String,
    pub offset: usize,
    pub before: u64,
    pub after: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunResponse {
    pub ok: bool,
    pub elapsed_ms: u64,
    pub compute_units: u64,
    pub compute_budget: u64,
    pub return_code: u64,
    pub outcome: String,
    pub logs: Vec<String>,
    pub account_delta: Vec<AccountDeltaEntry>,
    pub error: Option<String>,
    pub mode: String,
    pub sandboxed: bool,
}

pub struct CompilerCache {
    pub checks: DashMap<String, CheckResponse>,
    pub compiles: DashMap<String, CompileResponse>,
}

impl CompilerCache {
    pub fn new() -> Self {
        Self {
            checks: DashMap::new(),
            compiles: DashMap::new(),
        }
    }

    pub fn len(&self) -> usize {
        self.checks.len() + self.compiles.len()
    }

    fn check(&self, key: &str, started: Instant) -> Option<CheckResponse> {
        let known = self.checks.get(key)?.clone();
        Some(CheckResponse { cache_hit: true, elapsed_ms: started.elapsed().as_millis() as u64, ..known })
    }

    fn compile(&self, key: &str, started: Instant) -> Option<CompileResponse> {
        let known = self.compiles.get(key)?.clone();
        Some(CompileResponse { cache_hit: true, elapsed_ms: started.elapsed().as_millis() as u64, ..known })
    }

    pub fn insert_check(&self, key: String, val: CheckResponse) {
        if self.checks.len() >= MAX_CACHE_ENTRIES {
            if let Some(first) = self.checks.iter().next().map(|e| e.key().clone()) {
                self.checks.remove(&first);
            }
        }
        self.checks.insert(key, val);
    }

    pub fn insert_compile(&self, key: String, val: CompileResponse) {
        if self.compiles.len() >= MAX_CACHE_ENTRIES {
            if let Some(first) = self.compiles.iter().next().map(|e| e.key().clone()) {
                self.compiles.remove(&first);
            }
        }
        self.compiles.insert(key, val);
    }
}

/// Deterministic SHA-256 content-addressed cache key.
pub fn compute_cache_key(stage: &str, source: &str, extra: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"blood-studio-v1\0");
    hasher.update(stage.as_bytes());
    hasher.update(b"\0");
    hasher.update(BLOOD_VERSION.as_bytes());
    hasher.update(b"\0");
    hasher.update(source.as_bytes());
    hasher.update(b"\0");
    hasher.update(extra.as_bytes());
    hex::encode(hasher.finalize())
}

/// Exact Solana 32-bit Murmur3 syscall hash.
pub fn murmur3_32(name: &str) -> u32 {
    let bytes = name.as_bytes();
    let mix = |k: u32| -> u32 { k.wrapping_mul(0xcc9e_2d51).rotate_left(15).wrapping_mul(0x1b87_3593) };
    let mut hash: u32 = 0;
    let whole = bytes.len() & !3;
    let mut i = 0;
    while i < whole {
        let k = u32::from_le_bytes([bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]]);
        hash = (hash ^ mix(k)).rotate_left(13).wrapping_mul(5).wrapping_add(0xe654_6b64);
        i += 4;
    }
    let mut tail: u32 = 0;
    let mut j = bytes.len();
    while j > whole {
        j -= 1;
        tail = (tail << 8) | (bytes[j] as u32);
    }
    hash ^= mix(tail) ^ (bytes.len() as u32);
    hash = (hash ^ (hash >> 16)).wrapping_mul(0x85eb_ca6b);
    hash = (hash ^ (hash >> 13)).wrapping_mul(0xc2b2_ae35);
    hash ^ (hash >> 16)
}

/// Resolves a 32-bit Murmur3 hash to its canonical Solana sBPF syscall name.
pub fn resolve_syscall_hash(hash: u32) -> Option<&'static str> {
    ALLOWED_SYSCALLS.iter().copied().find(|name| murmur3_32(name) == hash)
}

/// Annotates `llvm-objdump -d` output with resolved Solana Murmur3 syscalls and returns unique references.
pub fn annotate_objdump(disassembly: &str) -> (String, Vec<SyscallRef>) {
    let mut counts: std::collections::BTreeMap<(String, String), usize> = std::collections::BTreeMap::new();
    let mut out = String::with_capacity(disassembly.len() + 256);

    for line in disassembly.lines() {
        let mut annotated = line.to_string();
        if let Some(call_idx) = line.find("\tcall ") {
            let arg = line[call_idx + 6..].trim();
            let parsed_u32 = parse_sbf_call_imm(arg);
            if let Some(hash) = parsed_u32 {
                if let Some(name) = resolve_syscall_hash(hash) {
                    let hash_hex = format!("0x{hash:08x}");
                    *counts.entry((hash_hex.clone(), name.to_string())).or_insert(0) += 1;
                    annotated.push_str(&format!("  ; {hash_hex} -> {name}"));
                }
            }
        }
        out.push_str(&annotated);
        out.push('\n');
    }

    let refs = counts
        .into_iter()
        .map(|((hash_hex, name), count)| SyscallRef { hash_hex, name, count })
        .collect();
    (out, refs)
}

fn parse_sbf_call_imm(raw: &str) -> Option<u32> {
    let token = raw.split_whitespace().next()?;
    if let Some(hex_part) = token.strip_prefix("-0x") {
        let mag = u32::from_str_radix(hex_part, 16).ok()?;
        Some(0u32.wrapping_sub(mag))
    } else if let Some(hex_part) = token.strip_prefix("0x") {
        u32::from_str_radix(hex_part, 16).ok()
    } else if let Some(dec_part) = token.strip_prefix('-') {
        let mag = dec_part.parse::<u32>().ok()?;
        Some(0u32.wrapping_sub(mag))
    } else {
        token.parse::<u32>().ok()
    }
}

/// Validates user Blood source before touching the filesystem or invoking any compiler tool.
/// Enforces:
/// 1. 32 KB source size cap
/// 2. No NUL or disallowed control characters
/// 3. Zero forbidden imports / host capabilities / manifest FFI escalations
/// 4. Strict allowlist on every `extern service` C symbol (`= "symbol"`) and `@export("...")`
/// 5. Always generates a locked-down `package.blood` with `caps: []`
pub fn validate_source(source: &str) -> Result<ValidatedSource, ValidationError> {
    if source.trim().is_empty() {
        return Err(ValidationError {
            code: "empty_source".into(),
            message: "Source code cannot be empty.".into(),
        });
    }
    if source.len() > MAX_SOURCE_BYTES {
        return Err(ValidationError {
            code: "source_too_large".into(),
            message: format!(
                "Source size {} bytes exceeds the 32 KB ({} bytes) sandbox limit.",
                source.len(),
                MAX_SOURCE_BYTES
            ),
        });
    }
    if source.bytes().any(|b| b == 0 || (b < 0x20 && b != b'\n' && b != b'\r' && b != b'\t')) {
        return Err(ValidationError {
            code: "invalid_characters".into(),
            message: "Source contains disallowed control or NUL bytes.".into(),
        });
    }

    // Strip line comments for directive/import checks, while still checking raw source for manifest escalations.
    for &(needle, reason) in FORBIDDEN_PATTERNS {
        if source.contains(needle) {
            return Err(ValidationError {
                code: "sandbox_forbidden_token".into(),
                message: reason.to_string(),
            });
        }
    }

    let mut ffi_set: BTreeSet<String> = BTreeSet::new();
    ffi_set.insert("entrypoint".to_string());

    let mut in_extern_service = false;
    let mut extern_brace_depth: i32 = 0;

    for raw_line in source.lines() {
        let code_line = strip_line_comment(raw_line).trim();
        if code_line.is_empty() {
            continue;
        }

        // Blood has no import directive; reject Rust/JS/Python import attempts cleanly.
        if code_line.starts_with("import ") || code_line.starts_with("use ") || code_line.starts_with("#include") {
            return Err(ValidationError {
                code: "forbidden_import".into(),
                message: "External imports are forbidden in Blood Studio; Blood uses namespaces with zero ambient imports.".into(),
            });
        }

        // Inspect @export("...") attributes: only "entrypoint" is allowed.
        if let Some(idx) = code_line.find("@export(") {
            let rest = &code_line[idx + 8..];
            if let Some(sym) = extract_quoted_string(rest) {
                if sym != "entrypoint" {
                    return Err(ValidationError {
                        code: "forbidden_export".into(),
                        message: format!(
                            "Export symbol `{sym}` is not permitted; Solana programs may only export `entrypoint`."
                        ),
                    });
                }
            }
        }

        // Track `extern service { ... }` blocks and enforce strict Solana syscall allowlist.
        if code_line.contains("extern service") {
            in_extern_service = true;
            extern_brace_depth = 0;
        }
        if in_extern_service {
            for ch in code_line.chars() {
                if ch == '{' {
                    extern_brace_depth += 1;
                } else if ch == '}' {
                    extern_brace_depth -= 1;
                }
            }
            if let Some(eq_idx) = code_line.rfind('=') {
                let rhs = code_line[eq_idx + 1..].trim();
                if let Some(sym) = extract_quoted_string(rhs) {
                    if !ALLOWED_SYSCALLS.contains(&sym.as_str()) {
                        return Err(ValidationError {
                            code: "forbidden_syscall".into(),
                            message: format!(
                                "External FFI symbol `{sym}` is not in the Solana sBPF syscall allowlist."
                            ),
                        });
                    }
                    ffi_set.insert(sym);
                }
            }
            if extern_brace_depth <= 0 && code_line.contains('}') {
                in_extern_service = false;
            }
        }
    }

    let ffi_symbols: Vec<String> = ffi_set.into_iter().collect();
    let quoted_syms = ffi_symbols
        .iter()
        .map(|s| format!("\"{s}\""))
        .collect::<Vec<_>>()
        .join(", ");

    let entry_pkg = "studio".to_string();
    let package_manifest = format!(
        "Package {{\n    name: \"{entry_pkg}\"\n    version: \"0.1.0\"\n    toolchain: \"{BLOOD_VERSION}\"\n    caps: []\n    entry: \"{entry_pkg}.main\"\n    ffi: Ffi {{ symbols: [{quoted_syms}] }}\n}}\n"
    );

    Ok(ValidatedSource {
        entry_pkg,
        ffi_symbols,
        package_manifest,
    })
}

fn strip_line_comment(line: &str) -> &str {
    match line.find("//") {
        Some(idx) => &line[..idx],
        None => line,
    }
}

fn extract_quoted_string(s: &str) -> Option<String> {
    let start = s.find('"')?;
    let rest = &s[start + 1..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

/// Parses Blood 0.0.28 `--json check` diagnostic strings into structured diagnostics.
pub fn parse_blood_diagnostics(raw_diags: &[String]) -> Vec<DiagnosticItem> {
    raw_diags.iter().map(|raw| parse_one_diagnostic(raw)).collect()
}

fn parse_one_diagnostic(raw: &str) -> DiagnosticItem {
    let first_line = raw.lines().next().unwrap_or(raw).trim();
    let mut stage = "check".to_string();
    let mut code = "compiler_error".to_string();
    let mut message = first_line.to_string();

    if let Some(rest) = first_line.strip_prefix('[') {
        if let Some(bracket_end) = rest.find(']') {
            stage = rest[..bracket_end].to_string();
            let after_stage = rest[bracket_end + 1..].trim();
            let after_status = after_stage
                .strip_prefix("rejected ")
                .or_else(|| after_stage.strip_prefix("error "))
                .unwrap_or(after_stage);
            if let Some(colon) = after_status.find(':') {
                code = after_status[..colon].trim().to_string();
                message = after_status[colon + 1..].trim().to_string();
            }
        }
    }

    let mut line: Option<u32> = None;
    let mut column: Option<u32> = None;
    let mut snippet: Option<String> = None;
    let mut hint: Option<String> = None;

    for l in raw.lines().skip(1) {
        let trimmed = l.trim();
        if let Some(loc) = trimmed.strip_prefix("--> ") {
            let parts: Vec<&str> = loc.rsplitn(3, ':').collect();
            if parts.len() >= 2 {
                column = parts[0].trim().parse::<u32>().ok();
                line = parts[1].trim().parse::<u32>().ok();
            }
        } else if let Some(h) = trimmed.strip_prefix("hint:") {
            hint = Some(h.trim().to_string());
        } else if trimmed.contains(" | ") && !trimmed.starts_with('|') {
            snippet = Some(trimmed.to_string());
        }
    }

    DiagnosticItem {
        stage,
        code,
        message,
        line,
        column,
        snippet,
        hint,
        raw: raw.to_string(),
    }
}

/// Pure-Rust port of `amm/build.mjs` retargeting pass: strips Blood Linux host runtime hooks
/// (global ctors, TLS, arena globals, volatile stack saves, arm64 target attrs) for Solana sBPF v3.
pub fn retarget_ir(linked_ir: &str) -> String {
    let mut out = String::with_capacity(linked_ir.len() + 256);
    out.push_str("target datalayout = \"e-m:e-p:64:64-i64:64-n32:64-S128\"\n");

    for raw_line in linked_ir.lines() {
        if raw_line.starts_with("@llvm.global_ctors")
            || raw_line.starts_with("target triple")
            || raw_line.starts_with("target datalayout")
            || (raw_line.starts_with("declare ") && raw_line.contains("@llvm.threadlocal"))
        {
            continue;
        }

        if raw_line.starts_with("@__blood_rt_tls = ") {
            out.push_str("@__blood_rt_tls = internal constant [64 x i64] zeroinitializer\n");
            continue;
        }
        if raw_line.starts_with("@__blood_arena_wm = external ") {
            let ty = if raw_line.contains("global ptr") { "ptr" } else { "i64" };
            out.push_str(&format!("@__blood_arena_wm = internal constant {ty} zeroinitializer\n"));
            continue;
        }
        if raw_line.starts_with("@__blood_arena_base = external ") {
            let ty = if raw_line.contains("global ptr") { "ptr" } else { "i64" };
            out.push_str(&format!("@__blood_arena_base = internal constant {ty} zeroinitializer\n"));
            continue;
        }

        // Hook __blood_trap* -> abort(), and blame/export/arena hooks -> ret void
        if raw_line.starts_with("declare ") && raw_line.contains("@__blood_") {
            if let Some(replacement) = rewrite_blood_runtime_hook(raw_line) {
                out.push_str(&replacement);
                out.push('\n');
                continue;
            }
        }

        let mut line = raw_line.to_string();

        // Strip arm64 / host CPU attribute pairs
        for attr in [
            "target-cpu",
            "target-features",
            "tune-cpu",
            "probe-stack",
            "stack-probe-size",
            "frame-pointer",
        ] {
            line = strip_llvm_kv_attr(&line, attr);
        }

        // Zero bytes between functions are rejected by Solana's sBPF verifier.
        if line.starts_with("define ") && line.ends_with('{') {
            line = strip_define_align(&line);
            if line.contains("@\"blood$std.ffi.") || line.contains("@blood$std.ffi.") {
                if let Some(hash_pos) = line.rfind(" #") {
                    line.insert_str(hash_pos, " alwaysinline");
                }
            }
        }

        // Strip thread_local qualifiers
        line = strip_thread_local(&line);

        // Rewrite @llvm.threadlocal.address.p0 calls to direct GEP
        if line.contains("@llvm.threadlocal.address.p0(") {
            line = rewrite_threadlocal_intrinsic(&line);
        }

        // Remove volatile on %cs_save stack slots
        if line.contains("ptr %cs_save") {
            line = line
                .replace("store volatile ", "store ")
                .replace("load volatile ", "load ");
        }

        // Optimize all attribute groups for size (-Oz) to minimize Solana rent
        if line.starts_with("attributes #") {
            if let Some(idx) = line.find(" = {") {
                line.insert_str(idx + 4, " minsize optsize");
            }
        }

        out.push_str(&line);
        out.push('\n');
    }

    out.push_str("\ndeclare void @abort() noreturn\n");
    out
}

fn rewrite_blood_runtime_hook(line: &str) -> Option<String> {
    let at = line.find("@__blood_")?;
    let rest = &line[at..];
    let open = rest.find('(')?;
    let close = rest[open + 1..].find(')')? + open + 1;
    let name = &rest[..open];
    let params = &rest[open + 1..close];
    if name.starts_with("@__blood_trap") {
        Some(format!(
            "define internal void {name}({params}) {{\n  call void @abort()\n  unreachable\n}}"
        ))
    } else if name.starts_with("@__blood_blame")
        || name.starts_with("@__blood_export_enter")
        || name.starts_with("@__blood_export_leave")
        || name.starts_with("@__blood_arena_restore")
        || name.starts_with("@__blood_arena_foreign_exit")
    {
        Some(format!("define internal void {name}({params}) {{\n  ret void\n}}"))
    } else {
        None
    }
}

fn strip_llvm_kv_attr(line: &str, key: &str) -> String {
    let needle = format!("\"{key}\"=\"");
    let mut cur = line.to_string();
    while let Some(start) = cur.find(&needle) {
        let after_val_open = start + needle.len();
        if let Some(end_rel) = cur[after_val_open..].find('"') {
            let end = after_val_open + end_rel + 1;
            cur.replace_range(start..end, "");
        } else {
            break;
        }
    }
    cur
}

fn strip_define_align(line: &str) -> String {
    if let Some(idx) = line.find(" align ") {
        let after = &line[idx + 7..];
        let digits = after.bytes().take_while(|b| b.is_ascii_digit()).count();
        if digits > 0 {
            let mut s = line.to_string();
            s.replace_range(idx..idx + 7 + digits, "");
            return s;
        }
    }
    line.to_string()
}

fn strip_thread_local(line: &str) -> String {
    if !line.contains("thread_local") {
        return line.to_string();
    }
    let mut cur = line.to_string();
    while let Some(pos) = cur.find("thread_local") {
        let after = &cur[pos + 12..];
        if after.starts_with('(') {
            if let Some(close) = after.find(") ") {
                cur.replace_range(pos..pos + 12 + close + 2, "");
                continue;
            }
        } else if after.starts_with(' ') {
            cur.replace_range(pos..pos + 13, "");
            continue;
        }
        break;
    }
    cur
}

fn rewrite_threadlocal_intrinsic(line: &str) -> String {
    let Some(call_pos) = line.find("call ") else {
        return line.to_string();
    };
    let Some(intr_pos) = line[call_pos..].find("@llvm.threadlocal.address.p0(") else {
        return line.to_string();
    };
    let open = call_pos + intr_pos + "@llvm.threadlocal.address.p0(".len();
    let Some(close_rel) = line[open..].find(')') else {
        return line.to_string();
    };
    let arg_section = &line[open..open + close_rel];
    let Some(at_sym) = arg_section.find('@') else {
        return line.to_string();
    };
    let sym = arg_section[at_sym..].trim();
    let mut out = String::new();
    out.push_str(&line[..call_pos]);
    out.push_str(&format!("getelementptr i8, ptr {sym}, i64 0"));
    out.push_str(&line[open + close_rel + 1..]);
    out
}

/// Replaces `@syscall(` calls in optimized LLVM IR with direct Solana Murmur3 integer targets.
pub fn patch_ir_syscalls(ir: &str) -> String {
    let mut out = ir.to_string();
    for &name in ALLOWED_SYSCALLS {
        if name == "entrypoint" {
            continue;
        }
        let target = format!("@{name}(");
        if out.contains(&target) {
            let hash = murmur3_32(name);
            let replacement = format!("inttoptr (i64 {hash} to ptr)(");
            let mut next = String::with_capacity(out.len());
            for line in out.lines() {
                if line.contains("call ") && line.contains(&target) {
                    next.push_str(&line.replace(&target, &replacement));
                } else {
                    next.push_str(line);
                }
                next.push('\n');
            }
            out = next;
        }
    }
    out
}

pub fn measure_ir_stats(ir: &str) -> IrStats {
    let mut globals_count = 0usize;
    let mut tls_count = 0usize;
    let mut function_count = 0usize;
    let mut ir_lines = 0usize;
    for line in ir.lines() {
        ir_lines += 1;
        if line.starts_with('@') && line.contains(" global ") {
            globals_count += 1;
        }
        if line.contains("thread_local") {
            tls_count += 1;
        }
        if line.starts_with("define ") {
            function_count += 1;
        }
    }
    IrStats {
        globals_count,
        tls_count,
        function_count,
        ir_lines,
    }
}

pub fn parse_readelf_sections(readelf_out: &str) -> Vec<ElfSection> {
    let mut sections = Vec::new();
    for line in readelf_out.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('[') {
            continue;
        }
        let Some(close) = trimmed.find(']') else { continue };
        let after = trimmed[close + 1..].trim();
        let cols: Vec<&str> = after.split_whitespace().collect();
        if cols.len() < 7 {
            continue;
        }
        let name = cols[0];
        if !name.starts_with('.') {
            continue;
        }
        let address = format!("0x{}", cols[2]);
        let offset = u64::from_str_radix(cols[3], 16).unwrap_or(0);
        let size = u64::from_str_radix(cols[4], 16).unwrap_or(0);
        let flags = if cols.len() >= 8 && cols[6].chars().all(|c| c.is_ascii_alphabetic()) {
            cols[6].to_string()
        } else {
            "-".to_string()
        };
        sections.push(ElfSection {
            name: name.to_string(),
            address,
            offset,
            size,
            flags,
        });
    }
    sections
}

pub fn build_bwrap_args(
    cfg: &ToolchainConfig,
    program: &Path,
    args: &[&str],
    cwd: &Path,
) -> Vec<String> {
    let mut out: Vec<String> = vec![
        "--unshare-all".into(),
        "--unshare-net".into(),
        "--die-with-parent".into(),
        "--new-session".into(),
        // Drop every capability inside the user namespace too. bwrap runs the build as a fake root
        // in its own userns, where caps mean nothing on the host; dropping them is one more wall in
        // case a later kernel ever lets one of those caps reach out.
        "--cap-drop".into(), "ALL".into(),
        "--ro-bind".into(), "/usr".into(), "/usr".into(),
        "--ro-bind".into(), "/lib".into(), "/lib".into(),
        "--ro-bind".into(), "/bin".into(), "/bin".into(),
        "--proc".into(), "/proc".into(),
        "--dev".into(), "/dev".into(),
        "--tmpfs".into(), "/tmp".into(),
    ];

    if Path::new("/lib64").exists() {
        out.extend(["--ro-bind".into(), "/lib64".into(), "/lib64".into()]);
    }
    if Path::new("/etc/ld.so.cache").exists() {
        out.extend(["--ro-bind".into(), "/etc/ld.so.cache".into(), "/etc/ld.so.cache".into()]);
    }

    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    let mut ro_binds: BTreeSet<PathBuf> = BTreeSet::new();
    for candidate in [
        PathBuf::from(format!("{home}/.blood")),
        PathBuf::from(format!("{home}/.cache/solana")),
        PathBuf::from(format!("{home}/.cache/blood-svm")),
    ] {
        if candidate.exists() {
            ro_binds.insert(candidate);
        }
    }

    for extra_path in [
        cfg.blood_bin.parent().map(|p| p.to_path_buf()),
        Some(cfg.llvm_bin.clone()),
        Some(cfg.solana_llvm_bin.clone()),
        cfg.svm_bin.parent().map(|p| p.to_path_buf()),
        program.parent().map(|p| p.to_path_buf()),
    ]
    .into_iter()
    .flatten()
    {
        if extra_path.exists()
            && !extra_path.starts_with("/usr")
            && !extra_path.starts_with("/bin")
            && !extra_path.starts_with("/lib")
            && !extra_path.starts_with("/lib64")
            && !extra_path.starts_with("/tmp")
            && !extra_path.starts_with(cwd)
            && !ro_binds.iter().any(|existing| extra_path.starts_with(existing))
        {
            ro_binds.insert(extra_path);
        }
    }

    for dir in ro_binds {
        let s = dir.to_string_lossy().to_string();
        out.extend(["--ro-bind".into(), s.clone(), s]);
    }

    // Mount Blood's precompiled stdlib cache as a read-only lowerdir with an ephemeral
    // in-memory tmpfs upperdir so untrusted builds get fast cache reads without ever
    // mutating host cache state.
    let blood_cache = PathBuf::from(format!("{home}/.cache/blood"));
    if blood_cache.exists() {
        let s = blood_cache.to_string_lossy().to_string();
        out.extend(["--overlay-src".into(), s.clone(), "--tmp-overlay".into(), s]);
    }

    let cwd_s = cwd.to_string_lossy().to_string();
    out.extend([
        "--bind".into(), cwd_s.clone(), cwd_s.clone(),
        "--chdir".into(), cwd_s,
        "--clearenv".into(),
        "--setenv".into(), "PATH".into(), "/usr/bin:/bin".into(),
        "--setenv".into(), "TMPDIR".into(), "/tmp".into(),
        "--setenv".into(), "HOME".into(), home,
        // There is no network in here, and Blood does not even start git or curl to look for one.
        "--setenv".into(), "BLOOD_OFFLINE".into(), "1".into(),
        "--".into(),
        "/usr/bin/prlimit".into(),
    ]);
    out.extend(PROCESS_LIMITS.iter().map(|s| (*s).to_string()));
    out.push("--".into());
    out.push(program.to_string_lossy().to_string());
    out.extend(args.iter().map(|s| (*s).to_string()));
    out
}

async fn read_pipe_bounded<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    limit: usize,
) -> std::io::Result<(Vec<u8>, bool)> {
    use std::pin::Pin;
    use std::task::Poll;
    use tokio::io::ReadBuf;

    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let n = std::future::poll_fn(|cx| {
            let mut rb = ReadBuf::new(&mut chunk);
            match Pin::new(&mut reader).poll_read(cx, &mut rb) {
                Poll::Pending => Poll::Pending,
                Poll::Ready(Ok(())) => Poll::Ready(Ok(rb.filled().len())),
                Poll::Ready(Err(e)) => Poll::Ready(Err(e)),
            }
        })
        .await?;
        if n == 0 {
            return Ok((buf, false));
        }
        let remaining = limit.saturating_sub(buf.len());
        if n > remaining {
            buf.extend_from_slice(&chunk[..remaining]);
            return Ok((buf, true));
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

/// What ran in the sandbox could write to the folder of its program, so a name in there may be a link to anywhere by now, or a pipe that
/// never ends. The service, which stands outside, reads plain files only and never writes through a link.
fn read_own(path: &Path, failure_code: &str) -> Result<Vec<u8>, ValidationError> {
    std::fs::symlink_metadata(path)
        .and_then(|meta| if meta.is_file() { std::fs::read(path) } else { Err(std::io::Error::other("not a plain file")) })
        .map_err(|e| ValidationError { code: failure_code.into(), message: e.to_string() })
}

fn write_own(path: &Path, text: &str) -> Result<(), ValidationError> {
    let _ = std::fs::remove_file(path);
    std::fs::File::create_new(path)
        .and_then(|mut file| file.write_all(text.as_bytes()))
        .map_err(|e| ValidationError { code: "sandbox_io".into(), message: e.to_string() })
}

/// Nothing of a visitor runs without a place.
async fn run_cmd_timeout(
    cfg: &ToolchainConfig,
    _place: &Place,
    program: &Path,
    args: &[&str],
    cwd: &Path,
    failure_code: &str,
) -> Result<(i32, String, String), ValidationError> {
    let bwrap_opt = cfg.resolve_sandbox()?;

    let mut cmd = match bwrap_opt {
        Some(bwrap) => {
            let mut c = Command::new(bwrap);
            c.args(build_bwrap_args(cfg, program, args, cwd));
            c
        }
        None => {
            let mut c = Command::new(program);
            c.args(args).current_dir(cwd);
            c
        }
    };

    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd.spawn().map_err(|e| ValidationError {
        code: failure_code.into(),
        message: format!("failed to launch {}: {e}", program.display()),
    })?;

    let stdout_pipe = child.stdout.take().ok_or_else(|| ValidationError {
        code: failure_code.into(),
        message: format!("failed to capture stdout for {}", program.display()),
    })?;
    let stderr_pipe = child.stderr.take().ok_or_else(|| ValidationError {
        code: failure_code.into(),
        message: format!("failed to capture stderr for {}", program.display()),
    })?;

    let res = tokio::time::timeout(HARD_TIMEOUT, async {
        let mut out_handle = tokio::spawn(read_pipe_bounded(stdout_pipe, MAX_CMD_OUTPUT_BYTES));
        let mut err_handle = tokio::spawn(read_pipe_bounded(stderr_pipe, MAX_CMD_OUTPUT_BYTES));

        let (stdout_res, stderr_res) = tokio::select! {
            o = &mut out_handle => {
                let o = o
                    .map_err(|e| ValidationError {
                        code: failure_code.into(),
                        message: format!("stdout task failed for {}: {e}", program.display()),
                    })?
                    .map_err(|e| ValidationError {
                        code: failure_code.into(),
                        message: format!("failed reading stdout for {}: {e}", program.display()),
                    })?;
                if o.1 {
                    let _ = child.kill().await;
                    err_handle.abort();
                    return Err(ValidationError {
                        code: "output_limit_exceeded".into(),
                        message: format!("A step of the build printed more than {MAX_CMD_OUTPUT_BYTES} bytes and was stopped."),
                    });
                }
                let e = err_handle
                    .await
                    .map_err(|e| ValidationError {
                        code: failure_code.into(),
                        message: format!("stderr task failed for {}: {e}", program.display()),
                    })?
                    .map_err(|e| ValidationError {
                        code: failure_code.into(),
                        message: format!("failed reading stderr for {}: {e}", program.display()),
                    })?;
                (o, e)
            }
            e = &mut err_handle => {
                let e = e
                    .map_err(|e| ValidationError {
                        code: failure_code.into(),
                        message: format!("stderr task failed for {}: {e}", program.display()),
                    })?
                    .map_err(|e| ValidationError {
                        code: failure_code.into(),
                        message: format!("failed reading stderr for {}: {e}", program.display()),
                    })?;
                if e.1 {
                    let _ = child.kill().await;
                    out_handle.abort();
                    return Err(ValidationError {
                        code: "output_limit_exceeded".into(),
                        message: format!("A step of the build printed more than {MAX_CMD_OUTPUT_BYTES} bytes and was stopped."),
                    });
                }
                let o = out_handle
                    .await
                    .map_err(|e| ValidationError {
                        code: failure_code.into(),
                        message: format!("stdout task failed for {}: {e}", program.display()),
                    })?
                    .map_err(|e| ValidationError {
                        code: failure_code.into(),
                        message: format!("failed reading stdout for {}: {e}", program.display()),
                    })?;
                (o, e)
            }
        };

        if stdout_res.1 || stderr_res.1 {
            let _ = child.kill().await;
            return Err(ValidationError {
                code: "output_limit_exceeded".into(),
                message: format!("A step of the build printed more than {MAX_CMD_OUTPUT_BYTES} bytes and was stopped."),
            });
        }

        let status = child.wait().await.map_err(|e| ValidationError {
            code: failure_code.into(),
            message: format!("failed waiting for {}: {e}", program.display()),
        })?;

        let code = status.code().unwrap_or(-1);
        let stdout = String::from_utf8_lossy(&stdout_res.0).to_string();
        let stderr = String::from_utf8_lossy(&stderr_res.0).to_string();
        Ok((code, stdout, stderr))
    })
    .await;

    match res {
        Ok(inner) => inner,
        Err(_) => {
            let _ = child.kill().await;
            Err(ValidationError {
                code: "sandbox_timeout".into(),
                message: format!("A step of the build took longer than {} seconds and was stopped.", HARD_TIMEOUT.as_secs()),
            })
        }
    }
}

/// Runs `blood --json check` in an isolated temp directory with `caps: []`.
pub async fn check_source(
    cfg: &ToolchainConfig,
    cache: &CompilerCache,
    turn: &Turn,
    source: &str,
) -> Result<CheckResponse, ValidationError> {
    let validated = validate_source(source)?;
    cfg.resolve_sandbox()?;
    let key = compute_cache_key("check", source, "");
    let started = Instant::now();

    if let Some(known) = cache.check(&key, started) {
        return Ok(known);
    }
    let place = turn.begin().await?;
    // Meanwhile somebody else may have sent the same program.
    if let Some(known) = cache.check(&key, started) {
        return Ok(known);
    }

    let tmp = TempDir::new().map_err(|e| ValidationError {
        code: "sandbox_io".into(),
        message: format!("failed to allocate sandbox tempdir: {e}"),
    })?;
    std::fs::write(tmp.path().join("package.blood"), &validated.package_manifest).map_err(|e| {
        ValidationError {
            code: "sandbox_io".into(),
            message: format!("failed to write package manifest: {e}"),
        }
    })?;
    std::fs::write(tmp.path().join("main.blood"), source).map_err(|e| ValidationError {
        code: "sandbox_io".into(),
        message: format!("failed to write source file: {e}"),
    })?;

    let (_, stdout, stderr) = run_cmd_timeout(
        cfg,
        place,
        &cfg.blood_bin,
        &["--json", "check"],
        tmp.path(),
        "compiler_exec_failed",
    )
    .await?;

    let last_json_line = stdout
        .lines()
        .rev()
        .find(|l| l.trim_start().starts_with('{'))
        .unwrap_or("");
    let parsed: serde_json::Value = serde_json::from_str(last_json_line).unwrap_or_else(|_| {
        serde_json::json!({
            "ok": false,
            "diagnostics": [format!("[check] rejected compiler_error: {}", stderr.trim())]
        })
    });

    let ok = parsed.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    let raw_diags: Vec<String> = parsed
        .get("diagnostics")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let diagnostics = parse_blood_diagnostics(&raw_diags);

    let resp = CheckResponse {
        ok,
        elapsed_ms: started.elapsed().as_millis() as u64,
        cache_hit: false,
        sha256: key.clone(),
        blood_version: BLOOD_VERSION.to_string(),
        diagnostics,
        mode: cfg.execution_mode().to_string(),
        sandboxed: cfg.sandbox_active(),
    };
    cache.insert_check(key, resp.clone());
    Ok(resp)
}

/// Runs the complete Blood 0.0.28 -> LLVM IR strip -> Solana LLVM sBPF v3 -> ld.lld -> llvm-objdump pipeline.
pub async fn compile_source(
    cfg: &ToolchainConfig,
    cache: &CompilerCache,
    turn: &Turn,
    source: &str,
) -> Result<CompileResponse, ValidationError> {
    let validated = validate_source(source)?;
    cfg.resolve_sandbox()?;
    let key = compute_cache_key("compile", source, "");
    let started = Instant::now();

    if let Some(known) = cache.compile(&key, started) {
        return Ok(known);
    }
    let place = turn.begin().await?;
    if let Some(known) = cache.compile(&key, started) {
        return Ok(known);
    }

    // Run check first so compile errors return clean Blood 0.0.28 structured diagnostics.
    let check = check_source(cfg, cache, turn, source).await?;
    if !check.ok {
        return Ok(CompileResponse {
            ok: false,
            elapsed_ms: started.elapsed().as_millis() as u64,
            cache_hit: false,
            sha256: key,
            blood_version: BLOOD_VERSION.to_string(),
            llvm_ir: String::new(),
            ir_stats: IrStats {
                globals_count: 0,
                tls_count: 0,
                function_count: 0,
                ir_lines: 0,
            },
            disassembly: String::new(),
            annotated_disassembly: String::new(),
            syscalls_used: Vec::new(),
            elf_sections: Vec::new(),
            elf_size_bytes: 0,
            text_size_bytes: 0,
            rodata_size_bytes: 0,
            so_base64: String::new(),
            diagnostics: check.diagnostics,
            error: Some("Blood 0.0.28 refused compilation at type/safety check.".into()),
            mode: cfg.execution_mode().to_string(),
            sandboxed: cfg.sandbox_active(),
        });
    }

    let tmp = TempDir::new().map_err(|e| ValidationError {
        code: "sandbox_io".into(),
        message: format!("failed to allocate sandbox tempdir: {e}"),
    })?;
    let dir = tmp.path();
    std::fs::write(dir.join("package.blood"), &validated.package_manifest).map_err(|e| ValidationError {
        code: "sandbox_io".into(),
        message: e.to_string(),
    })?;
    std::fs::write(dir.join("main.blood"), source).map_err(|e| ValidationError {
        code: "sandbox_io".into(),
        message: e.to_string(),
    })?;
    std::fs::write(dir.join("program.ld"), PROGRAM_LD).map_err(|e| ValidationError {
        code: "sandbox_io".into(),
        message: e.to_string(),
    })?;

    let ir_dir = dir.join("ir");
    let entry_sym = format!("{}.main", validated.entry_pkg);
    let ir_dir_s = ir_dir.to_string_lossy().to_string();
    let blood_s = cfg.blood_bin.to_string_lossy().to_string();
    let (status, stdout, stderr) = run_cmd_timeout(
        cfg,
        place,
        Path::new("/bin/sh"),
        &["-c", BUILD, &blood_s, &entry_sym, "--target", "linux-arm64", "--emit", "ir", "-o", &ir_dir_s],
        dir,
        "blood_build_failed",
    )
    .await?;
    if status != 0 {
        return Err(ValidationError {
            code: "blood_build_failed".into(),
            message: format!("blood build failed: {stdout}{stderr}"),
        });
    }

    let mut pieces: Vec<String> = std::fs::read_dir(&ir_dir)
        .map_err(|e| ValidationError {
            code: "ir_read_failed".into(),
            message: e.to_string(),
        })?
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            if name.ends_with(".ll") && !name.ends_with("-rt.ll") {
                Some(e.path().to_string_lossy().to_string())
            } else {
                None
            }
        })
        .collect();
    pieces.sort();

    let linked_path = dir.join("linked.ll");
    let linked_s = linked_path.to_string_lossy().to_string();
    let mut link_args: Vec<&str> = vec!["-S"];
    for p in &pieces {
        link_args.push(p.as_str());
    }
    link_args.extend(["-o", &linked_s]);
    let (st, _, err) = run_cmd_timeout(
        cfg,
        place,
        &cfg.llvm_bin.join("llvm-link"),
        &link_args,
        dir,
        "llvm_link_failed",
    )
    .await?;
    if st != 0 {
        return Err(ValidationError {
            code: "llvm_link_failed".into(),
            message: err,
        });
    }

    let linked_ir = String::from_utf8_lossy(&read_own(&linked_path, "ir_read_failed")?).into_owned();
    let solana_ir = retarget_ir(&linked_ir);
    let solana_path = dir.join("solana.ll");
    let small_path = dir.join("small.ll");
    write_own(&solana_path, &solana_ir)?;

    let solana_s = solana_path.to_string_lossy().to_string();
    let small_s = small_path.to_string_lossy().to_string();
    let (st, _, err) = run_cmd_timeout(
        cfg,
        place,
        &cfg.llvm_bin.join("opt"),
        &[
            "-S",
            "-passes=internalize,globaldce",
            "-internalize-public-api-list=entrypoint",
            &solana_s,
            "-o",
            &small_s,
        ],
        dir,
        "llvm_opt_failed",
    )
    .await?;
    if st != 0 {
        return Err(ValidationError {
            code: "llvm_opt_failed".into(),
            message: err,
        });
    }

    let out_ll = dir.join("out.ll");
    let out_o = dir.join("out.o");
    let out_so = dir.join("out.so");
    let out_ll_s = out_ll.to_string_lossy().to_string();
    let out_o_s = out_o.to_string_lossy().to_string();
    let out_so_s = out_so.to_string_lossy().to_string();
    let clang_bin = cfg.solana_llvm_bin.join("clang");

    let (st, _, err) = run_cmd_timeout(
        cfg,
        place,
        &clang_bin,
        &[
            "--target=sbf-solana-solana",
            "-mcpu=v3",
            "-Oz",
            "-fPIC",
            "-w",
            "-x",
            "ir",
            "-S",
            "-emit-llvm",
            &small_s,
            "-o",
            &out_ll_s,
        ],
        dir,
        "solana_clang_failed",
    )
    .await?;
    if st != 0 {
        return Err(ValidationError {
            code: "solana_clang_failed".into(),
            message: err,
        });
    }

    let opt_ir_raw = String::from_utf8_lossy(&read_own(&out_ll, "ir_read_failed")?).into_owned();
    if !opt_ir_raw.contains("@entrypoint(") {
        return Err(ValidationError {
            code: "missing_entrypoint".into(),
            message: "There is no entrypoint in the program. It has to export `entrypoint(input: u64) -> u64`, and `main` has to call it as in the examples: Blood leaves out what `main` never reaches.".into(),
        });
    }
    let ir_stats = measure_ir_stats(&opt_ir_raw);
    if ir_stats.globals_count > 0 {
        return Err(ValidationError {
            code: "mutable_globals_forbidden".into(),
            message: "Solana sBPF v3 programs cannot contain mutable global variables.".into(),
        });
    }
    if opt_ir_raw.contains(" asm ") || opt_ir_raw.contains("llvm.aarch64") {
        return Err(ValidationError {
            code: "host_intrinsic_leak".into(),
            message: "Host-specific intrinsic or inline assembly leaked into sBPF IR.".into(),
        });
    }

    let patched_ir = patch_ir_syscalls(&opt_ir_raw);
    write_own(&out_ll, &patched_ir)?;

    let (st, _, err) = run_cmd_timeout(
        cfg,
        place,
        &clang_bin,
        &[
            "--target=sbf-solana-solana",
            "-mcpu=v3",
            "-Oz",
            "-fPIC",
            "-w",
            "-x",
            "ir",
            "-c",
            &out_ll_s,
            "-o",
            &out_o_s,
        ],
        dir,
        "solana_codegen_failed",
    )
    .await?;
    if st != 0 {
        return Err(ValidationError {
            code: "solana_codegen_failed".into(),
            message: err,
        });
    }

    let (_, sym_out, _) = run_cmd_timeout(
        cfg,
        place,
        &cfg.solana_llvm_bin.join("llvm-readelf"),
        &["--syms", "--wide", &out_o_s],
        dir,
        "readelf_failed",
    )
    .await?;
    let undefined: Vec<&str> = sym_out
        .lines()
        .filter_map(|l| l.split(" UND ").nth(1))
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    if !undefined.is_empty() {
        return Err(ValidationError {
            code: "undefined_sbf_symbols".into(),
            message: format!("Undefined sBPF symbols: {}", undefined.join(", ")),
        });
    }

    let (st, _, err) = run_cmd_timeout(
        cfg,
        place,
        &cfg.solana_llvm_bin.join("ld.lld"),
        &[
            "--threads=1",
            "-z",
            "notext",
            "-shared",
            "--Bdynamic",
            "-s",
            "program.ld",
            "--entry",
            "entrypoint",
            "-o",
            &out_so_s,
            &out_o_s,
        ],
        dir,
        "lld_failed",
    )
    .await?;
    if st != 0 {
        return Err(ValidationError {
            code: "lld_failed".into(),
            message: err,
        });
    }

    let so_bytes = read_own(&out_so, "elf_read_failed")?;
    let (_, objdump_out, _) = run_cmd_timeout(
        cfg,
        place,
        &cfg.solana_llvm_bin.join("llvm-objdump"),
        &["-d", &out_so_s],
        dir,
        "objdump_failed",
    )
    .await?;
    let (_, sections_out, _) = run_cmd_timeout(
        cfg,
        place,
        &cfg.solana_llvm_bin.join("llvm-readelf"),
        &["-S", &out_so_s],
        dir,
        "readelf_failed",
    )
    .await?;

    // Normalize temporary directory path out of objdump header so output is deterministic & clean.
    let clean_objdump = objdump_out.replace(&out_so_s, "program.so");
    let (annotated_disassembly, syscalls_used) = annotate_objdump(&clean_objdump);
    let elf_sections = parse_readelf_sections(&sections_out);
    let text_size_bytes = elf_sections
        .iter()
        .find(|s| s.name == ".text")
        .map(|s| s.size)
        .unwrap_or(0);
    let rodata_size_bytes = elf_sections
        .iter()
        .find(|s| s.name == ".rodata")
        .map(|s| s.size)
        .unwrap_or(0);
    let elf_size_bytes = so_bytes.len();
    let so_base64 = base64::engine::general_purpose::STANDARD.encode(&so_bytes);

    let resp = CompileResponse {
        ok: true,
        elapsed_ms: started.elapsed().as_millis() as u64,
        cache_hit: false,
        sha256: key.clone(),
        blood_version: BLOOD_VERSION.to_string(),
        llvm_ir: patched_ir,
        ir_stats,
        disassembly: clean_objdump,
        annotated_disassembly,
        syscalls_used,
        elf_sections,
        elf_size_bytes,
        text_size_bytes,
        rodata_size_bytes,
        so_base64,
        diagnostics: Vec::new(),
        error: None,
        mode: cfg.execution_mode().to_string(),
        sandboxed: cfg.sandbox_active(),
    };
    cache.insert_compile(key, resp.clone());
    Ok(resp)
}

fn b58_decode_32(text: &str) -> [u8; 32] {
    const ALPHABET: &[u8] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let mut out = [0u8; 32];
    for ch in text.bytes() {
        let mut digit = ALPHABET.iter().position(|&c| c == ch).unwrap_or(0) as u32;
        for k in (0..32).rev() {
            let sum = (out[k] as u32) * 58 + digit;
            out[k] = (sum & 0xff) as u8;
            digit = sum >> 8;
        }
    }
    out
}

fn push_short_u16(buf: &mut Vec<u8>, mut v: usize) {
    loop {
        let elem = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            buf.push(elem);
            break;
        }
        buf.push(elem | 0x80);
    }
}

fn build_svm_world_and_trace(so_bytes: &[u8], state_before: &[u8], ix_data: &[u8]) -> (Vec<u8>, Vec<u8>) {
    let second_loader = b58_decode_32("BPFLoader2111111111111111111111111111111111");
    let system_prog = b58_decode_32("11111111111111111111111111111111");
    let lite_hash = b58_decode_32("CmpNeggWJ4JaWJeJ8YKN1Zypmk7uvQq3PECGUCAEMbky");
    let payer_key = [0x11u8; 32];
    let state_key = [0x22u8; 32];
    let prog_key = [0x33u8; 32];

    let mut world = Vec::with_capacity(so_bytes.len() + state_before.len() + 256);
    world.extend_from_slice(b"BLOODSVM");
    world.extend_from_slice(&1u32.to_le_bytes());
    world.extend_from_slice(&3u32.to_le_bytes());

    let push_account = |w: &mut Vec<u8>, key: &[u8; 32], owner: &[u8; 32], lamports: u64, exec: u8, data: &[u8]| {
        w.extend_from_slice(key);
        w.extend_from_slice(owner);
        w.extend_from_slice(&lamports.to_le_bytes());
        w.push(exec);
        w.extend_from_slice(&(data.len() as u32).to_le_bytes());
        w.extend_from_slice(data);
    };
    push_account(&mut world, &payer_key, &system_prog, 10_000_000_000, 0, &[]);
    push_account(&mut world, &state_key, &prog_key, 5_000_000_000, 0, state_before);
    push_account(&mut world, &prog_key, &second_loader, 1_000_000_000, 1, so_bytes);

    let mut tx = Vec::with_capacity(256 + ix_data.len());
    push_short_u16(&mut tx, 1);
    tx.extend_from_slice(&[0xaau8; 64]);
    tx.extend_from_slice(&[1, 0, 1]); // 1 signer, 0 ro signed, 1 ro unsigned (program)
    push_short_u16(&mut tx, 3);
    tx.extend_from_slice(&payer_key);
    tx.extend_from_slice(&state_key);
    tx.extend_from_slice(&prog_key);
    tx.extend_from_slice(&lite_hash);
    push_short_u16(&mut tx, 1);
    tx.push(2); // program index
    push_short_u16(&mut tx, 2);
    tx.extend_from_slice(&[0, 1]); // accounts: payer, state
    push_short_u16(&mut tx, ix_data.len());
    tx.extend_from_slice(ix_data);

    let push_piece = |t: &mut Vec<u8>, bytes: &[u8]| {
        t.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        t.extend_from_slice(bytes);
    };

    let mut trace = Vec::with_capacity(tx.len() + 128);
    trace.extend_from_slice(b"BLOODTRC\x01\x00\x00\x00");
    trace.extend_from_slice(&1u32.to_le_bytes());
    trace.extend_from_slice(&350_000_000u64.to_le_bytes());
    trace.extend_from_slice(&1_767_000_000u64.to_le_bytes());
    trace.push(0); // failed = false
    push_piece(&mut trace, &tx);
    trace.extend_from_slice(&0u16.to_le_bytes()); // writable ALT
    trace.extend_from_slice(&0u16.to_le_bytes()); // readable ALT
    push_piece(&mut trace, b"ok");
    trace.extend_from_slice(&0u64.to_le_bytes());
    push_piece(&mut trace, b"");
    trace.push(0); // told
    trace.extend_from_slice(&0u16.to_le_bytes()); // after
    trace.push(0); // trades

    (world, trace)
}

/// Executes a compiled sBPF v3 ELF inside Blood's pure-Blood SVM binary (`svm compare`).
pub async fn run_in_svm(
    cfg: &ToolchainConfig,
    turn: &Turn,
    so_bytes: &[u8],
    state_before: &[u8],
    ix_data: &[u8],
) -> Result<RunResponse, ValidationError> {
    if so_bytes.len() < 64 || so_bytes.len() > MAX_ELF_BYTES || &so_bytes[0..4] != b"\x7fELF" {
        return Err(ValidationError {
            code: "invalid_elf".into(),
            message: "Payload is not a valid sBPF v3 ELF binary.".into(),
        });
    }
    cfg.resolve_sandbox()?;
    let started = Instant::now();
    let place = turn.begin().await?;
    let tmp = TempDir::new().map_err(|e| ValidationError {
        code: "sandbox_io".into(),
        message: e.to_string(),
    })?;
    let (world, trace) = build_svm_world_and_trace(so_bytes, state_before, ix_data);
    let world_path = tmp.path().join("world.bin");
    let trace_path = tmp.path().join("trace.bin");
    std::fs::write(&world_path, world).map_err(|e| ValidationError {
        code: "sandbox_io".into(),
        message: e.to_string(),
    })?;
    std::fs::write(&trace_path, trace).map_err(|e| ValidationError {
        code: "sandbox_io".into(),
        message: e.to_string(),
    })?;

    let world_s = world_path.to_string_lossy().to_string();
    let trace_s = trace_path.to_string_lossy().to_string();
    let (st, stdout, stderr) = run_cmd_timeout(
        cfg,
        place,
        &cfg.svm_bin,
        &["compare", &world_s, &trace_s, "0"],
        tmp.path(),
        "svm_exec_failed",
    )
    .await?;

    if st != 0 {
        return Err(ValidationError {
            code: "svm_exec_failed".into(),
            message: format!("svm exited with code {st}: {stderr}"),
        });
    }

    let mut outcome = "unknown".to_string();
    let mut compute_units: u64 = 0;
    let mut logs: Vec<String> = Vec::new();
    let mut in_ours = false;

    for line in stdout.lines() {
        if let Some(rest) = line.strip_prefix("=== ours: ") {
            in_ours = true;
            let parts: Vec<&str> = rest.rsplitn(2, ' ').collect();
            if parts.len() == 2 {
                compute_units = parts[0].trim().parse::<u64>().unwrap_or(0);
                outcome = parts[1].trim().to_string();
            } else {
                outcome = rest.trim().to_string();
            }
            continue;
        }
        if in_ours {
            if line.starts_with("ran ") || line.starts_with("=== ") {
                break;
            }
            if !line.trim().is_empty() {
                logs.push(line.to_string());
            }
        }
    }

    let ok = outcome == "ok";
    let return_code = if ok {
        0
    } else if let Some(idx) = outcome.rfind("custom ") {
        outcome[idx + 7..].trim().parse::<u64>().unwrap_or(1)
    } else {
        1
    };

    Ok(RunResponse {
        ok,
        elapsed_ms: started.elapsed().as_millis() as u64,
        compute_units,
        compute_budget: 200_000,
        return_code,
        outcome,
        logs,
        account_delta: Vec::new(),
        error: if ok { None } else { Some("Program returned non-zero status in Blood SVM.".into()) },
        mode: cfg.execution_mode().to_string(),
        sandboxed: cfg.sandbox_active(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn minimal_valid_blood_source() -> &'static str {
        r#"namespace studio
@export("entrypoint")
pub fn entrypoint(input: u64) -> u64 { input }
pub fn main() {}
"#
    }

    #[test]
    fn default_toolchain_config_enables_bwrap_and_disables_unsandboxed_dev() {
        // Pure lookup with no env overrides proves defaults independent of ambient env.
        let cfg_clean = ToolchainConfig::from_env_lookup(|_| None);
        assert!(cfg_clean.use_bwrap, "use_bwrap must default to true");
        assert!(
            !cfg_clean.allow_unsandboxed_dev,
            "allow_unsandboxed_dev must default to false"
        );

        // Also verify real from_env() when STUDIO_USE_BWRAP / STUDIO_ALLOW_UNSANDBOXED_DEV are unset.
        if std::env::var("STUDIO_USE_BWRAP").is_err()
            && std::env::var("STUDIO_ALLOW_UNSANDBOXED_DEV").is_err()
        {
            let cfg_env = ToolchainConfig::from_env();
            assert!(cfg_env.use_bwrap, "ToolchainConfig::from_env() must default use_bwrap = true");
            assert!(
                !cfg_env.allow_unsandboxed_dev,
                "ToolchainConfig::from_env() must default allow_unsandboxed_dev = false"
            );
        }

        // Only STUDIO_ALLOW_UNSANDBOXED_DEV=1 enables allow_unsandboxed_dev.
        let cfg_dev = ToolchainConfig::from_env_lookup(|k| match k {
            "STUDIO_ALLOW_UNSANDBOXED_DEV" => Some("1".to_string()),
            _ => None,
        });
        assert!(cfg_dev.allow_unsandboxed_dev);
        assert!(cfg_dev.use_bwrap);

        let cfg_dev_false = ToolchainConfig::from_env_lookup(|k| match k {
            "STUDIO_ALLOW_UNSANDBOXED_DEV" => Some("true".to_string()),
            _ => None,
        });
        assert!(
            !cfg_dev_false.allow_unsandboxed_dev,
            "only exact STUDIO_ALLOW_UNSANDBOXED_DEV=1 may opt into unsandboxed dev mode"
        );
    }

    #[tokio::test]
    async fn compile_check_and_svm_fail_closed_when_bwrap_unavailable() {
        let mut cfg = ToolchainConfig::from_env_lookup(|_| None);
        cfg.use_bwrap = true;
        cfg.bwrap_bin = None;
        cfg.allow_unsandboxed_dev = false;

        let cache = CompilerCache::new();
        let turn = Turn::alone();

        let compile_err = compile_source(&cfg, &cache, &turn, minimal_valid_blood_source())
            .await
            .expect_err("compile_source must fail closed when bwrap_bin is None");
        assert_eq!(compile_err.code, SANDBOX_UNAVAILABLE_CODE);
        assert_eq!(compile_err.message, SANDBOX_UNAVAILABLE_MESSAGE);

        let check_err = check_source(&cfg, &cache, &turn, minimal_valid_blood_source())
            .await
            .expect_err("check_source must fail closed when bwrap_bin is None");
        assert_eq!(check_err.code, SANDBOX_UNAVAILABLE_CODE);
        assert_eq!(check_err.message, SANDBOX_UNAVAILABLE_MESSAGE);

        let mut fake_elf = vec![0u8; 64];
        fake_elf[0..4].copy_from_slice(b"\x7fELF");
        let run_err = run_in_svm(&cfg, &turn, &fake_elf, &[0u8; 64], &[0u8; 16])
            .await
            .expect_err("run_in_svm must fail closed when bwrap_bin is None");
        assert_eq!(run_err.code, SANDBOX_UNAVAILABLE_CODE);
        assert_eq!(run_err.message, SANDBOX_UNAVAILABLE_MESSAGE);

        // Nonexistent bwrap path must also fail closed.
        cfg.bwrap_bin = Some(PathBuf::from("/nonexistent/path/to/bwrap"));
        let missing_err = compile_source(&cfg, &cache, &turn, minimal_valid_blood_source())
            .await
            .expect_err("compile_source must fail closed when bwrap binary does not exist");
        assert_eq!(missing_err.code, SANDBOX_UNAVAILABLE_CODE);

        // Setting use_bwrap = false without STUDIO_ALLOW_UNSANDBOXED_DEV=1 must also fail closed.
        cfg.use_bwrap = false;
        let disabled_err = compile_source(&cfg, &cache, &turn, minimal_valid_blood_source())
            .await
            .expect_err("compile_source must refuse unsandboxed execution unless allow_unsandboxed_dev is true");
        assert_eq!(disabled_err.code, SANDBOX_UNAVAILABLE_CODE);
    }

    #[test]
    fn the_service_follows_no_link_out_of_a_program_folder() {
        let (inside, outside) = (TempDir::new().unwrap(), TempDir::new().unwrap());
        let (link, other) = (inside.path().join("solana.ll"), outside.path().join("key"));
        std::fs::write(&other, "secret").unwrap();
        std::os::unix::fs::symlink(&other, &link).unwrap();
        assert_eq!(read_own(&link, "ir_read_failed").unwrap_err().code, "ir_read_failed");
        write_own(&link, "code").unwrap();
        assert_eq!(std::fs::read_to_string(&other).unwrap(), "secret");
        assert_eq!(read_own(&link, "ir_read_failed").unwrap(), b"code");
    }

    #[test]
    fn bwrap_args_enforce_strong_isolation_flags() {
        let cfg = ToolchainConfig::from_env_lookup(|_| None);
        let args = build_bwrap_args(
            &cfg,
            Path::new("/usr/bin/true"),
            &["--flag"],
            Path::new("/tmp/blood-studio-test"),
        );

        for required in [
            "--unshare-all",
            "--unshare-net",
            "--die-with-parent",
            "--new-session",
            "--cap-drop",
            "ALL",
            "--proc",
            "/proc",
            "--dev",
            "/dev",
            "--tmpfs",
            "/tmp",
            "--ro-bind",
            "/usr",
            "--clearenv",
            "--bind",
            "--chdir",
            "BLOOD_OFFLINE",
            "--",
        ] {
            assert!(
                args.iter().any(|a| a == required),
                "build_bwrap_args must include {required}; got: {args:?}"
            );
        }
        // Whatever runs in the sandbox is started by `prlimit`, with every limit.
        let limited = [&["/usr/bin/prlimit"], PROCESS_LIMITS, &["--", "/usr/bin/true", "--flag"]].concat();
        assert!(args.ends_with(&limited.iter().map(|s| s.to_string()).collect::<Vec<_>>()), "{args:?}");
    }
}
