// Pre-verified Blood 0.0.23 + Solana LLVM v3 + Blood SVM artifacts for Blood Studio.
// Generated directly from real Blood 0.0.23 compilation, Solana LLVM v3 clang/ld.lld/llvm-objdump,
// and Blood SVM execution so all 6 presets work instantaneously in-browser.

export interface StudioDiagnostic {
  stage: string;
  code: string;
  message: string;
  line: number | null;
  column: number | null;
  snippet: string | null;
  hint: string | null;
  raw: string;
}

export interface StudioIrStats {
  globalsCount: number;
  tlsCount: number;
  functionCount: number;
  irLines: number;
}

export interface StudioElfSection {
  name: string;
  address: string;
  offset: number;
  size: number;
  flags: string;
}

export interface StudioSyscallRef {
  hashHex: string;
  name: string;
  count: number;
}

export interface StudioAccountDelta {
  label: string;
  offset: number;
  before: number;
  after: number;
}

export interface StudioCuBenchmark {
  blood: number;
  pinocchio: number;
  anchor: number;
}

export interface StudioSvmRun {
  ok: boolean;
  outcome: string;
  returnCode: number;
  computeUnits: number;
  computeBudget: number;
  logs: string[];
  accountDelta: StudioAccountDelta[];
  cuBenchmark: StudioCuBenchmark;
}

export interface StudioPreverifiedArtifact {
  safeCheckMs: number;
  exploitCheckMs: number | null;
  compileMs: number;
  llvmIr: string;
  irStats: StudioIrStats;
  disassembly: string;
  elfSections: StudioElfSection[];
  elfSizeBytes: number;
  textSizeBytes: number;
  rodataSizeBytes: number;
  rentExemptLamports: number;
  rentExemptSol: number;
  soBase64: string;
  anchorSizeBytes: number;
  exploitDiagnostics: StudioDiagnostic[];
  svmRun: StudioSvmRun;
}

export interface StudioPreset {
  id: string;
  title: string;
  shortTitle: string;
  category: string;
  summary: string;
  safeSource: string;
  exploitSource: string | null;
  exploitLabel: string | null;
  exploitSummary: string | null;
  expectedErrorCode: string | null;
  rustComparison: string;
  bloodComparison: string;
  stateBeforeHex: string;
  ixDataHex: string;
  preverified: StudioPreverifiedArtifact;
}

/** Complete Solana sBPF syscall names resolved via 32-bit Murmur3 hash. */
export const SOLANA_SYSCALL_NAMES = [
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
] as const;

/** Exact Solana 32-bit Murmur3 hash used by sBPF v0..v3 syscall dispatch. */
export function murmur3SyscallHash(name: string): number {
  const bytes = new TextEncoder().encode(name);
  const rotl = (x: number, by: number) => (x << by) | (x >>> (32 - by));
  const mix = (k: number) => Math.imul(rotl(Math.imul(k, 0xcc9e2d51), 15), 0x1b873593);
  let hash = 0;
  const whole = bytes.length & ~3;
  for (let i = 0; i < whole; i += 4) {
    const k =
      (bytes[i] |
        (bytes[i + 1] << 8) |
        (bytes[i + 2] << 16) |
        (bytes[i + 3] << 24)) |
      0;
    hash = (Math.imul(rotl(hash ^ mix(k), 13), 5) + 0xe6546b64) | 0;
  }
  let tail = 0;
  for (let i = bytes.length - 1; i >= whole; i--) {
    tail = (tail << 8) | bytes[i];
  }
  hash ^= mix(tail) ^ bytes.length;
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return (hash ^ (hash >>> 16)) >>> 0;
}

export const SYSCALL_BY_HASH: ReadonlyMap<number, string> = new Map(
  SOLANA_SYSCALL_NAMES.map((name) => [murmur3SyscallHash(name), name]),
);

export function resolveSyscallHash(hash: number): string | null {
  return SYSCALL_BY_HASH.get(hash >>> 0) ?? null;
}

function parseCallImmediate(token: string): number | null {
  if (token.startsWith("-0x")) {
    const mag = Number.parseInt(token.slice(3), 16);
    return Number.isFinite(mag) ? (-mag) >>> 0 : null;
  }
  if (token.startsWith("0x")) {
    const mag = Number.parseInt(token.slice(2), 16);
    return Number.isFinite(mag) ? mag >>> 0 : null;
  }
  if (/^-?d+$/.test(token)) {
    const num = Number.parseInt(token, 10);
    return Number.isFinite(num) ? num >>> 0 : null;
  }
  return null;
}

/**
 * Annotates `llvm-objdump -d` sBPF v3 disassembly lines by resolving signed and unsigned
 * Murmur3 syscall immediates (e.g. `call -0x4903e5ef  ; 0xb6fc1a11 -> abort`).
 */
export function annotateSbpfDisassembly(disassembly: string): {
  annotated: string;
  syscalls: StudioSyscallRef[];
} {
  const counts = new Map<string, StudioSyscallRef>();
  const lines = disassembly.split("\n").map((line) => {
    const match = line.match(/\bcall\s+(-?0x[0-9a-fA-F]+|-?\d+)/);
    if (!match) return line;
    if (line.includes(" -> ")) return line;
    const hash = parseCallImmediate(match[1]);
    if (hash === null) return line;
    const name = resolveSyscallHash(hash);
    if (!name) return line;
    const hashHex = `0x${hash.toString(16).padStart(8, "0")}`;
    const key = `${hashHex}:${name}`;
    const prev = counts.get(key);
    if (prev) prev.count += 1;
    else counts.set(key, { hashHex, name, count: 1 });
    return `${line}  ; ${hashHex} -> ${name}`;
  });
  return {
    annotated: lines.join("\n"),
    syscalls: Array.from(counts.values()).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export function normalizeSourceForMatch(source: string): string {
  return source.replace(/\r\n/g, "\n").trim();
}

export const STUDIO_PRESETS: readonly StudioPreset[] = [
  {
    "id": "linear-flash-loan",
    "title": "Linear Flash Loan (Try to Skip Repay)",
    "shortTitle": "Linear Flash Loan",
    "category": "Linear Types",
    "summary": "Blood linear struct enforces atomic flash loan repayment at compile time with zero runtime receipt cost.",
    "safeSource": "/// Linear Flash Loan: Blood's `linear struct` makes skipping repayment a compile error.\n/// Zero runtime receipt tracking — LLVM -Oz erases the proof token completely.\nnamespace studio\n\npriv extern service Solana {\n    fn log_64(a: u64, b: u64, c: u64, d: u64, e: u64) = \"sol_log_64_\"\n}\n\n@derive(Copy, Eq)\npub enum LoanFault { BadAccounts, InsufficientLiquidity, Underpaid }\n\n/// Must be consumed exactly once. Dropping it without calling `repay_flash` is refused.\npub linear struct LoanReceipt {\n    priv vault_at: u64\n    priv owed: u64\n    priv fee: u64\n}\n\n@inline(always)\npriv fn load_u64(at: u64) -> u64 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u64>(at).read() }\n\n@inline(always)\npriv fn store_u64(at: u64, val: u64) needs { std.Unsafe } { std.ffi.MutPtr.from_raw<u64>(at).write(val) }\n\n@overflow(wrap)\npriv fn borrow_flash(vault_at: u64, amount: u64, fee_bps: u64) -> LoanReceipt needs { std.Unsafe } fails { LoanFault } {\n    let balance = load_u64(vault_at)\n    if amount == 0 || amount > balance { fail .InsufficientLiquidity }\n    let fee = (amount * fee_bps + 9_999) / 10_000\n    store_u64(vault_at, balance - amount)\n    LoanReceipt { vault_at, owed: amount + fee, fee }\n}\n\n@overflow(wrap)\npriv fn repay_flash(move receipt: LoanReceipt, returned: u64) -> u64 needs { std.Unsafe } fails { LoanFault } {\n    let LoanReceipt { vault_at, owed, fee } = move receipt\n    if returned < owed { fail .Underpaid }\n    let after = load_u64(vault_at) + returned\n    store_u64(vault_at, after)\n    store_u64(vault_at + 8, load_u64(vault_at + 8) + fee)\n    store_u64(vault_at + 16, load_u64(vault_at + 16) + 1)\n    after\n}\n\n@overflow(wrap)\npriv fn run_flash_loan(input: u64) -> u64 needs { std.Unsafe, Solana } fails { LoanFault } {\n    if load_u64(input) < 2 { fail .BadAccounts }\n    let vault_at = input + 10_432\n    let amount: u64 = 500_000_000\n    let arb_profit: u64 = 1_200_000\n    let receipt = borrow_flash(vault_at, amount, 9)?\n    let after = repay_flash(move receipt, amount + arb_profit)?\n    Solana.log_64(amount, arb_profit, after, 9, 0)\n    0\n}\n\n@export(\"entrypoint\")\npub fn entrypoint(input: u64) -> u64 {\n    provide { std.Unsafe } {\n        provide { Solana } {\n            try { run_flash_loan(input)? } catch {\n                LoanFault.BadAccounts => 1\n                LoanFault.InsufficientLiquidity => 2\n                LoanFault.Underpaid => 3\n            }\n        }\n    }\n}\n\npub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }\n",
    "exploitSource": "/// Linear Flash Loan: Blood's `linear struct` makes skipping repayment a compile error.\n/// Zero runtime receipt tracking — LLVM -Oz erases the proof token completely.\nnamespace studio\n\npriv extern service Solana {\n    fn log_64(a: u64, b: u64, c: u64, d: u64, e: u64) = \"sol_log_64_\"\n}\n\n@derive(Copy, Eq)\npub enum LoanFault { BadAccounts, InsufficientLiquidity, Underpaid }\n\n/// Must be consumed exactly once. Dropping it without calling `repay_flash` is refused.\npub linear struct LoanReceipt {\n    priv vault_at: u64\n    priv owed: u64\n    priv fee: u64\n}\n\n@inline(always)\npriv fn load_u64(at: u64) -> u64 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u64>(at).read() }\n\n@inline(always)\npriv fn store_u64(at: u64, val: u64) needs { std.Unsafe } { std.ffi.MutPtr.from_raw<u64>(at).write(val) }\n\n@overflow(wrap)\npriv fn borrow_flash(vault_at: u64, amount: u64, fee_bps: u64) -> LoanReceipt needs { std.Unsafe } fails { LoanFault } {\n    let balance = load_u64(vault_at)\n    if amount == 0 || amount > balance { fail .InsufficientLiquidity }\n    let fee = (amount * fee_bps + 9_999) / 10_000\n    store_u64(vault_at, balance - amount)\n    LoanReceipt { vault_at, owed: amount + fee, fee }\n}\n\n@overflow(wrap)\npriv fn repay_flash(move receipt: LoanReceipt, returned: u64) -> u64 needs { std.Unsafe } fails { LoanFault } {\n    let LoanReceipt { vault_at, owed, fee } = move receipt\n    if returned < owed { fail .Underpaid }\n    let after = load_u64(vault_at) + returned\n    store_u64(vault_at, after)\n    store_u64(vault_at + 8, load_u64(vault_at + 8) + fee)\n    store_u64(vault_at + 16, load_u64(vault_at + 16) + 1)\n    after\n}\n\n@overflow(wrap)\npriv fn run_flash_loan(input: u64) -> u64 needs { std.Unsafe, Solana } fails { LoanFault } {\n    if load_u64(input) < 2 { fail .BadAccounts }\n    let vault_at = input + 10_432\n    let amount: u64 = 500_000_000\n    let arb_profit: u64 = 1_200_000\n    let receipt = borrow_flash(vault_at, amount, 9)?\n    // EXPLOIT INJECTED: skip repay_flash(move receipt, ...) to pocket borrowed SOL\n    Solana.log_64(amount, arb_profit, load_u64(vault_at), 9, 0)\n    0\n}\n\n@export(\"entrypoint\")\npub fn entrypoint(input: u64) -> u64 {\n    provide { std.Unsafe } {\n        provide { Solana } {\n            try { run_flash_loan(input)? } catch {\n                LoanFault.BadAccounts => 1\n                LoanFault.InsufficientLiquidity => 2\n                LoanFault.Underpaid => 3\n            }\n        }\n    }\n}\n\npub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }\n",
    "exploitLabel": "Skip Repay",
    "exploitSummary": "Removes repay_flash(move receipt) to pocket 0.5 SOL without repaying the vault.",
    "expectedErrorCode": "linear_not_consumed",
    "rustComparison": "Compiles cleanly -> runtime exploit drains vault if repayment guard is omitted",
    "bloodComparison": "Refused at compile time (linear_not_consumed) before a single byte of sBPF is emitted",
    "stateBeforeHex": "00ca9a3b000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
    "ixDataHex": "0065cd1d00000000804f120000000000",
    "preverified": {
      "safeCheckMs": 23,
      "exploitCheckMs": 294,
      "compileMs": 1826,
      "llvmIr": "; ModuleID = 'linear-flash-loan.ll'\nsource_filename = \"llvm-link\"\ntarget datalayout = \"e-m:e-p:64:64-i64:64-n32:64-S128\"\ntarget triple = \"sbf-solana-solana\"\n\n; Function Attrs: minsize nounwind nonlazybind optsize\ndeclare void @sol_log_64_(i64, i64, i64, i64, i64) local_unnamed_addr #0\n\n; Function Attrs: minsize nounwind optsize\ndefine range(i64 0, 3) i64 @entrypoint(i64 %p0) local_unnamed_addr #1 {\nentry:\n  %r_2.not.i.i.i = icmp eq i64 %p0, 0\n  br i1 %r_2.not.i.i.i, label %bb_2.i.i.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i.i\", !prof !0\n\nbb_2.i.i.i:                                       ; preds = %entry\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i.i\": ; preds = %entry\n  %clp_2.i.i.i = inttoptr i64 %p0 to ptr\n  %r_3.i.i.i = load i64, ptr %clp_2.i.i.i, align 8\n  %r_3.i.i = icmp ult i64 %r_3.i.i.i, 2\n  br i1 %r_3.i.i, label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\", label %bb_4.i.i\n\nbb_4.i.i:                                         ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i.i\"\n  %r_9.i.i = add i64 %p0, 10432\n  %r_2.not.i.i.i.i = icmp eq i64 %r_9.i.i, 0\n  br i1 %r_2.not.i.i.i.i, label %bb_2.i.i.i.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i.i.i\", !prof !0\n\nbb_2.i.i.i.i:                                     ; preds = %bb_4.i.i\n  tail call void inttoptr (i64 3069975057 to ptr)(), !noalias !1\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i.i.i\": ; preds = %bb_4.i.i\n  %clp_2.i.i.i.i = inttoptr i64 %r_9.i.i to ptr\n  %r_3.i.i.i.i = load i64, ptr %clp_2.i.i.i.i, align 8, !noalias !1\n  %r_7.i.i.i = icmp ult i64 %r_3.i.i.i.i, 500000000\n  br i1 %r_7.i.i.i, label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\", label %bb_5.i.i.i\n\nbb_5.i.i.i:                                       ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i.i.i\"\n  %r_10.i.i.i = add i64 %r_3.i.i.i.i, 1200000\n  store i64 %r_10.i.i.i, ptr %clp_2.i.i.i.i, align 8\n  %r_16.i.i.i = add i64 %p0, 10440\n  %r_2.not.i29.i.i.i = icmp eq i64 %r_16.i.i.i, 0\n  br i1 %r_2.not.i29.i.i.i, label %bb_2.i30.i.i.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit40.i.i.i\", !prof !0\n\nbb_2.i30.i.i.i:                                   ; preds = %bb_5.i.i.i\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit40.i.i.i\": ; preds = %bb_5.i.i.i\n  %clp_2.i24.i.i.i = inttoptr i64 %r_16.i.i.i to ptr\n  %r_3.i25.i.i.i = load i64, ptr %clp_2.i24.i.i.i, align 8\n  %r_22.i.i.i = add i64 %r_3.i25.i.i.i, 450000\n  store i64 %r_22.i.i.i, ptr %clp_2.i24.i.i.i, align 8\n  %r_26.i.i.i = add i64 %p0, 10448\n  %r_2.not.i.i13.i.i = icmp eq i64 %r_26.i.i.i, 0\n  br i1 %r_2.not.i.i13.i.i, label %bb_2.i.i14.i.i, label %bb_1.i, !prof !0\n\nbb_2.i.i14.i.i:                                   ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit40.i.i.i\"\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\nbb_1.i:                                           ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit40.i.i.i\"\n  %clp_2.i27.i.i.i = inttoptr i64 %r_26.i.i.i to ptr\n  %r_3.i28.i.i.i = load i64, ptr %clp_2.i27.i.i.i, align 8\n  %r_32.i.i.i = add i64 %r_3.i28.i.i.i, 1\n  store i64 %r_32.i.i.i, ptr %clp_2.i27.i.i.i, align 8\n  tail call void inttoptr (i64 1546269048 to ptr)(i64 500000000, i64 1200000, i64 %r_10.i.i.i, i64 9, i64 0)\n  br label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\"\n\n\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\": ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i.i\", %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i.i.i\", %bb_1.i\n  %slot_3.0.i = phi i64 [ 0, %bb_1.i ], [ 2, %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i.i.i\" ], [ 1, %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i.i\" ]\n  ret i64 %slot_3.0.i\n}\n\n; Function Attrs: cold nofree noreturn nounwind\ndeclare void @abort() local_unnamed_addr #2\n\nattributes #0 = { minsize nounwind nonlazybind optsize }\nattributes #1 = { minsize nounwind optsize \"less-precise-fpmad\"=\"false\" \"no-infs-fp-math\"=\"false\" \"no-nans-fp-math\"=\"false\" \"unsafe-fp-math\"=\"false\" \"warn-stack-size\"=\"16777216\" }\nattributes #2 = { cold nofree noreturn nounwind }\n\n!0 = !{!\"branch_weights\", i32 1, i32 10000}\n!1 = !{!2}\n!2 = distinct !{!2, !3, !\"blood$studio_studio.borrow_flash$c9eefaf0f97aa578f2ac08907e448101: %__sret\"}\n!3 = distinct !{!3, !\"blood$studio_studio.borrow_flash$c9eefaf0f97aa578f2ac08907e448101\"}",
      "irStats": {
        "globalsCount": 0,
        "tlsCount": 0,
        "functionCount": 1,
        "irLines": 87
      },
      "disassembly": "linear-flash-loan.so:\tfile format elf64-bpf\n\nDisassembly of section .text:\n\n0000000100000000 <.text>:\n100000000: 15 01 1c 00 00 00 00 00     \tjeq r1, 0x0, +0x1c <.text+0xe8>\n100000008: b7 06 00 00 01 00 00 00     \tmov64 r6, 0x1\n100000010: 79 12 00 00 00 00 00 00     \tldxdw r2, [r1 + 0x0]\n100000018: a5 02 17 00 02 00 00 00     \tjlt r2, 0x2, +0x17 <.text+0xd8>\n100000020: bf 12 00 00 00 00 00 00     \tmov64 r2, r1\n100000028: 07 02 00 00 c0 28 00 00     \tadd64 r2, 0x28c0\n100000030: 15 02 16 00 00 00 00 00     \tjeq r2, 0x0, +0x16 <.text+0xe8>\n100000038: b7 06 00 00 02 00 00 00     \tmov64 r6, 0x2\n100000040: 79 23 00 00 00 00 00 00     \tldxdw r3, [r2 + 0x0]\n100000048: a5 03 11 00 00 65 cd 1d     \tjlt r3, 0x1dcd6500, +0x11 <.text+0xd8>\n100000050: 07 03 00 00 80 4f 12 00     \tadd64 r3, 0x124f80\n100000058: 7b 31 c0 28 00 00 00 00     \tstxdw [r1 + 0x28c0], r3\n100000060: 15 01 10 00 38 d7 ff ff     \tjeq r1, -0x28c8, +0x10 <.text+0xe8>\n100000068: 79 12 c8 28 00 00 00 00     \tldxdw r2, [r1 + 0x28c8]\n100000070: 07 02 00 00 d0 dd 06 00     \tadd64 r2, 0x6ddd0\n100000078: 7b 21 c8 28 00 00 00 00     \tstxdw [r1 + 0x28c8], r2\n100000080: 07 01 00 00 d0 28 00 00     \tadd64 r1, 0x28d0\n100000088: 15 01 0b 00 00 00 00 00     \tjeq r1, 0x0, +0xb <.text+0xe8>\n100000090: 79 12 00 00 00 00 00 00     \tldxdw r2, [r1 + 0x0]\n100000098: 07 02 00 00 01 00 00 00     \tadd64 r2, 0x1\n1000000a0: 7b 21 00 00 00 00 00 00     \tstxdw [r1 + 0x0], r2\n1000000a8: b7 06 00 00 00 00 00 00     \tmov64 r6, 0x0\n1000000b0: b7 01 00 00 00 65 cd 1d     \tmov64 r1, 0x1dcd6500\n1000000b8: b7 02 00 00 80 4f 12 00     \tmov64 r2, 0x124f80\n1000000c0: b7 04 00 00 09 00 00 00     \tmov64 r4, 0x9\n1000000c8: b7 05 00 00 00 00 00 00     \tmov64 r5, 0x0\n1000000d0: 85 00 00 00 78 31 2a 5c     \tcall 0x5c2a3178\n1000000d8: bf 60 00 00 00 00 00 00     \tmov64 r0, r6\n1000000e0: 95 00 00 00 00 00 00 00     \texit\n1000000e8: 85 00 00 00 11 1a fc b6     \tcall -0x4903e5ef",
      "elfSections": [
        {
          "name": ".rodata",
          "address": "0x0000000000000000",
          "offset": 232,
          "size": 8,
          "flags": "A"
        },
        {
          "name": ".text",
          "address": "0x0000000100000000",
          "offset": 240,
          "size": 240,
          "flags": "AX"
        },
        {
          "name": ".shstrtab",
          "address": "0x0000000000000000",
          "offset": 480,
          "size": 25,
          "flags": "-"
        }
      ],
      "elfSizeBytes": 768,
      "textSizeBytes": 240,
      "rodataSizeBytes": 8,
      "rentExemptLamports": 6236160,
      "rentExemptSol": 0.006236,
      "soBase64": "f0VMRgIBAQAAAAAAAAAAAAMA9wABAAAAAAAAAAEAAABAAAAAAAAAAAACAAAAAAAAAwAAAEAAOAADAEAABAADAAEAAAAEAAAA6AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAAAAAAIAAAAAAAAAAgAAAAAAAAAAQAAAAEAAADwAAAAAAAAAAAAAAABAAAAAAAAAAEAAADwAAAAAAAAAPAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFQEcAAAAAAC3BgAAAQAAAHkSAAAAAAAApQIXAAIAAAC/EgAAAAAAAAcCAADAKAAAFQIWAAAAAAC3BgAAAgAAAHkjAAAAAAAApQMRAABlzR0HAwAAgE8SAHsxwCgAAAAAFQEQADjX//95EsgoAAAAAAcCAADQ3QYAeyHIKAAAAAAHAQAA0CgAABUBCwAAAAAAeRIAAAAAAAAHAgAAAQAAAHshAAAAAAAAtwYAAAAAAAC3AQAAAGXNHbcCAACATxIAtwQAAAkAAAC3BQAAAAAAAIUAAAB4MSpcv2AAAAAAAACVAAAAAAAAAIUAAAARGvy2AC5yb2RhdGEALnRleHQALnNoc3RydGFiAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAEAAAACAAAAAAAAAAAAAAAAAAAA6AAAAAAAAAAIAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAkAAAABAAAABgAAAAAAAAAAAAAAAQAAAPAAAAAAAAAA8AAAAAAAAAAAAAAAAAAAAAgAAAAAAAAAAAAAAAAAAAAPAAAAAwAAAAAAAAAAAAAAAAAAAAAAAADgAQAAAAAAABkAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAA",
      "anchorSizeBytes": 238496,
      "exploitDiagnostics": [
        {
          "stage": "access",
          "code": "linear_not_consumed",
          "message": "linear value `receipt` must be consumed before scope exit; a `linear` value must be consumed exactly once: pass it on to the function that consumes it (`close(move x)`, `send(move x)`), or return it (studio:studio.run_flash_loan) at main.blood:51:19 (expr 19)",
          "line": 51,
          "column": 19,
          "snippet": "51 |     let receipt = borrow_flash(vault_at, amount, 9)?",
          "hint": "consume `receipt` on every exit path (e.g. `close(move receipt)` or return it)",
          "raw": "[access] rejected linear_not_consumed: linear value `receipt` must be consumed before scope exit; a `linear` value must be consumed exactly once: pass it on to the function that consumes it (`close(move x)`, `send(move x)`), or return it (studio:studio.run_flash_loan) at main.blood:51:19 (expr 19)\n  --> main.blood:51:19\n   |\n51 |     let receipt = borrow_flash(vault_at, amount, 9)?\n  hint: consume `receipt` on every exit path (e.g. `close(move receipt)` or return it)"
        }
      ],
      "svmRun": {
        "ok": true,
        "outcome": "ok",
        "returnCode": 0,
        "computeUnits": 129,
        "computeBudget": 200000,
        "logs": [
          "Program 4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4 invoke [1]",
          "Program log: 0x1dcd6500, 0x124f80, 0x3bad1980, 0x9, 0x0",
          "Program 4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4 consumed 129 of 200000 compute units",
          "Program 4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4 success"
        ],
        "accountDelta": [
          {
            "label": "vault_balance (lamports)",
            "offset": 0,
            "before": 1000000000,
            "after": 1001200000
          },
          {
            "label": "cumulative_fees (lamports)",
            "offset": 8,
            "before": 0,
            "after": 450000
          },
          {
            "label": "loan_count",
            "offset": 16,
            "before": 0,
            "after": 1
          }
        ],
        "cuBenchmark": {
          "blood": 129,
          "pinocchio": 248,
          "anchor": 3420
        }
      }
    }
  },
  {
    "id": "signer-witness-vault",
    "title": "Signer-Witness Vault (Try to Drop Signer Check)",
    "shortTitle": "Signer-Witness Vault",
    "category": "Sealed Privacy",
    "summary": "Namespace-sealed SignerWitness makes unauthenticated withdrawal bugs impossible to construct.",
    "safeSource": "/// Signer-Witness Vault: `studio.auth.SignerWitness` seals its field to its home namespace.\n/// Outside `studio.auth`, no vault instruction can forge a witness without calling `verify_signer`.\nnamespace studio.auth\n\n@derive(Copy, Eq)\npub enum AuthFault { MissingSigner }\n\n@derive(Copy)\npub struct SignerWitness { priv authority_at: u64 }\n\n@overflow(wrap)\npub fn verify_signer(authority_at: u64) -> SignerWitness needs { std.Unsafe } fails { AuthFault } {\n    let is_signer = std.ffi.Ptr.from_raw<u8>(authority_at + 1).read()\n    if is_signer == 0 { fail .MissingSigner }\n    SignerWitness { authority_at }\n}\n\nnamespace studio\n\npriv extern service Solana {\n    fn log_64(a: u64, b: u64, c: u64, d: u64, e: u64) = \"sol_log_64_\"\n}\n\n@derive(Copy, Eq)\npub enum VaultFault { BadAccounts, InsufficientFunds }\n\n@inline(always)\npriv fn load_u64(at: u64) -> u64 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u64>(at).read() }\n\n@inline(always)\npriv fn store_u64(at: u64, val: u64) needs { std.Unsafe } { std.ffi.MutPtr.from_raw<u64>(at).write(val) }\n\n@overflow(wrap)\npriv fn withdraw(_proof: studio.auth.SignerWitness, vault_at: u64, amount: u64) -> u64 needs { std.Unsafe } fails { VaultFault } {\n    let balance = load_u64(vault_at)\n    if amount == 0 || amount > balance { fail .InsufficientFunds }\n    let remaining = balance - amount\n    store_u64(vault_at, remaining)\n    store_u64(vault_at + 8, load_u64(vault_at + 8) + 1)\n    remaining\n}\n\n@overflow(wrap)\npriv fn run_vault(input: u64) -> u64 needs { std.Unsafe, Solana } fails { studio.auth.AuthFault, VaultFault } {\n    if load_u64(input) < 2 { fail .BadAccounts }\n    let authority_at = input + 8\n    let vault_at = input + 10_432\n    let amount: u64 = 250_000_000\n    let proof = studio.auth.verify_signer(authority_at)?\n    let remaining = withdraw(proof, vault_at, amount)?\n    Solana.log_64(amount, remaining, 1, 0, 0)\n    0\n}\n\n@export(\"entrypoint\")\npub fn entrypoint(input: u64) -> u64 {\n    provide { std.Unsafe } {\n        provide { Solana } {\n            try { run_vault(input)? } catch {\n                studio.auth.AuthFault.MissingSigner => 1\n                VaultFault.BadAccounts => 2\n                VaultFault.InsufficientFunds => 3\n            }\n        }\n    }\n}\n\npub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }\n",
    "exploitSource": "/// Signer-Witness Vault: `studio.auth.SignerWitness` seals its field to its home namespace.\n/// Outside `studio.auth`, no vault instruction can forge a witness without calling `verify_signer`.\nnamespace studio.auth\n\n@derive(Copy, Eq)\npub enum AuthFault { MissingSigner }\n\n@derive(Copy)\npub struct SignerWitness { priv authority_at: u64 }\n\n@overflow(wrap)\npub fn verify_signer(authority_at: u64) -> SignerWitness needs { std.Unsafe } fails { AuthFault } {\n    let is_signer = std.ffi.Ptr.from_raw<u8>(authority_at + 1).read()\n    if is_signer == 0 { fail .MissingSigner }\n    SignerWitness { authority_at }\n}\n\nnamespace studio\n\npriv extern service Solana {\n    fn log_64(a: u64, b: u64, c: u64, d: u64, e: u64) = \"sol_log_64_\"\n}\n\n@derive(Copy, Eq)\npub enum VaultFault { BadAccounts, InsufficientFunds }\n\n@inline(always)\npriv fn load_u64(at: u64) -> u64 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u64>(at).read() }\n\n@inline(always)\npriv fn store_u64(at: u64, val: u64) needs { std.Unsafe } { std.ffi.MutPtr.from_raw<u64>(at).write(val) }\n\n@overflow(wrap)\npriv fn withdraw(_proof: studio.auth.SignerWitness, vault_at: u64, amount: u64) -> u64 needs { std.Unsafe } fails { VaultFault } {\n    let balance = load_u64(vault_at)\n    if amount == 0 || amount > balance { fail .InsufficientFunds }\n    let remaining = balance - amount\n    store_u64(vault_at, remaining)\n    store_u64(vault_at + 8, load_u64(vault_at + 8) + 1)\n    remaining\n}\n\n@overflow(wrap)\npriv fn run_vault(input: u64) -> u64 needs { std.Unsafe, Solana } fails { studio.auth.AuthFault, VaultFault } {\n    if load_u64(input) < 2 { fail .BadAccounts }\n    let authority_at = input + 8\n    let vault_at = input + 10_432\n    let amount: u64 = 250_000_000\n    // EXPLOIT INJECTED: drop verify_signer() and try to forge SignerWitness directly\n    let proof = studio.auth.SignerWitness { authority_at }\n    let remaining = withdraw(proof, vault_at, amount)?\n    Solana.log_64(amount, remaining, 1, 0, 0)\n    0\n}\n\n@export(\"entrypoint\")\npub fn entrypoint(input: u64) -> u64 {\n    provide { std.Unsafe } {\n        provide { Solana } {\n            try { run_vault(input)? } catch {\n                studio.auth.AuthFault.MissingSigner => 1\n                VaultFault.BadAccounts => 2\n                VaultFault.InsufficientFunds => 3\n            }\n        }\n    }\n}\n\npub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }\n",
    "exploitLabel": "Drop Signer Check",
    "exploitSummary": "Drops verify_signer() and attempts to construct studio.auth.SignerWitness directly.",
    "expectedErrorCode": "privacy_violation",
    "rustComparison": "Compiles cleanly -> missing is_signer check lets any caller drain vault funds",
    "bloodComparison": "Refused at compile time (privacy_violation) because priv field is sealed to studio.auth",
    "stateBeforeHex": "00f90295000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
    "ixDataHex": "80b2e60e00000000",
    "preverified": {
      "safeCheckMs": 24,
      "exploitCheckMs": 195,
      "compileMs": 1311,
      "llvmIr": "; ModuleID = 'signer-witness-vault.ll'\nsource_filename = \"llvm-link\"\ntarget datalayout = \"e-m:e-p:64:64-i64:64-n32:64-S128\"\ntarget triple = \"sbf-solana-solana\"\n\n; Function Attrs: minsize nounwind nonlazybind optsize\ndeclare void @sol_log_64_(i64, i64, i64, i64, i64) local_unnamed_addr #0\n\n; Function Attrs: minsize nounwind optsize\ndefine range(i64 0, 4) i64 @entrypoint(i64 %p0) local_unnamed_addr #1 {\nentry:\n  %r_2.not.i.i.i = icmp eq i64 %p0, 0\n  br i1 %r_2.not.i.i.i, label %bb_2.i.i.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i.i\", !prof !0\n\nbb_2.i.i.i:                                       ; preds = %entry\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i.i\": ; preds = %entry\n  %clp_2.i.i.i = inttoptr i64 %p0 to ptr\n  %r_3.i.i.i = load i64, ptr %clp_2.i.i.i, align 8\n  %r_3.i.i = icmp ult i64 %r_3.i.i.i, 2\n  br i1 %r_3.i.i, label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\", label %bb_4.i.i\n\nbb_4.i.i:                                         ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i.i\"\n  %r_2.i.i.i = add i64 %p0, 9\n  %r_2.not.i.i.i.i = icmp eq i64 %r_2.i.i.i, 0\n  br i1 %r_2.not.i.i.i.i, label %bb_2.i.i.i.i, label %\"blood$studio_studio.auth.verify_signer$5c5bf0741b6add277c944a252bd61408.exit.i.i\", !prof !0\n\nbb_2.i.i.i.i:                                     ; preds = %bb_4.i.i\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$studio_studio.auth.verify_signer$5c5bf0741b6add277c944a252bd61408.exit.i.i\": ; preds = %bb_4.i.i\n  %clp_2.i.i.i.i = inttoptr i64 %r_2.i.i.i to ptr\n  %r_3.i.i.i.i = load i8, ptr %clp_2.i.i.i.i, align 1\n  %r_7.i.not.i.i = icmp eq i8 %r_3.i.i.i.i, 0\n  br i1 %r_7.i.not.i.i, label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\", label %bb_5.i.i, !prof !0\n\nbb_5.i.i:                                         ; preds = %\"blood$studio_studio.auth.verify_signer$5c5bf0741b6add277c944a252bd61408.exit.i.i\"\n  %r_12.i.i = add i64 %p0, 10432\n  %r_2.not.i20.i.i.i = icmp eq i64 %r_12.i.i, 0\n  br i1 %r_2.not.i20.i.i.i, label %bb_2.i21.i.i.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit22.i.i.i\", !prof !0\n\nbb_2.i21.i.i.i:                                   ; preds = %bb_5.i.i\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit22.i.i.i\": ; preds = %bb_5.i.i\n  %clp_2.i.i10.i.i = inttoptr i64 %r_12.i.i to ptr\n  %r_3.i.i11.i.i = load i64, ptr %clp_2.i.i10.i.i, align 8\n  %r_7.i12.i.i = icmp ult i64 %r_3.i.i11.i.i, 250000000\n  br i1 %r_7.i12.i.i, label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\", label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit25.i.i.i\"\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit25.i.i.i\": ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit22.i.i.i\"\n  %r_16.i.i.i = add i64 %r_3.i.i11.i.i, -250000000\n  store i64 %r_16.i.i.i, ptr %clp_2.i.i10.i.i, align 8\n  %r_22.i.i.i = add i64 %p0, 10440\n  %r_2.not.i.i13.i.i = icmp eq i64 %r_22.i.i.i, 0\n  br i1 %r_2.not.i.i13.i.i, label %bb_2.i.i14.i.i, label %bb_1.i, !prof !0\n\nbb_2.i.i14.i.i:                                   ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit25.i.i.i\"\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\nbb_1.i:                                           ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit25.i.i.i\"\n  %clp_2.i18.i.i.i = inttoptr i64 %r_22.i.i.i to ptr\n  %r_3.i19.i.i.i = load i64, ptr %clp_2.i18.i.i.i, align 8\n  %r_28.i.i.i = add i64 %r_3.i19.i.i.i, 1\n  store i64 %r_28.i.i.i, ptr %clp_2.i18.i.i.i, align 8\n  tail call void inttoptr (i64 1546269048 to ptr)(i64 250000000, i64 %r_16.i.i.i, i64 1, i64 0, i64 0)\n  br label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\"\n\n\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\": ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i.i\", %\"blood$studio_studio.auth.verify_signer$5c5bf0741b6add277c944a252bd61408.exit.i.i\", %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit22.i.i.i\", %bb_1.i\n  %slot_5.0.i = phi i64 [ 1, %\"blood$studio_studio.auth.verify_signer$5c5bf0741b6add277c944a252bd61408.exit.i.i\" ], [ 0, %bb_1.i ], [ 3, %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit22.i.i.i\" ], [ 2, %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i.i\" ]\n  ret i64 %slot_5.0.i\n}\n\n; Function Attrs: cold nofree noreturn nounwind\ndeclare void @abort() local_unnamed_addr #2\n\nattributes #0 = { minsize nounwind nonlazybind optsize }\nattributes #1 = { minsize nounwind optsize \"less-precise-fpmad\"=\"false\" \"no-infs-fp-math\"=\"false\" \"no-nans-fp-math\"=\"false\" \"unsafe-fp-math\"=\"false\" \"warn-stack-size\"=\"16777216\" }\nattributes #2 = { cold nofree noreturn nounwind }\n\n!0 = !{!\"branch_weights\", i32 1, i32 10000}",
      "irStats": {
        "globalsCount": 0,
        "tlsCount": 0,
        "functionCount": 1,
        "irLines": 86
      },
      "disassembly": "signer-witness-vault.so:\tfile format elf64-bpf\n\nDisassembly of section .text:\n\n0000000100000000 <.text>:\n100000000: 15 01 1f 00 00 00 00 00     \tjeq r1, 0x0, +0x1f <.text+0x100>\n100000008: b7 06 00 00 02 00 00 00     \tmov64 r6, 0x2\n100000010: 79 12 00 00 00 00 00 00     \tldxdw r2, [r1 + 0x0]\n100000018: a5 02 18 00 02 00 00 00     \tjlt r2, 0x2, +0x18 <.text+0xe0>\n100000020: bf 12 00 00 00 00 00 00     \tmov64 r2, r1\n100000028: 07 02 00 00 09 00 00 00     \tadd64 r2, 0x9\n100000030: 15 02 19 00 00 00 00 00     \tjeq r2, 0x0, +0x19 <.text+0x100>\n100000038: 71 22 00 00 00 00 00 00     \tldxb r2, [r2 + 0x0]\n100000040: 15 02 15 00 00 00 00 00     \tjeq r2, 0x0, +0x15 <.text+0xf0>\n100000048: bf 12 00 00 00 00 00 00     \tmov64 r2, r1\n100000050: 07 02 00 00 c0 28 00 00     \tadd64 r2, 0x28c0\n100000058: 15 02 14 00 00 00 00 00     \tjeq r2, 0x0, +0x14 <.text+0x100>\n100000060: b7 06 00 00 03 00 00 00     \tmov64 r6, 0x3\n100000068: 79 22 00 00 00 00 00 00     \tldxdw r2, [r2 + 0x0]\n100000070: a5 02 0d 00 80 b2 e6 0e     \tjlt r2, 0xee6b280, +0xd <.text+0xe0>\n100000078: 07 02 00 00 80 4d 19 f1     \tadd64 r2, -0xee6b280\n100000080: 7b 21 c0 28 00 00 00 00     \tstxdw [r1 + 0x28c0], r2\n100000088: 07 01 00 00 c8 28 00 00     \tadd64 r1, 0x28c8\n100000090: 15 01 0d 00 00 00 00 00     \tjeq r1, 0x0, +0xd <.text+0x100>\n100000098: 79 13 00 00 00 00 00 00     \tldxdw r3, [r1 + 0x0]\n1000000a0: 07 03 00 00 01 00 00 00     \tadd64 r3, 0x1\n1000000a8: 7b 31 00 00 00 00 00 00     \tstxdw [r1 + 0x0], r3\n1000000b0: b7 06 00 00 00 00 00 00     \tmov64 r6, 0x0\n1000000b8: b7 01 00 00 80 b2 e6 0e     \tmov64 r1, 0xee6b280\n1000000c0: b7 03 00 00 01 00 00 00     \tmov64 r3, 0x1\n1000000c8: b7 04 00 00 00 00 00 00     \tmov64 r4, 0x0\n1000000d0: b7 05 00 00 00 00 00 00     \tmov64 r5, 0x0\n1000000d8: 85 00 00 00 78 31 2a 5c     \tcall 0x5c2a3178\n1000000e0: bf 60 00 00 00 00 00 00     \tmov64 r0, r6\n1000000e8: 95 00 00 00 00 00 00 00     \texit\n1000000f0: b7 06 00 00 01 00 00 00     \tmov64 r6, 0x1\n1000000f8: 05 00 fc ff 00 00 00 00     \tja -0x4 <.text+0xe0>\n100000100: 85 00 00 00 11 1a fc b6     \tcall -0x4903e5ef",
      "elfSections": [
        {
          "name": ".rodata",
          "address": "0x0000000000000000",
          "offset": 232,
          "size": 8,
          "flags": "A"
        },
        {
          "name": ".text",
          "address": "0x0000000100000000",
          "offset": 240,
          "size": 264,
          "flags": "AX"
        },
        {
          "name": ".shstrtab",
          "address": "0x0000000000000000",
          "offset": 504,
          "size": 25,
          "flags": "-"
        }
      ],
      "elfSizeBytes": 792,
      "textSizeBytes": 264,
      "rodataSizeBytes": 8,
      "rentExemptLamports": 6403200,
      "rentExemptSol": 0.006403,
      "soBase64": "f0VMRgIBAQAAAAAAAAAAAAMA9wABAAAAAAAAAAEAAABAAAAAAAAAABgCAAAAAAAAAwAAAEAAOAADAEAABAADAAEAAAAEAAAA6AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAAAAAAIAAAAAAAAAAgAAAAAAAAAAQAAAAEAAADwAAAAAAAAAAAAAAABAAAAAAAAAAEAAAAIAQAAAAAAAAgBAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFQEfAAAAAAC3BgAAAgAAAHkSAAAAAAAApQIYAAIAAAC/EgAAAAAAAAcCAAAJAAAAFQIZAAAAAABxIgAAAAAAABUCFQAAAAAAvxIAAAAAAAAHAgAAwCgAABUCFAAAAAAAtwYAAAMAAAB5IgAAAAAAAKUCDQCAsuYOBwIAAIBNGfF7IcAoAAAAAAcBAADIKAAAFQENAAAAAAB5EwAAAAAAAAcDAAABAAAAezEAAAAAAAC3BgAAAAAAALcBAACAsuYOtwMAAAEAAAC3BAAAAAAAALcFAAAAAAAAhQAAAHgxKly/YAAAAAAAAJUAAAAAAAAAtwYAAAEAAAAFAPz/AAAAAIUAAAARGvy2AC5yb2RhdGEALnRleHQALnNoc3RydGFiAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAEAAAACAAAAAAAAAAAAAAAAAAAA6AAAAAAAAAAIAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAkAAAABAAAABgAAAAAAAAAAAAAAAQAAAPAAAAAAAAAACAEAAAAAAAAAAAAAAAAAAAgAAAAAAAAAAAAAAAAAAAAPAAAAAwAAAAAAAAAAAAAAAAAAAAAAAAD4AQAAAAAAABkAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAA",
      "anchorSizeBytes": 229120,
      "exploitDiagnostics": [
        {
          "stage": "check",
          "code": "privacy_violation",
          "message": "priv struct literal is sealed to its own package and namespace: call a function from there that does this (studio.run_vault) at main.blood:50:17 (expr 20)",
          "line": 50,
          "column": 17,
          "snippet": "50 |     let proof = studio.auth.SignerWitness { authority_at }",
          "hint": null,
          "raw": "[check] rejected privacy_violation: priv struct literal is sealed to its own package and namespace: call a function from there that does this (studio.run_vault) at main.blood:50:17 (expr 20)\n  --> main.blood:50:17\n   |\n50 |     let proof = studio.auth.SignerWitness { authority_at }"
        }
      ],
      "svmRun": {
        "ok": true,
        "outcome": "ok",
        "returnCode": 0,
        "computeUnits": 130,
        "computeBudget": 200000,
        "logs": [
          "Program 4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4 invoke [1]",
          "Program log: 0xee6b280, 0x861c4680, 0x1, 0x0, 0x0",
          "Program 4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4 consumed 130 of 200000 compute units",
          "Program 4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4 success"
        ],
        "accountDelta": [
          {
            "label": "vault_balance (lamports)",
            "offset": 0,
            "before": 2500000000,
            "after": 2250000000
          },
          {
            "label": "withdraw_count",
            "offset": 8,
            "before": 0,
            "after": 1
          }
        ],
        "cuBenchmark": {
          "blood": 130,
          "pinocchio": 235,
          "anchor": 3180
        }
      }
    }
  },
  {
    "id": "zero-cost-service-layer",
    "title": "Zero-Cost Service Layer (Mock vs Live sBPF)",
    "shortTitle": "Zero-Cost Service",
    "category": "Effects & Capabilities",
    "summary": "Algebraic service layers monomorphize to raw sBPF ldxdw/stxdw while caps:[] blocks host capabilities.",
    "safeSource": "/// Zero-Cost Service Layer: pure business logic asks for `needs { ChainLedger }`.\n/// Tests wire `ChainLedger.Mock`; sBPF entrypoint wires `ChainLedger.Live` with 0 vtable cost.\nnamespace studio\n\npriv extern service Solana {\n    fn log_64(a: u64, b: u64, c: u64, d: u64, e: u64) = \"sol_log_64_\"\n}\n\npub service ChainLedger {\n    fn read_u64(at: u64) -> u64\n    fn write_u64(at: u64, val: u64)\n}\n\n/// Live sBPF layer: directly lowers to single ldxdw / stxdw instructions.\npub layer ChainLedger.Live: ChainLedger needs { std.Unsafe } {\n    fn read_u64(at: u64) -> u64 { std.ffi.Ptr.from_raw<u64>(at).read() }\n    fn write_u64(at: u64, val: u64) { std.ffi.MutPtr.from_raw<u64>(at).write(val) }\n}\n\n/// Pure deterministic mock layer for host unit tests (zero Unsafe, zero FFI).\npub layer ChainLedger.Mock: ChainLedger {\n    fn read_u64(_at: u64) -> u64 { 4_000_000_000 }\n    fn write_u64(_at: u64, _val: u64) {}\n}\n\n/// Business logic declares zero `std.Unsafe` — capabilities are explicit in `needs`.\n@overflow(wrap)\npriv fn accrue_yield(state_at: u64, yield_bps: u64) -> u64 needs { ChainLedger } {\n    let principal = ChainLedger.read_u64(state_at)\n    let reward = (principal * yield_bps) / 10_000\n    let updated = principal + reward\n    ChainLedger.write_u64(state_at, updated)\n    ChainLedger.write_u64(state_at + 8, reward)\n    updated\n}\n\n@export(\"entrypoint\")\npub fn entrypoint(input: u64) -> u64 {\n    provide { std.Unsafe } {\n        provide { Solana, ChainLedger.Live } {\n            if ChainLedger.read_u64(input) < 2 { return 1 }\n            let state_at = input + 10_432\n            let updated = accrue_yield(state_at, 50)\n            Solana.log_64(updated, 50, 0, 0, 0)\n            0\n        }\n    }\n}\n\npub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }\n",
    "exploitSource": "/// Zero-Cost Service Layer: pure business logic asks for `needs { ChainLedger }`.\n/// Tests wire `ChainLedger.Mock`; sBPF entrypoint wires `ChainLedger.Live` with 0 vtable cost.\nnamespace studio\n\npriv extern service Solana {\n    fn log_64(a: u64, b: u64, c: u64, d: u64, e: u64) = \"sol_log_64_\"\n}\n\npub service ChainLedger {\n    fn read_u64(at: u64) -> u64\n    fn write_u64(at: u64, val: u64)\n}\n\n/// Live sBPF layer: directly lowers to single ldxdw / stxdw instructions.\npub layer ChainLedger.Live: ChainLedger needs { std.Unsafe } {\n    fn read_u64(at: u64) -> u64 { std.ffi.Ptr.from_raw<u64>(at).read() }\n    fn write_u64(at: u64, val: u64) { std.ffi.MutPtr.from_raw<u64>(at).write(val) }\n}\n\n/// Pure deterministic mock layer for host unit tests (zero Unsafe, zero FFI).\npub layer ChainLedger.Mock: ChainLedger {\n    fn read_u64(_at: u64) -> u64 { 4_000_000_000 }\n    fn write_u64(_at: u64, _val: u64) {}\n}\n\n/// Business logic declares zero `std.Unsafe` — capabilities are explicit in `needs`.\n@overflow(wrap)\npriv fn accrue_yield(state_at: u64, yield_bps: u64) -> u64 needs { ChainLedger } {\n    // EXPLOIT INJECTED: try to sneak host Clock.Live inside a caps:[] pure handler\n    let _leaked = provide { std.sys.Clock.Live } { std.sys.Clock.now() }\n    let principal = ChainLedger.read_u64(state_at)\n    let reward = (principal * yield_bps) / 10_000\n    let updated = principal + reward\n    ChainLedger.write_u64(state_at, updated)\n    ChainLedger.write_u64(state_at + 8, reward)\n    updated\n}\n\n@export(\"entrypoint\")\npub fn entrypoint(input: u64) -> u64 {\n    provide { std.Unsafe } {\n        provide { Solana, ChainLedger.Live } {\n            if ChainLedger.read_u64(input) < 2 { return 1 }\n            let state_at = input + 10_432\n            let updated = accrue_yield(state_at, 50)\n            Solana.log_64(updated, 50, 0, 0, 0)\n            0\n        }\n    }\n}\n\npub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }\n",
    "exploitLabel": "Sneak Host Clock",
    "exploitSummary": "Attempts to wire std.sys.Clock.Live inside a pure caps:[] on-chain handler.",
    "expectedErrorCode": "service_wiring",
    "rustComparison": "Compiles cleanly -> ambient capabilities & dynamic trait object dispatch overhead",
    "bloodComparison": "Refused at compile time (service_wiring) under caps:[] while Live layer inlines to 0 vtables",
    "stateBeforeHex": "00286bee000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
    "ixDataHex": "3200000000000000",
    "preverified": {
      "safeCheckMs": 22,
      "exploitCheckMs": 160,
      "compileMs": 1299,
      "llvmIr": "; ModuleID = 'zero-cost-service-layer.ll'\nsource_filename = \"llvm-link\"\ntarget datalayout = \"e-m:e-p:64:64-i64:64-n32:64-S128\"\ntarget triple = \"sbf-solana-solana\"\n\n; Function Attrs: inlinehint minsize nofree nounwind optsize\ndefine internal fastcc noundef i64 @\"blood$studio_studio.ChainLedger.Live_a27d428ecf6bf1d6ba11f15d749b72065$955b60cfbcb41a703f60fb46432bab60\"(i64 noundef %arg_0) unnamed_addr #0 {\nentry_alloca:\n  %r_2.not.i = icmp eq i64 %arg_0, 0\n  br i1 %r_2.not.i, label %bb_2.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit\", !prof !0\n\nbb_2.i:                                           ; preds = %entry_alloca\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit\": ; preds = %entry_alloca\n  %clp_2.i = inttoptr i64 %arg_0 to ptr\n  %r_3.i = load i64, ptr %clp_2.i, align 8\n  ret i64 %r_3.i\n}\n\n; Function Attrs: mustprogress nocallback nocreateundeforpoison nofree nosync nounwind speculatable willreturn memory(none)\ndeclare { i64, i1 } @llvm.uadd.with.overflow.i64(i64, i64) #1\n\n; Function Attrs: minsize nounwind nonlazybind optsize\ndeclare void @sol_log_64_(i64, i64, i64, i64, i64) local_unnamed_addr #2\n\n; Function Attrs: inlinehint minsize nofree nounwind optsize\ndefine internal fastcc void @\"blood$studio_studio.ChainLedger.Live_d4a84e82ea7f00dc1b0d3fe9031ed1934$18cfc7164ddd182e5c7cefd24c5ed256\"(i64 noundef %arg_0, i64 noundef %arg_1) unnamed_addr #0 {\nentry_alloca:\n  %r_2.not.i = icmp eq i64 %arg_0, 0\n  br i1 %r_2.not.i, label %bb_2.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit\", !prof !0\n\nbb_2.i:                                           ; preds = %entry_alloca\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit\": ; preds = %entry_alloca\n  %csp_2.i = inttoptr i64 %arg_0 to ptr\n  store i64 %arg_1, ptr %csp_2.i, align 8\n  ret void\n}\n\n; Function Attrs: minsize nounwind optsize\ndefine range(i64 0, 2) i64 @entrypoint(i64 %p0) local_unnamed_addr #3 {\nentry:\n  %r_1.i = tail call fastcc i64 @\"blood$studio_studio.ChainLedger.Live_a27d428ecf6bf1d6ba11f15d749b72065$955b60cfbcb41a703f60fb46432bab60\"(i64 %p0)\n  %r_3.i = icmp ult i64 %r_1.i, 2\n  br i1 %r_3.i, label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\", label %bb_4.i\n\nbb_4.i:                                           ; preds = %entry\n  %ovp_0.i = tail call { i64, i1 } @llvm.uadd.with.overflow.i64(i64 %p0, i64 10432)\n  %ovb_0.i = extractvalue { i64, i1 } %ovp_0.i, 1\n  br i1 %ovb_0.i, label %ov_trap_0.i, label %ov_ok_0.i, !prof !0\n\nov_trap_0.i:                                      ; preds = %bb_4.i\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\nov_ok_0.i:                                        ; preds = %bb_4.i\n  %r_9.i = extractvalue { i64, i1 } %ovp_0.i, 0\n  %r_1.i.i = tail call fastcc i64 @\"blood$studio_studio.ChainLedger.Live_a27d428ecf6bf1d6ba11f15d749b72065$955b60cfbcb41a703f60fb46432bab60\"(i64 %r_9.i)\n  %r_4.i.i = mul i64 %r_1.i.i, 50\n  %r_6.i.i = udiv i64 %r_4.i.i, 10000\n  %r_9.i.i = add i64 %r_6.i.i, %r_1.i.i\n  tail call fastcc void @\"blood$studio_studio.ChainLedger.Live_d4a84e82ea7f00dc1b0d3fe9031ed1934$18cfc7164ddd182e5c7cefd24c5ed256\"(i64 %r_9.i, i64 %r_9.i.i)\n  %r_15.i.i = add i64 %r_9.i, 8\n  tail call fastcc void @\"blood$studio_studio.ChainLedger.Live_d4a84e82ea7f00dc1b0d3fe9031ed1934$18cfc7164ddd182e5c7cefd24c5ed256\"(i64 %r_15.i.i, i64 %r_6.i.i)\n  tail call void inttoptr (i64 1546269048 to ptr)(i64 %r_9.i.i, i64 50, i64 0, i64 0, i64 0)\n  br label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\"\n\n\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\": ; preds = %entry, %ov_ok_0.i\n  %common.ret.op.i = phi i64 [ 0, %ov_ok_0.i ], [ 1, %entry ]\n  ret i64 %common.ret.op.i\n}\n\n; Function Attrs: cold nofree noreturn nounwind\ndeclare void @abort() local_unnamed_addr #4\n\nattributes #0 = { inlinehint minsize nofree nounwind optsize \"less-precise-fpmad\"=\"false\" \"no-infs-fp-math\"=\"false\" \"no-nans-fp-math\"=\"false\" \"unsafe-fp-math\"=\"false\" \"warn-stack-size\"=\"16777216\" }\nattributes #1 = { mustprogress nocallback nocreateundeforpoison nofree nosync nounwind speculatable willreturn memory(none) }\nattributes #2 = { minsize nounwind nonlazybind optsize }\nattributes #3 = { minsize nounwind optsize \"less-precise-fpmad\"=\"false\" \"no-infs-fp-math\"=\"false\" \"no-nans-fp-math\"=\"false\" \"unsafe-fp-math\"=\"false\" \"warn-stack-size\"=\"16777216\" }\nattributes #4 = { cold nofree noreturn nounwind }\n\n!0 = !{!\"branch_weights\", i32 1, i32 10000}",
      "irStats": {
        "globalsCount": 0,
        "tlsCount": 0,
        "functionCount": 3,
        "irLines": 86
      },
      "disassembly": "zero-cost-service-layer.so:\tfile format elf64-bpf\n\nDisassembly of section .text:\n\n0000000100000000 <.text>:\n100000000: 15 01 1b 00 00 00 00 00     \tjeq r1, 0x0, +0x1b <.text+0xe0>\n100000008: b7 06 00 00 01 00 00 00     \tmov64 r6, 0x1\n100000010: 79 12 00 00 00 00 00 00     \tldxdw r2, [r1 + 0x0]\n100000018: a5 02 16 00 02 00 00 00     \tjlt r2, 0x2, +0x16 <.text+0xd0>\n100000020: bf 12 00 00 00 00 00 00     \tmov64 r2, r1\n100000028: 07 02 00 00 c0 28 00 00     \tadd64 r2, 0x28c0\n100000030: b7 03 00 00 01 00 00 00     \tmov64 r3, 0x1\n100000038: ad 12 01 00 00 00 00 00     \tjlt r2, r1, +0x1 <.text+0x48>\n100000040: b7 03 00 00 00 00 00 00     \tmov64 r3, 0x0\n100000048: 15 03 12 00 01 00 00 00     \tjeq r3, 0x1, +0x12 <.text+0xe0>\n100000050: 79 24 00 00 00 00 00 00     \tldxdw r4, [r2 + 0x0]\n100000058: bf 43 00 00 00 00 00 00     \tmov64 r3, r4\n100000060: 27 03 00 00 32 00 00 00     \tmul64 r3, 0x32\n100000068: 37 03 00 00 10 27 00 00     \tdiv64 r3, 0x2710\n100000070: bf 31 00 00 00 00 00 00     \tmov64 r1, r3\n100000078: 0f 41 00 00 00 00 00 00     \tadd64 r1, r4\n100000080: 7b 12 00 00 00 00 00 00     \tstxdw [r2 + 0x0], r1\n100000088: 07 02 00 00 08 00 00 00     \tadd64 r2, 0x8\n100000090: 15 02 09 00 00 00 00 00     \tjeq r2, 0x0, +0x9 <.text+0xe0>\n100000098: 7b 32 00 00 00 00 00 00     \tstxdw [r2 + 0x0], r3\n1000000a0: b7 06 00 00 00 00 00 00     \tmov64 r6, 0x0\n1000000a8: b7 02 00 00 32 00 00 00     \tmov64 r2, 0x32\n1000000b0: b7 03 00 00 00 00 00 00     \tmov64 r3, 0x0\n1000000b8: b7 04 00 00 00 00 00 00     \tmov64 r4, 0x0\n1000000c0: b7 05 00 00 00 00 00 00     \tmov64 r5, 0x0\n1000000c8: 85 00 00 00 78 31 2a 5c     \tcall 0x5c2a3178\n1000000d0: bf 60 00 00 00 00 00 00     \tmov64 r0, r6\n1000000d8: 95 00 00 00 00 00 00 00     \texit\n1000000e0: 85 00 00 00 11 1a fc b6     \tcall -0x4903e5ef",
      "elfSections": [
        {
          "name": ".rodata",
          "address": "0x0000000000000000",
          "offset": 232,
          "size": 8,
          "flags": "A"
        },
        {
          "name": ".text",
          "address": "0x0000000100000000",
          "offset": 240,
          "size": 232,
          "flags": "AX"
        },
        {
          "name": ".shstrtab",
          "address": "0x0000000000000000",
          "offset": 472,
          "size": 25,
          "flags": "-"
        }
      ],
      "elfSizeBytes": 760,
      "textSizeBytes": 232,
      "rodataSizeBytes": 8,
      "rentExemptLamports": 6180480,
      "rentExemptSol": 0.00618,
      "soBase64": "f0VMRgIBAQAAAAAAAAAAAAMA9wABAAAAAAAAAAEAAABAAAAAAAAAAPgBAAAAAAAAAwAAAEAAOAADAEAABAADAAEAAAAEAAAA6AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAAAAAAIAAAAAAAAAAgAAAAAAAAAAQAAAAEAAADwAAAAAAAAAAAAAAABAAAAAAAAAAEAAADoAAAAAAAAAOgAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFQEbAAAAAAC3BgAAAQAAAHkSAAAAAAAApQIWAAIAAAC/EgAAAAAAAAcCAADAKAAAtwMAAAEAAACtEgEAAAAAALcDAAAAAAAAFQMSAAEAAAB5JAAAAAAAAL9DAAAAAAAAJwMAADIAAAA3AwAAECcAAL8xAAAAAAAAD0EAAAAAAAB7EgAAAAAAAAcCAAAIAAAAFQIJAAAAAAB7MgAAAAAAALcGAAAAAAAAtwIAADIAAAC3AwAAAAAAALcEAAAAAAAAtwUAAAAAAACFAAAAeDEqXL9gAAAAAAAAlQAAAAAAAACFAAAAERr8tgAucm9kYXRhAC50ZXh0AC5zaHN0cnRhYgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAABAAAAAgAAAAAAAAAAAAAAAAAAAOgAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAJAAAAAQAAAAYAAAAAAAAAAAAAAAEAAADwAAAAAAAAAOgAAAAAAAAAAAAAAAAAAAAIAAAAAAAAAAAAAAAAAAAADwAAAAMAAAAAAAAAAAAAAAAAAAAAAAAA2AEAAAAAAAAZAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAA==",
      "anchorSizeBytes": 224640,
      "exploitDiagnostics": [
        {
          "stage": "access",
          "code": "service_wiring",
          "message": "cannot provide `std.sys.Clock.Live`: package does not declare capability `.Clock` (studio:studio.accrue_yield) at main.blood:30:19 (expr 1)",
          "line": 30,
          "column": 19,
          "snippet": "30 |     let _leaked = provide { std.sys.Clock.Live } { std.sys.Clock.now() }",
          "hint": "add the missing capability to `caps: [...]` in `package.blood`, or provide only the needed layers",
          "raw": "[access] rejected service_wiring: cannot provide `std.sys.Clock.Live`: package does not declare capability `.Clock` (studio:studio.accrue_yield) at main.blood:30:19 (expr 1)\n  --> main.blood:30:19\n   |\n30 |     let _leaked = provide { std.sys.Clock.Live } { std.sys.Clock.now() }\n  hint: add the missing capability to `caps: [...]` in `package.blood`, or provide only the needed layers"
        }
      ],
      "svmRun": {
        "ok": true,
        "outcome": "ok",
        "returnCode": 0,
        "computeUnits": 128,
        "computeBudget": 200000,
        "logs": [
          "Program 4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4 invoke [1]",
          "Program log: 0xef9c5500, 0x32, 0x0, 0x0, 0x0",
          "Program 4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4 consumed 128 of 200000 compute units",
          "Program 4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4 success"
        ],
        "accountDelta": [
          {
            "label": "principal (lamports)",
            "offset": 0,
            "before": 4000000000,
            "after": 4020000000
          },
          {
            "label": "last_reward (lamports)",
            "offset": 8,
            "before": 0,
            "after": 20000000
          }
        ],
        "cuBenchmark": {
          "blood": 128,
          "pinocchio": 220,
          "anchor": 2940
        }
      }
    }
  },
  {
    "id": "blood-prop-amm-quote",
    "title": "Blood Prop-AMM Quote Update (<200 CU)",
    "shortTitle": "Prop-AMM Quote",
    "category": "Contracts & HFT",
    "summary": "46 CU zero-CPI in-place oracle quote refresh with static spread contract enforcement.",
    "safeSource": "/// Blood Prop-AMM Quote Update (<200 CU): zero-CPI in-place oracle quote refresh.\n/// `requires spread_bps <= 500` guards quote invariants statically and feeds LLVM's optimizer.\nnamespace studio\n\n@inline(always)\npriv fn load_u8(at: u64) -> u8 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u8>(at).read() }\n\n@inline(always)\npriv fn load_u64(at: u64) -> u64 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u64>(at).read() }\n\n@inline(always)\npriv fn store_u64(at: u64, val: u64) needs { std.Unsafe } { std.ffi.MutPtr.from_raw<u64>(at).write(val) }\n\n@inline(always)\n@overflow(wrap)\npriv fn compute_ask(bid: u64, spread_bps: u64) -> u64 requires spread_bps <= 500 {\n    bid + (bid * spread_bps) / 10_000\n}\n\n@export(\"entrypoint\")\n@overflow(wrap)\npub fn entrypoint(input: u64) -> u64 {\n    provide { std.Unsafe } {\n        if load_u64(input) < 2 { return 1 }\n        // Verify market-maker authority signed this quote update\n        if load_u8(input + 9) == 0 { return 2 }\n        let state_at = input + 10_432\n        let ix_len = load_u64(input + 20_744)\n        if ix_len < 16 { return 3 }\n        let bid = load_u64(input + 20_752)\n        let spread_bps = load_u64(input + 20_760)\n        if bid == 0 || spread_bps > 500 { return 4 }\n        let ask = compute_ask(bid, spread_bps)\n        let seq = load_u64(state_at + 24)\n        store_u64(state_at, bid)\n        store_u64(state_at + 8, ask)\n        store_u64(state_at + 16, spread_bps)\n        store_u64(state_at + 24, seq + 1)\n        0\n    }\n}\n\npub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }\n",
    "exploitSource": "/// Blood Prop-AMM Quote Update (<200 CU): zero-CPI in-place oracle quote refresh.\n/// `requires spread_bps <= 500` guards quote invariants statically and feeds LLVM's optimizer.\nnamespace studio\n\n@inline(always)\npriv fn load_u8(at: u64) -> u8 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u8>(at).read() }\n\n@inline(always)\npriv fn load_u64(at: u64) -> u64 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u64>(at).read() }\n\n@inline(always)\npriv fn store_u64(at: u64, val: u64) needs { std.Unsafe } { std.ffi.MutPtr.from_raw<u64>(at).write(val) }\n\n@inline(always)\n@overflow(wrap)\npriv fn compute_ask(bid: u64, spread_bps: u64) -> u64 requires spread_bps <= 500 {\n    bid + (bid * spread_bps) / 10_000\n}\n\n@export(\"entrypoint\")\n@overflow(wrap)\npub fn entrypoint(input: u64) -> u64 {\n    provide { std.Unsafe } {\n        if load_u64(input) < 2 { return 1 }\n        // Verify market-maker authority signed this quote update\n        if load_u8(input + 9) == 0 { return 2 }\n        let state_at = input + 10_432\n        let ix_len = load_u64(input + 20_744)\n        if ix_len < 16 { return 3 }\n        let bid = load_u64(input + 20_752)\n        if bid == 0 { return 4 }\n        // EXPLOIT INJECTED: hardcode toxic 2,500 bps (25%) spread breaking `requires spread_bps <= 500`\n        let ask = compute_ask(bid, 2_500)\n        let seq = load_u64(state_at + 24)\n        store_u64(state_at, bid)\n        store_u64(state_at + 8, ask)\n        store_u64(state_at + 16, 2_500)\n        store_u64(state_at + 24, seq + 1)\n        0\n    }\n}\n\npub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }\n",
    "exploitLabel": "Inject 2500 bps Spread",
    "exploitSummary": "Hardcodes a toxic 2,500 bps (25%) spread violating requires spread_bps <= 500.",
    "expectedErrorCode": "contract_violation_static",
    "rustComparison": "Compiles cleanly -> unchecked spread constant corrupts live market-maker quotes",
    "bloodComparison": "Refused at compile time (contract_violation_static) + executes in 46 CU on sBPF v3",
    "stateBeforeHex": "203fff0a00000000d40f020b000000000a0000000000000029000000000000000000000000000000000000000000000000000000000000000000000000000000",
    "ixDataHex": "80ed090b000000000c00000000000000",
    "preverified": {
      "safeCheckMs": 22,
      "exploitCheckMs": 183,
      "compileMs": 1406,
      "llvmIr": "; ModuleID = 'blood-prop-amm-quote.ll'\nsource_filename = \"llvm-link\"\ntarget datalayout = \"e-m:e-p:64:64-i64:64-n32:64-S128\"\ntarget triple = \"sbf-solana-solana\"\n\n; Function Attrs: minsize nofree nounwind optsize\ndefine range(i64 0, 5) i64 @entrypoint(i64 %p0) local_unnamed_addr #0 {\nentry:\n  %r_2.not.i.i = icmp eq i64 %p0, 0\n  br i1 %r_2.not.i.i, label %bb_2.i54.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i\", !prof !0\n\nbb_2.i54.i:                                       ; preds = %entry\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i\": ; preds = %entry\n  %clp_2.i52.i = inttoptr i64 %p0 to ptr\n  %r_3.i53.i = load i64, ptr %clp_2.i52.i, align 8\n  %r_3.i = icmp ult i64 %r_3.i53.i, 2\n  br i1 %r_3.i, label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\", label %bb_4.i\n\nbb_4.i:                                           ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i\"\n  %r_9.i = add i64 %p0, 9\n  %r_2.not.i67.i = icmp eq i64 %r_9.i, 0\n  br i1 %r_2.not.i67.i, label %bb_2.i68.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit69.i\", !prof !0\n\nbb_2.i68.i:                                       ; preds = %bb_4.i\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit69.i\": ; preds = %bb_4.i\n  %clp_2.i.i = inttoptr i64 %r_9.i to ptr\n  %r_3.i.i = load i8, ptr %clp_2.i.i, align 1\n  %r_12.i = icmp eq i8 %r_3.i.i, 0\n  br i1 %r_12.i, label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\", label %bb_8.i\n\nbb_8.i:                                           ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit69.i\"\n  %r_18.i = add i64 %p0, 10432\n  %r_21.i = add i64 %p0, 20744\n  %r_2.not.i55.i = icmp eq i64 %r_21.i, 0\n  br i1 %r_2.not.i55.i, label %bb_2.i56.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit57.i\", !prof !0\n\nbb_2.i56.i:                                       ; preds = %bb_8.i\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit57.i\": ; preds = %bb_8.i\n  %clp_2.i49.i = inttoptr i64 %r_21.i to ptr\n  %r_3.i50.i = load i64, ptr %clp_2.i49.i, align 8\n  %r_25.i = icmp ult i64 %r_3.i50.i, 16\n  br i1 %r_25.i, label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\", label %bb_12.i\n\nbb_12.i:                                          ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit57.i\"\n  %r_31.i = add i64 %p0, 20752\n  %r_2.not.i58.i = icmp eq i64 %r_31.i, 0\n  br i1 %r_2.not.i58.i, label %bb_2.i59.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit60.i\", !prof !0\n\nbb_2.i59.i:                                       ; preds = %bb_12.i\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit60.i\": ; preds = %bb_12.i\n  %clp_2.i46.i = inttoptr i64 %r_31.i to ptr\n  %r_3.i47.i = load i64, ptr %clp_2.i46.i, align 8\n  %r_35.i = add i64 %p0, 20760\n  %r_2.not.i61.i = icmp eq i64 %r_35.i, 0\n  br i1 %r_2.not.i61.i, label %bb_2.i62.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit63.i\", !prof !0\n\nbb_2.i62.i:                                       ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit60.i\"\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit63.i\": ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit60.i\"\n  %clp_2.i43.i = inttoptr i64 %r_35.i to ptr\n  %r_3.i44.i = load i64, ptr %clp_2.i43.i, align 8\n  %r_39.i = icmp eq i64 %r_3.i47.i, 0\n  %r_42.i = icmp ugt i64 %r_3.i44.i, 500\n  %or.cond.i = or i1 %r_39.i, %r_42.i\n  br i1 %or.cond.i, label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\", label %\"blood$studio_studio.compute_ask$177561497a54ff90db29b6feaaff059b.exit.i\"\n\n\"blood$studio_studio.compute_ask$177561497a54ff90db29b6feaaff059b.exit.i\": ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit63.i\"\n  %r_6.i.i = mul i64 %r_3.i44.i, %r_3.i47.i\n  %r_8.i.i = udiv i64 %r_6.i.i, 10000\n  %r_10.i.i = add i64 %r_8.i.i, %r_3.i47.i\n  %r_54.i = add i64 %p0, 10456\n  %r_2.not.i64.i = icmp eq i64 %r_54.i, 0\n  br i1 %r_2.not.i64.i, label %bb_2.i65.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit66.i\", !prof !0\n\nbb_2.i65.i:                                       ; preds = %\"blood$studio_studio.compute_ask$177561497a54ff90db29b6feaaff059b.exit.i\"\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit66.i\": ; preds = %\"blood$studio_studio.compute_ask$177561497a54ff90db29b6feaaff059b.exit.i\"\n  %clp_2.i40.i = inttoptr i64 %r_54.i to ptr\n  %r_3.i41.i = load i64, ptr %clp_2.i40.i, align 8\n  %r_2.not.i70.i = icmp eq i64 %r_18.i, 0\n  br i1 %r_2.not.i70.i, label %bb_2.i71.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit72.i\", !prof !0\n\nbb_2.i71.i:                                       ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit66.i\"\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit72.i\": ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit66.i\"\n  %csp_2.i37.i = inttoptr i64 %r_18.i to ptr\n  store i64 %r_3.i47.i, ptr %csp_2.i37.i, align 8\n  %r_61.i = add i64 %p0, 10440\n  %r_2.not.i73.i = icmp eq i64 %r_61.i, 0\n  br i1 %r_2.not.i73.i, label %bb_2.i74.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit75.i\", !prof !0\n\nbb_2.i74.i:                                       ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit72.i\"\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit75.i\": ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit72.i\"\n  %csp_2.i35.i = inttoptr i64 %r_61.i to ptr\n  store i64 %r_10.i.i, ptr %csp_2.i35.i, align 8\n  %r_66.i = add i64 %p0, 10448\n  %r_2.not.i76.i = icmp eq i64 %r_66.i, 0\n  br i1 %r_2.not.i76.i, label %bb_2.i77.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit81.i\", !prof !0\n\nbb_2.i77.i:                                       ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit75.i\"\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit81.i\": ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit75.i\"\n  %csp_2.i33.i = inttoptr i64 %r_66.i to ptr\n  store i64 %r_3.i44.i, ptr %csp_2.i33.i, align 8\n  %r_74.i = add i64 %r_3.i41.i, 1\n  store i64 %r_74.i, ptr %clp_2.i40.i, align 8\n  br label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\"\n\n\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\": ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i\", %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit69.i\", %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit57.i\", %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit63.i\", %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit81.i\"\n  %common.ret.op.i = phi i64 [ 0, %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit81.i\" ], [ 1, %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i\" ], [ 2, %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit69.i\" ], [ 3, %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit57.i\" ], [ 4, %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit63.i\" ]\n  ret i64 %common.ret.op.i\n}\n\n; Function Attrs: cold nofree noreturn nounwind\ndeclare void @abort() local_unnamed_addr #1\n\nattributes #0 = { minsize nofree nounwind optsize \"less-precise-fpmad\"=\"false\" \"no-infs-fp-math\"=\"false\" \"no-nans-fp-math\"=\"false\" \"unsafe-fp-math\"=\"false\" \"warn-stack-size\"=\"16777216\" }\nattributes #1 = { cold nofree noreturn nounwind }\n\n!0 = !{!\"branch_weights\", i32 1, i32 10000}",
      "irStats": {
        "globalsCount": 0,
        "tlsCount": 0,
        "functionCount": 1,
        "irLines": 143
      },
      "disassembly": "blood-prop-amm-quote.so:\tfile format elf64-bpf\n\nDisassembly of section .text:\n\n0000000100000000 <.text>:\n100000000: 15 01 2e 00 00 00 00 00     \tjeq r1, 0x0, +0x2e <.text+0x178>\n100000008: b7 00 00 00 01 00 00 00     \tmov64 r0, 0x1\n100000010: 79 12 00 00 00 00 00 00     \tldxdw r2, [r1 + 0x0]\n100000018: a5 02 2a 00 02 00 00 00     \tjlt r2, 0x2, +0x2a <.text+0x170>\n100000020: bf 12 00 00 00 00 00 00     \tmov64 r2, r1\n100000028: 07 02 00 00 09 00 00 00     \tadd64 r2, 0x9\n100000030: 15 02 28 00 00 00 00 00     \tjeq r2, 0x0, +0x28 <.text+0x178>\n100000038: 71 22 00 00 00 00 00 00     \tldxb r2, [r2 + 0x0]\n100000040: 15 02 24 00 00 00 00 00     \tjeq r2, 0x0, +0x24 <.text+0x168>\n100000048: bf 12 00 00 00 00 00 00     \tmov64 r2, r1\n100000050: 07 02 00 00 08 51 00 00     \tadd64 r2, 0x5108\n100000058: 15 02 23 00 00 00 00 00     \tjeq r2, 0x0, +0x23 <.text+0x178>\n100000060: b7 00 00 00 03 00 00 00     \tmov64 r0, 0x3\n100000068: 79 22 00 00 00 00 00 00     \tldxdw r2, [r2 + 0x0]\n100000070: a5 02 1f 00 10 00 00 00     \tjlt r2, 0x10, +0x1f <.text+0x170>\n100000078: 15 01 1f 00 f0 ae ff ff     \tjeq r1, -0x5110, +0x1f <.text+0x178>\n100000080: bf 12 00 00 00 00 00 00     \tmov64 r2, r1\n100000088: 07 02 00 00 18 51 00 00     \tadd64 r2, 0x5118\n100000090: 15 02 1c 00 00 00 00 00     \tjeq r2, 0x0, +0x1c <.text+0x178>\n100000098: 79 14 10 51 00 00 00 00     \tldxdw r4, [r1 + 0x5110]\n1000000a0: b7 00 00 00 04 00 00 00     \tmov64 r0, 0x4\n1000000a8: 15 04 18 00 00 00 00 00     \tjeq r4, 0x0, +0x18 <.text+0x170>\n1000000b0: 79 22 00 00 00 00 00 00     \tldxdw r2, [r2 + 0x0]\n1000000b8: 25 02 16 00 f4 01 00 00     \tjgt r2, 0x1f4, +0x16 <.text+0x170>\n1000000c0: bf 13 00 00 00 00 00 00     \tmov64 r3, r1\n1000000c8: 07 03 00 00 d8 28 00 00     \tadd64 r3, 0x28d8\n1000000d0: 15 03 14 00 00 00 00 00     \tjeq r3, 0x0, +0x14 <.text+0x178>\n1000000d8: bf 15 00 00 00 00 00 00     \tmov64 r5, r1\n1000000e0: 07 05 00 00 c0 28 00 00     \tadd64 r5, 0x28c0\n1000000e8: 15 05 11 00 00 00 00 00     \tjeq r5, 0x0, +0x11 <.text+0x178>\n1000000f0: 79 35 00 00 00 00 00 00     \tldxdw r5, [r3 + 0x0]\n1000000f8: 7b 41 c0 28 00 00 00 00     \tstxdw [r1 + 0x28c0], r4\n100000100: 15 01 0e 00 38 d7 ff ff     \tjeq r1, -0x28c8, +0xe <.text+0x178>\n100000108: bf 20 00 00 00 00 00 00     \tmov64 r0, r2\n100000110: 2f 40 00 00 00 00 00 00     \tmul64 r0, r4\n100000118: 37 00 00 00 10 27 00 00     \tdiv64 r0, 0x2710\n100000120: 0f 40 00 00 00 00 00 00     \tadd64 r0, r4\n100000128: 7b 01 c8 28 00 00 00 00     \tstxdw [r1 + 0x28c8], r0\n100000130: 07 01 00 00 d0 28 00 00     \tadd64 r1, 0x28d0\n100000138: 15 01 07 00 00 00 00 00     \tjeq r1, 0x0, +0x7 <.text+0x178>\n100000140: 7b 21 00 00 00 00 00 00     \tstxdw [r1 + 0x0], r2\n100000148: 07 05 00 00 01 00 00 00     \tadd64 r5, 0x1\n100000150: 7b 53 00 00 00 00 00 00     \tstxdw [r3 + 0x0], r5\n100000158: b7 00 00 00 00 00 00 00     \tmov64 r0, 0x0\n100000160: 05 00 01 00 00 00 00 00     \tja +0x1 <.text+0x170>\n100000168: b7 00 00 00 02 00 00 00     \tmov64 r0, 0x2\n100000170: 95 00 00 00 00 00 00 00     \texit\n100000178: 85 00 00 00 11 1a fc b6     \tcall -0x4903e5ef",
      "elfSections": [
        {
          "name": ".rodata",
          "address": "0x0000000000000000",
          "offset": 232,
          "size": 8,
          "flags": "A"
        },
        {
          "name": ".text",
          "address": "0x0000000100000000",
          "offset": 240,
          "size": 384,
          "flags": "AX"
        },
        {
          "name": ".shstrtab",
          "address": "0x0000000000000000",
          "offset": 624,
          "size": 25,
          "flags": "-"
        }
      ],
      "elfSizeBytes": 912,
      "textSizeBytes": 384,
      "rodataSizeBytes": 8,
      "rentExemptLamports": 7238400,
      "rentExemptSol": 0.007238,
      "soBase64": "f0VMRgIBAQAAAAAAAAAAAAMA9wABAAAAAAAAAAEAAABAAAAAAAAAAJACAAAAAAAAAwAAAEAAOAADAEAABAADAAEAAAAEAAAA6AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAAAAAAIAAAAAAAAAAgAAAAAAAAAAQAAAAEAAADwAAAAAAAAAAAAAAABAAAAAAAAAAEAAACAAQAAAAAAAIABAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFQEuAAAAAAC3AAAAAQAAAHkSAAAAAAAApQIqAAIAAAC/EgAAAAAAAAcCAAAJAAAAFQIoAAAAAABxIgAAAAAAABUCJAAAAAAAvxIAAAAAAAAHAgAACFEAABUCIwAAAAAAtwAAAAMAAAB5IgAAAAAAAKUCHwAQAAAAFQEfAPCu//+/EgAAAAAAAAcCAAAYUQAAFQIcAAAAAAB5FBBRAAAAALcAAAAEAAAAFQQYAAAAAAB5IgAAAAAAACUCFgD0AQAAvxMAAAAAAAAHAwAA2CgAABUDFAAAAAAAvxUAAAAAAAAHBQAAwCgAABUFEQAAAAAAeTUAAAAAAAB7QcAoAAAAABUBDgA41///vyAAAAAAAAAvQAAAAAAAADcAAAAQJwAAD0AAAAAAAAB7AcgoAAAAAAcBAADQKAAAFQEHAAAAAAB7IQAAAAAAAAcFAAABAAAAe1MAAAAAAAC3AAAAAAAAAAUAAQAAAAAAtwAAAAIAAACVAAAAAAAAAIUAAAARGvy2AC5yb2RhdGEALnRleHQALnNoc3RydGFiAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAEAAAACAAAAAAAAAAAAAAAAAAAA6AAAAAAAAAAIAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAkAAAABAAAABgAAAAAAAAAAAAAAAQAAAPAAAAAAAAAAgAEAAAAAAAAAAAAAAAAAAAgAAAAAAAAAAAAAAAAAAAAPAAAAAwAAAAAAAAAAAAAAAAAAAAAAAABwAgAAAAAAABkAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAA",
      "anchorSizeBytes": 218368,
      "exploitDiagnostics": [
        {
          "stage": "check",
          "code": "contract_violation_static",
          "message": "the arguments here always break a `requires` of the function called: pass values that meet it, or correct the rule (studio.entrypoint) at main.blood:33:19 (expr 52)",
          "line": 33,
          "column": 19,
          "snippet": "33 |         let ask = compute_ask(bid, 2_500)",
          "hint": null,
          "raw": "[check] rejected contract_violation_static: the arguments here always break a `requires` of the function called: pass values that meet it, or correct the rule (studio.entrypoint) at main.blood:33:19 (expr 52)\n  --> main.blood:33:19\n   |\n33 |         let ask = compute_ask(bid, 2_500)"
        }
      ],
      "svmRun": {
        "ok": true,
        "outcome": "ok",
        "returnCode": 0,
        "computeUnits": 46,
        "computeBudget": 200000,
        "logs": [
          "Program 4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4 invoke [1]",
          "Program 4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4 consumed 46 of 200000 compute units",
          "Program 4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4 success"
        ],
        "accountDelta": [
          {
            "label": "bid_price (1e-6)",
            "offset": 0,
            "before": 184500000,
            "after": 185200000
          },
          {
            "label": "ask_price (1e-6)",
            "offset": 8,
            "before": 184684500,
            "after": 185422240
          },
          {
            "label": "spread_bps",
            "offset": 16,
            "before": 10,
            "after": 12
          },
          {
            "label": "update_seq",
            "offset": 24,
            "before": 41,
            "after": 42
          }
        ],
        "cuBenchmark": {
          "blood": 46,
          "pinocchio": 138,
          "anchor": 2680
        }
      }
    }
  },
  {
    "id": "fast-div-cpmm-swap",
    "title": "Fast-Div Blood CPMM Swap",
    "shortTitle": "CPMM Swap",
    "category": "128-Bit AMM",
    "summary": "128-bit constant-product x*y=k swap adapted from Blood AMM with static fee cap and k-invariant check.",
    "safeSource": "/// Fast-Div Blood CPMM Swap: 128-bit constant-product x*y=k curve adapted from Blood AMM.\n/// Enforces fee ceiling via `requires` and post-swap k-invariant before mutating reserves.\nnamespace studio\n\npriv extern service Solana {\n    fn log_64(a: u64, b: u64, c: u64, d: u64, e: u64) = \"sol_log_64_\"\n}\n\npriv const HALF: u64 = 0xffff_ffff\n\n@derive(Copy, Eq)\npub struct Wide { high: u64, low: u64 }\n\n@inline(always)\npriv fn load_u64(at: u64) -> u64 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u64>(at).read() }\n\n@inline(always)\npriv fn store_u64(at: u64, val: u64) needs { std.Unsafe } { std.ffi.MutPtr.from_raw<u64>(at).write(val) }\n\n@overflow(wrap)\npriv fn multiply(a: u64, b: u64) -> Wide {\n    let (a1, a0) = (a >> 32, a & HALF)\n    let (b1, b0) = (b >> 32, b & HALF)\n    let low = a0 * b0\n    let middle = a1 * b0 + (low >> 32)\n    let cross = a0 * b1 + (middle & HALF)\n    Wide { high: a1 * b1 + (middle >> 32) + (cross >> 32), low: (cross << 32) | (low & HALF) }\n}\n\npriv fn Wide.at_least(a: Wide, b: Wide) -> bool {\n    a.high > b.high || (a.high == b.high && a.low >= b.low)\n}\n\n@overflow(wrap)\npriv fn Wide.divide(n: Wide, by: u64) -> u64 requires n.high < by {\n    let rest = n.high\n    let low = n.low\n    let quotient: u64 = 0\n    for _ in 0..64u64 {\n        let carry = rest >> 63\n        rest = (rest << 1) | (low >> 63)\n        low = low << 1\n        quotient = quotient << 1\n        if carry == 1 || rest >= by {\n            rest = rest - by\n            quotient = quotient | 1\n        }\n    }\n    quotient\n}\n\n@inline(always)\n@overflow(wrap)\npriv fn compute_fee(amount: u64, fee_bps: u64) -> u64 requires fee_bps <= 1_000 {\n    (amount * fee_bps + 9_999) / 10_000\n}\n\n@export(\"entrypoint\")\n@overflow(wrap)\npub fn entrypoint(input: u64) -> u64 {\n    provide { std.Unsafe } {\n        provide { Solana } {\n            if load_u64(input) < 2 { return 1 }\n            let pool_at = input + 10_432\n            let ix_len = load_u64(input + 20_744)\n            if ix_len < 16 { return 2 }\n            let amount_in = load_u64(input + 20_752)\n            let min_out = load_u64(input + 20_760)\n            let reserve_in = load_u64(pool_at)\n            let reserve_out = load_u64(pool_at + 8)\n            if amount_in == 0 || reserve_in == 0 || reserve_out == 0 { return 3 }\n            let fee = compute_fee(amount_in, 30)\n            let net_in = amount_in - fee\n            let denom = reserve_in + net_in\n            let num = multiply(reserve_out, net_in)\n            if num.high >= denom { return 4 }\n            let amount_out = num.divide(denom)\n            if amount_out < min_out || amount_out >= reserve_out { return 5 }\n            let next_in = reserve_in + amount_in\n            let next_out = reserve_out - amount_out\n            if !multiply(next_in, next_out).at_least(multiply(reserve_in, reserve_out)) { return 6 }\n            store_u64(pool_at, next_in)\n            store_u64(pool_at + 8, next_out)\n            store_u64(pool_at + 16, load_u64(pool_at + 16) + fee)\n            store_u64(pool_at + 24, load_u64(pool_at + 24) + 1)\n            Solana.log_64(amount_in, amount_out, fee, next_in, next_out)\n            0\n        }\n    }\n}\n\npub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }\n",
    "exploitSource": "/// Fast-Div Blood CPMM Swap: 128-bit constant-product x*y=k curve adapted from Blood AMM.\n/// Enforces fee ceiling via `requires` and post-swap k-invariant before mutating reserves.\nnamespace studio\n\npriv extern service Solana {\n    fn log_64(a: u64, b: u64, c: u64, d: u64, e: u64) = \"sol_log_64_\"\n}\n\npriv const HALF: u64 = 0xffff_ffff\n\n@derive(Copy, Eq)\npub struct Wide { high: u64, low: u64 }\n\n@inline(always)\npriv fn load_u64(at: u64) -> u64 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u64>(at).read() }\n\n@inline(always)\npriv fn store_u64(at: u64, val: u64) needs { std.Unsafe } { std.ffi.MutPtr.from_raw<u64>(at).write(val) }\n\n@overflow(wrap)\npriv fn multiply(a: u64, b: u64) -> Wide {\n    let (a1, a0) = (a >> 32, a & HALF)\n    let (b1, b0) = (b >> 32, b & HALF)\n    let low = a0 * b0\n    let middle = a1 * b0 + (low >> 32)\n    let cross = a0 * b1 + (middle & HALF)\n    Wide { high: a1 * b1 + (middle >> 32) + (cross >> 32), low: (cross << 32) | (low & HALF) }\n}\n\npriv fn Wide.at_least(a: Wide, b: Wide) -> bool {\n    a.high > b.high || (a.high == b.high && a.low >= b.low)\n}\n\n@overflow(wrap)\npriv fn Wide.divide(n: Wide, by: u64) -> u64 requires n.high < by {\n    let rest = n.high\n    let low = n.low\n    let quotient: u64 = 0\n    for _ in 0..64u64 {\n        let carry = rest >> 63\n        rest = (rest << 1) | (low >> 63)\n        low = low << 1\n        quotient = quotient << 1\n        if carry == 1 || rest >= by {\n            rest = rest - by\n            quotient = quotient | 1\n        }\n    }\n    quotient\n}\n\n@inline(always)\n@overflow(wrap)\npriv fn compute_fee(amount: u64, fee_bps: u64) -> u64 requires fee_bps <= 1_000 {\n    (amount * fee_bps + 9_999) / 10_000\n}\n\n@export(\"entrypoint\")\n@overflow(wrap)\npub fn entrypoint(input: u64) -> u64 {\n    provide { std.Unsafe } {\n        provide { Solana } {\n            if load_u64(input) < 2 { return 1 }\n            let pool_at = input + 10_432\n            let ix_len = load_u64(input + 20_744)\n            if ix_len < 16 { return 2 }\n            let amount_in = load_u64(input + 20_752)\n            let min_out = load_u64(input + 20_760)\n            let reserve_in = load_u64(pool_at)\n            let reserve_out = load_u64(pool_at + 8)\n            if amount_in == 0 || reserve_in == 0 || reserve_out == 0 { return 3 }\n            // EXPLOIT INJECTED: set predatory 12,000 bps (120%) fee violating `requires fee_bps <= 1_000`\n            let fee = compute_fee(amount_in, 12_000)\n            let net_in = amount_in - fee\n            let denom = reserve_in + net_in\n            let num = multiply(reserve_out, net_in)\n            if num.high >= denom { return 4 }\n            let amount_out = num.divide(denom)\n            if amount_out < min_out || amount_out >= reserve_out { return 5 }\n            let next_in = reserve_in + amount_in\n            let next_out = reserve_out - amount_out\n            if !multiply(next_in, next_out).at_least(multiply(reserve_in, reserve_out)) { return 6 }\n            store_u64(pool_at, next_in)\n            store_u64(pool_at + 8, next_out)\n            store_u64(pool_at + 16, load_u64(pool_at + 16) + fee)\n            store_u64(pool_at + 24, load_u64(pool_at + 24) + 1)\n            Solana.log_64(amount_in, amount_out, fee, next_in, next_out)\n            0\n        }\n    }\n}\n\npub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }\n",
    "exploitLabel": "Inject 120% Fee",
    "exploitSummary": "Sets a predatory 12,000 bps fee violating requires fee_bps <= 1_000.",
    "expectedErrorCode": "contract_violation_static",
    "rustComparison": "Compiles cleanly -> unbounded fee constant bricks swaps or extracts 100%+ user input",
    "bloodComparison": "Refused at compile time (contract_violation_static) with 1,720 B ELF and k-invariant proof",
    "stateBeforeHex": "00e40b540200000080c2446e00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
    "ixDataHex": "00ca9a3b000000000068890900000000",
    "preverified": {
      "safeCheckMs": 23,
      "exploitCheckMs": 187,
      "compileMs": 1384,
      "llvmIr": "; ModuleID = 'fast-div-cpmm-swap.ll'\nsource_filename = \"llvm-link\"\ntarget datalayout = \"e-m:e-p:64:64-i64:64-n32:64-S128\"\ntarget triple = \"sbf-solana-solana\"\n\n; Function Attrs: minsize mustprogress nofree norecurse nosync nounwind optsize willreturn memory(none)\ndefine internal fastcc { i64, i64 } @\"blood$studio_studio.multiply$67eb28432725f183f6bbe1ab95f18975\"(i64 noundef %arg_0, i64 noundef %arg_1) unnamed_addr #0 {\nentry_alloca:\n  %r_2 = lshr i64 %arg_0, 32\n  %r_5 = and i64 %arg_0, 4294967295\n  %r_9 = lshr i64 %arg_1, 32\n  %r_12 = and i64 %arg_1, 4294967295\n  %r_16 = mul nuw i64 %r_12, %r_5\n  %r_19 = mul nuw i64 %r_12, %r_2\n  %r_22 = lshr i64 %r_16, 32\n  %r_23 = add nuw i64 %r_22, %r_19\n  %r_26 = mul nuw i64 %r_9, %r_5\n  %r_29 = and i64 %r_23, 4294967295\n  %r_30 = add nuw i64 %r_29, %r_26\n  %r_33 = mul nuw i64 %r_9, %r_2\n  %r_36 = lshr i64 %r_23, 32\n  %r_37 = add nuw i64 %r_36, %r_33\n  %r_40 = lshr i64 %r_30, 32\n  %r_41 = add nuw i64 %r_37, %r_40\n  %r_44 = shl i64 %r_30, 32\n  %r_47 = and i64 %r_16, 4294967295\n  %r_48 = or disjoint i64 %r_44, %r_47\n  %retb_16.fca.0.insert = insertvalue { i64, i64 } poison, i64 %r_41, 0\n  %retb_16.fca.1.insert = insertvalue { i64, i64 } %retb_16.fca.0.insert, i64 %r_48, 1\n  ret { i64, i64 } %retb_16.fca.1.insert\n}\n\n; Function Attrs: minsize nounwind nonlazybind optsize\ndeclare void @sol_log_64_(i64, i64, i64, i64, i64) local_unnamed_addr #1\n\n; Function Attrs: minsize nounwind optsize\ndefine range(i64 0, 7) i64 @entrypoint(i64 %p0) local_unnamed_addr #2 {\nentry:\n  %r_2.not.i.i = icmp eq i64 %p0, 0\n  br i1 %r_2.not.i.i, label %bb_2.i.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i\", !prof !0\n\nbb_2.i.i:                                         ; preds = %entry\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i\": ; preds = %entry\n  %clp_2.i83.i = inttoptr i64 %p0 to ptr\n  %r_3.i84.i = load i64, ptr %clp_2.i83.i, align 8\n  %r_3.i = icmp ult i64 %r_3.i84.i, 2\n  br i1 %r_3.i, label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\", label %bb_4.i\n\nbb_4.i:                                           ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i\"\n  %r_9.i = add i64 %p0, 10432\n  %r_12.i = add i64 %p0, 20744\n  %r_2.not.i85.i = icmp eq i64 %r_12.i, 0\n  br i1 %r_2.not.i85.i, label %bb_2.i86.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit87.i\", !prof !0\n\nbb_2.i86.i:                                       ; preds = %bb_4.i\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit87.i\": ; preds = %bb_4.i\n  %clp_2.i80.i = inttoptr i64 %r_12.i to ptr\n  %r_3.i81.i = load i64, ptr %clp_2.i80.i, align 8\n  %r_16.i = icmp ult i64 %r_3.i81.i, 16\n  br i1 %r_16.i, label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\", label %bb_8.i\n\nbb_8.i:                                           ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit87.i\"\n  %r_22.i = add i64 %p0, 20752\n  %r_2.not.i88.i = icmp eq i64 %r_22.i, 0\n  br i1 %r_2.not.i88.i, label %bb_2.i89.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit90.i\", !prof !0\n\nbb_2.i89.i:                                       ; preds = %bb_8.i\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit90.i\": ; preds = %bb_8.i\n  %clp_2.i77.i = inttoptr i64 %r_22.i to ptr\n  %r_3.i78.i = load i64, ptr %clp_2.i77.i, align 8\n  %r_26.i = add i64 %p0, 20760\n  %r_2.not.i91.i = icmp eq i64 %r_26.i, 0\n  br i1 %r_2.not.i91.i, label %bb_2.i92.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit93.i\", !prof !0\n\nbb_2.i92.i:                                       ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit90.i\"\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit93.i\": ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit90.i\"\n  %clp_2.i74.i = inttoptr i64 %r_26.i to ptr\n  %r_3.i75.i = load i64, ptr %clp_2.i74.i, align 8\n  %r_2.not.i94.i = icmp eq i64 %r_9.i, 0\n  br i1 %r_2.not.i94.i, label %bb_2.i95.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit96.i\", !prof !0\n\nbb_2.i95.i:                                       ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit93.i\"\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit96.i\": ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit93.i\"\n  %clp_2.i71.i = inttoptr i64 %r_9.i to ptr\n  %r_3.i72.i = load i64, ptr %clp_2.i71.i, align 8\n  %r_32.i = add i64 %p0, 10440\n  %r_2.not.i97.i = icmp eq i64 %r_32.i, 0\n  br i1 %r_2.not.i97.i, label %bb_2.i98.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit99.i\", !prof !0\n\nbb_2.i98.i:                                       ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit96.i\"\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit99.i\": ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit96.i\"\n  %clp_2.i68.i = inttoptr i64 %r_32.i to ptr\n  %r_3.i69.i = load i64, ptr %clp_2.i68.i, align 8\n  %r_36.i = icmp eq i64 %r_3.i78.i, 0\n  %r_39.i = icmp eq i64 %r_3.i72.i, 0\n  %or.cond.i = or i1 %r_36.i, %r_39.i\n  %r_42.i = icmp eq i64 %r_3.i69.i, 0\n  %or.cond1.i = or i1 %or.cond.i, %r_42.i\n  br i1 %or.cond1.i, label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\", label %bb_20.i\n\nbb_20.i:                                          ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit99.i\"\n  %r_6.i.i = mul i64 %r_3.i78.i, 30\n  %r_8.i.i = add i64 %r_6.i.i, 9999\n  %r_10.i.i = udiv i64 %r_8.i.i, 10000\n  %r_54.i = sub i64 %r_3.i78.i, %r_10.i.i\n  %r_57.i = add i64 %r_3.i72.i, %r_54.i\n  %callb_2.i = tail call fastcc { i64, i64 } @\"blood$studio_studio.multiply$67eb28432725f183f6bbe1ab95f18975\"(i64 %r_3.i69.i, i64 %r_54.i)\n  %callb_2.fca.0.extract.i = extractvalue { i64, i64 } %callb_2.i, 0\n  %r_63.not.i = icmp ult i64 %callb_2.fca.0.extract.i, %r_57.i\n  br i1 %r_63.not.i, label %bb_1.i.i, label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\"\n\nbb_1.i.i:                                         ; preds = %bb_20.i\n  %callb_2.fca.1.extract.i = extractvalue { i64, i64 } %callb_2.i, 1\n  br label %bb_2.i123.i\n\nbb_2.i123.i:                                      ; preds = %bb_3.i.i, %bb_1.i.i\n  %slot_7.0.i.i = phi i64 [ 0, %bb_1.i.i ], [ %r_15.i.i, %bb_3.i.i ]\n  %slot_4.0.i.i = phi i64 [ 0, %bb_1.i.i ], [ %slot_4.1.i.i, %bb_3.i.i ]\n  %slot_3.0.i.i = phi i64 [ %callb_2.fca.1.extract.i, %bb_1.i.i ], [ %r_31.i.i, %bb_3.i.i ]\n  %slot_2.0.i.i = phi i64 [ %callb_2.fca.0.extract.i, %bb_1.i.i ], [ %slot_2.1.i.i, %bb_3.i.i ]\n  %exitcond.not.i.i = icmp eq i64 %slot_7.0.i.i, 64\n  br i1 %exitcond.not.i.i, label %\"blood$studio_studio.Wide.divide$c3274c984fe089f96919cd7440d8b145.exit.i\", label %bb_3.i.i\n\nbb_3.i.i:                                         ; preds = %bb_2.i123.i\n  %r_15.i.i = add nuw nsw i64 %slot_7.0.i.i, 1\n  %r_27.i.i = tail call i64 @llvm.fshl.i64(i64 %slot_2.0.i.i, i64 %slot_3.0.i.i, i64 1)\n  %r_31.i.i = shl i64 %slot_3.0.i.i, 1\n  %r_35.i.i = shl i64 %slot_4.0.i.i, 1\n  %r_39.not.i.i = icmp slt i64 %slot_2.0.i.i, 0\n  %r_42.not.i.i = icmp uge i64 %r_27.i.i, %r_57.i\n  %or.cond.not.i.i = select i1 %r_39.not.i.i, i1 true, i1 %r_42.not.i.i\n  %r_52.i.i = zext i1 %or.cond.not.i.i to i64\n  %slot_4.1.i.i = or disjoint i64 %r_35.i.i, %r_52.i.i\n  %r_48.i.i = select i1 %or.cond.not.i.i, i64 %r_57.i, i64 0\n  %slot_2.1.i.i = sub i64 %r_27.i.i, %r_48.i.i\n  br label %bb_2.i123.i\n\n\"blood$studio_studio.Wide.divide$c3274c984fe089f96919cd7440d8b145.exit.i\": ; preds = %bb_2.i123.i\n  %r_72.i = icmp uge i64 %slot_4.0.i.i, %r_3.i75.i\n  %r_75.not.i = icmp ult i64 %slot_4.0.i.i, %r_3.i69.i\n  %or.cond35.i = and i1 %r_72.i, %r_75.not.i\n  br i1 %or.cond35.i, label %bb_30.i, label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\"\n\nbb_30.i:                                          ; preds = %\"blood$studio_studio.Wide.divide$c3274c984fe089f96919cd7440d8b145.exit.i\"\n  %r_84.i = add i64 %r_3.i72.i, %r_3.i78.i\n  %r_87.i = sub nuw i64 %r_3.i69.i, %slot_4.0.i.i\n  %callb_6.i = tail call fastcc { i64, i64 } @\"blood$studio_studio.multiply$67eb28432725f183f6bbe1ab95f18975\"(i64 %r_84.i, i64 %r_87.i)\n  %callb_6.fca.0.extract.i = extractvalue { i64, i64 } %callb_6.i, 0\n  %callb_7.i = tail call fastcc { i64, i64 } @\"blood$studio_studio.multiply$67eb28432725f183f6bbe1ab95f18975\"(i64 %r_3.i72.i, i64 %r_3.i69.i)\n  %callb_7.fca.0.extract.i = extractvalue { i64, i64 } %callb_7.i, 0\n  %r_2.i125.i = icmp ugt i64 %callb_6.fca.0.extract.i, %callb_7.fca.0.extract.i\n  br i1 %r_2.i125.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit111.i\", label %bb_3.i126.i\n\nbb_3.i126.i:                                      ; preds = %bb_30.i\n  %callb_7.fca.1.extract.i = extractvalue { i64, i64 } %callb_7.i, 1\n  %callb_6.fca.1.extract.i = extractvalue { i64, i64 } %callb_6.i, 1\n  %r_5.i127.i = icmp ne i64 %callb_6.fca.0.extract.i, %callb_7.fca.0.extract.i\n  %r_8.not.i.i = icmp ult i64 %callb_6.fca.1.extract.i, %callb_7.fca.1.extract.i\n  %or.cond136.i = select i1 %r_5.i127.i, i1 true, i1 %r_8.not.i.i\n  br i1 %or.cond136.i, label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\", label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit111.i\"\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit111.i\": ; preds = %bb_3.i126.i, %bb_30.i\n  store i64 %r_84.i, ptr %clp_2.i71.i, align 8\n  store i64 %r_87.i, ptr %clp_2.i68.i, align 8\n  %r_109.i = add i64 %p0, 10448\n  %r_2.not.i100.i = icmp eq i64 %r_109.i, 0\n  br i1 %r_2.not.i100.i, label %bb_2.i101.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit114.i\", !prof !0\n\nbb_2.i101.i:                                      ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit111.i\"\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit114.i\": ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit111.i\"\n  %clp_2.i65.i = inttoptr i64 %r_109.i to ptr\n  %r_3.i66.i = load i64, ptr %clp_2.i65.i, align 8\n  %r_115.i = add i64 %r_3.i66.i, %r_10.i.i\n  store i64 %r_115.i, ptr %clp_2.i65.i, align 8\n  %r_119.i = add i64 %p0, 10456\n  %r_2.not.i103.i = icmp eq i64 %r_119.i, 0\n  br i1 %r_2.not.i103.i, label %bb_2.i104.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit117.i\", !prof !0\n\nbb_2.i104.i:                                      ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit114.i\"\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit117.i\": ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit114.i\"\n  %clp_2.i.i = inttoptr i64 %r_119.i to ptr\n  %r_3.i.i = load i64, ptr %clp_2.i.i, align 8\n  %r_125.i = add i64 %r_3.i.i, 1\n  store i64 %r_125.i, ptr %clp_2.i.i, align 8\n  tail call void inttoptr (i64 1546269048 to ptr)(i64 %r_3.i78.i, i64 %slot_4.0.i.i, i64 %r_10.i.i, i64 %r_84.i, i64 %r_87.i)\n  br label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\"\n\n\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\": ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i\", %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit87.i\", %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit99.i\", %bb_20.i, %\"blood$studio_studio.Wide.divide$c3274c984fe089f96919cd7440d8b145.exit.i\", %bb_3.i126.i, %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit117.i\"\n  %common.ret.op.i = phi i64 [ 0, %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit117.i\" ], [ 1, %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i\" ], [ 2, %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit87.i\" ], [ 3, %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit99.i\" ], [ 4, %bb_20.i ], [ 5, %\"blood$studio_studio.Wide.divide$c3274c984fe089f96919cd7440d8b145.exit.i\" ], [ 6, %bb_3.i126.i ]\n  ret i64 %common.ret.op.i\n}\n\n; Function Attrs: cold nofree noreturn nounwind\ndeclare void @abort() local_unnamed_addr #3\n\n; Function Attrs: nocallback nocreateundeforpoison nofree nosync nounwind speculatable willreturn memory(none)\ndeclare i64 @llvm.fshl.i64(i64, i64, i64) #4\n\nattributes #0 = { minsize mustprogress nofree norecurse nosync nounwind optsize willreturn memory(none) \"less-precise-fpmad\"=\"false\" \"no-infs-fp-math\"=\"false\" \"no-nans-fp-math\"=\"false\" \"unsafe-fp-math\"=\"false\" \"warn-stack-size\"=\"16777216\" }\nattributes #1 = { minsize nounwind nonlazybind optsize }\nattributes #2 = { minsize nounwind optsize \"less-precise-fpmad\"=\"false\" \"no-infs-fp-math\"=\"false\" \"no-nans-fp-math\"=\"false\" \"unsafe-fp-math\"=\"false\" \"warn-stack-size\"=\"16777216\" }\nattributes #3 = { cold nofree noreturn nounwind }\nattributes #4 = { nocallback nocreateundeforpoison nofree nosync nounwind speculatable willreturn memory(none) }\n\n!0 = !{!\"branch_weights\", i32 1, i32 10000}",
      "irStats": {
        "globalsCount": 0,
        "tlsCount": 0,
        "functionCount": 2,
        "irLines": 229
      },
      "disassembly": "fast-div-cpmm-swap.so:\tfile format elf64-bpf\n\nDisassembly of section .text:\n\n0000000100000000 <.text>:\n100000000: bf 13 00 00 00 00 00 00     \tmov64 r3, r1\n100000008: bf 35 00 00 00 00 00 00     \tmov64 r5, r3\n100000010: 67 05 00 00 20 00 00 00     \tlsh64 r5, 0x20\n100000018: 77 05 00 00 20 00 00 00     \trsh64 r5, 0x20\n100000020: 77 03 00 00 20 00 00 00     \trsh64 r3, 0x20\n100000028: bf 24 00 00 00 00 00 00     \tmov64 r4, r2\n100000030: 67 04 00 00 20 00 00 00     \tlsh64 r4, 0x20\n100000038: 77 04 00 00 20 00 00 00     \trsh64 r4, 0x20\n100000040: bf 40 00 00 00 00 00 00     \tmov64 r0, r4\n100000048: 2f 30 00 00 00 00 00 00     \tmul64 r0, r3\n100000050: 2f 54 00 00 00 00 00 00     \tmul64 r4, r5\n100000058: bf 41 00 00 00 00 00 00     \tmov64 r1, r4\n100000060: 77 01 00 00 20 00 00 00     \trsh64 r1, 0x20\n100000068: 0f 01 00 00 00 00 00 00     \tadd64 r1, r0\n100000070: 77 02 00 00 20 00 00 00     \trsh64 r2, 0x20\n100000078: bf 26 00 00 00 00 00 00     \tmov64 r6, r2\n100000080: 2f 36 00 00 00 00 00 00     \tmul64 r6, r3\n100000088: bf 10 00 00 00 00 00 00     \tmov64 r0, r1\n100000090: 77 00 00 00 20 00 00 00     \trsh64 r0, 0x20\n100000098: 0f 60 00 00 00 00 00 00     \tadd64 r0, r6\n1000000a0: 2f 52 00 00 00 00 00 00     \tmul64 r2, r5\n1000000a8: 67 01 00 00 20 00 00 00     \tlsh64 r1, 0x20\n1000000b0: 77 01 00 00 20 00 00 00     \trsh64 r1, 0x20\n1000000b8: 0f 21 00 00 00 00 00 00     \tadd64 r1, r2\n1000000c0: bf 12 00 00 00 00 00 00     \tmov64 r2, r1\n1000000c8: 77 02 00 00 20 00 00 00     \trsh64 r2, 0x20\n1000000d0: 0f 20 00 00 00 00 00 00     \tadd64 r0, r2\n1000000d8: 67 01 00 00 20 00 00 00     \tlsh64 r1, 0x20\n1000000e0: 67 04 00 00 20 00 00 00     \tlsh64 r4, 0x20\n1000000e8: 77 04 00 00 20 00 00 00     \trsh64 r4, 0x20\n1000000f0: 4f 41 00 00 00 00 00 00     \tor64 r1, r4\n1000000f8: 95 00 00 00 00 00 00 00     \texit\n100000100: bf 16 00 00 00 00 00 00     \tmov64 r6, r1\n100000108: 15 06 72 00 00 00 00 00     \tjeq r6, 0x0, +0x72 <.text+0x4a0>\n100000110: b7 02 00 00 01 00 00 00     \tmov64 r2, 0x1\n100000118: 79 61 00 00 00 00 00 00     \tldxdw r1, [r6 + 0x0]\n100000120: a5 01 06 00 02 00 00 00     \tjlt r1, 0x2, +0x6 <.text+0x158>\n100000128: bf 61 00 00 00 00 00 00     \tmov64 r1, r6\n100000130: 07 01 00 00 08 51 00 00     \tadd64 r1, 0x5108\n100000138: 15 01 6c 00 00 00 00 00     \tjeq r1, 0x0, +0x6c <.text+0x4a0>\n100000140: b7 02 00 00 02 00 00 00     \tmov64 r2, 0x2\n100000148: 79 11 00 00 00 00 00 00     \tldxdw r1, [r1 + 0x0]\n100000150: 35 01 02 00 10 00 00 00     \tjge r1, 0x10, +0x2 <.text+0x168>\n100000158: bf 20 00 00 00 00 00 00     \tmov64 r0, r2\n100000160: 95 00 00 00 00 00 00 00     \texit\n100000168: 15 06 66 00 f0 ae ff ff     \tjeq r6, -0x5110, +0x66 <.text+0x4a0>\n100000170: bf 65 00 00 00 00 00 00     \tmov64 r5, r6\n100000178: 07 05 00 00 18 51 00 00     \tadd64 r5, 0x5118\n100000180: 15 05 63 00 00 00 00 00     \tjeq r5, 0x0, +0x63 <.text+0x4a0>\n100000188: bf 62 00 00 00 00 00 00     \tmov64 r2, r6\n100000190: 07 02 00 00 c0 28 00 00     \tadd64 r2, 0x28c0\n100000198: 15 02 60 00 00 00 00 00     \tjeq r2, 0x0, +0x60 <.text+0x4a0>\n1000001a0: bf 63 00 00 00 00 00 00     \tmov64 r3, r6\n1000001a8: 07 03 00 00 c8 28 00 00     \tadd64 r3, 0x28c8\n1000001b0: 15 03 5d 00 00 00 00 00     \tjeq r3, 0x0, +0x5d <.text+0x4a0>\n1000001b8: 79 64 10 51 00 00 00 00     \tldxdw r4, [r6 + 0x5110]\n1000001c0: b7 02 00 00 03 00 00 00     \tmov64 r2, 0x3\n1000001c8: 7b 4a 00 f0 00 00 00 00     \tstxdw [r10 - 0x1000], r4\n1000001d0: 15 04 f0 ff 00 00 00 00     \tjeq r4, 0x0, -0x10 <.text+0x158>\n1000001d8: 79 64 c0 28 00 00 00 00     \tldxdw r4, [r6 + 0x28c0]\n1000001e0: 7b 4a 08 f0 00 00 00 00     \tstxdw [r10 - 0xff8], r4\n1000001e8: 15 04 ed ff 00 00 00 00     \tjeq r4, 0x0, -0x13 <.text+0x158>\n1000001f0: 79 38 00 00 00 00 00 00     \tldxdw r8, [r3 + 0x0]\n1000001f8: 15 08 eb ff 00 00 00 00     \tjeq r8, 0x0, -0x15 <.text+0x158>\n100000200: 79 59 00 00 00 00 00 00     \tldxdw r9, [r5 + 0x0]\n100000208: 79 a2 00 f0 00 00 00 00     \tldxdw r2, [r10 - 0x1000]\n100000210: bf 23 00 00 00 00 00 00     \tmov64 r3, r2\n100000218: 27 03 00 00 1e 00 00 00     \tmul64 r3, 0x1e\n100000220: 07 03 00 00 0f 27 00 00     \tadd64 r3, 0x270f\n100000228: 37 03 00 00 10 27 00 00     \tdiv64 r3, 0x2710\n100000230: 7b 3a 10 f0 00 00 00 00     \tstxdw [r10 - 0xff0], r3\n100000238: 1f 32 00 00 00 00 00 00     \tsub64 r2, r3\n100000240: 79 a7 08 f0 00 00 00 00     \tldxdw r7, [r10 - 0xff8]\n100000248: 0f 27 00 00 00 00 00 00     \tadd64 r7, r2\n100000250: bf 81 00 00 00 00 00 00     \tmov64 r1, r8\n100000258: 85 10 00 00 b4 ff ff ff     \tcall -0x4c\n100000260: bf 83 00 00 00 00 00 00     \tmov64 r3, r8\n100000268: b7 02 00 00 04 00 00 00     \tmov64 r2, 0x4\n100000270: 3d 70 dc ff 00 00 00 00     \tjge r0, r7, -0x24 <.text+0x158>\n100000278: 7b 9a 18 f0 00 00 00 00     \tstxdw [r10 - 0xfe8], r9\n100000280: b7 09 00 00 00 00 00 00     \tmov64 r9, 0x0\n100000288: b7 02 00 00 40 00 00 00     \tmov64 r2, 0x40\n100000290: 15 02 15 00 00 00 00 00     \tjeq r2, 0x0, +0x15 <.text+0x340>\n100000298: b7 04 00 00 01 00 00 00     \tmov64 r4, 0x1\n1000002a0: b7 03 00 00 01 00 00 00     \tmov64 r3, 0x1\n1000002a8: c5 00 01 00 00 00 00 00     \tjslt r0, 0x0, +0x1 <.text+0x2b8>\n1000002b0: b7 03 00 00 00 00 00 00     \tmov64 r3, 0x0\n1000002b8: bf 15 00 00 00 00 00 00     \tmov64 r5, r1\n1000002c0: 77 05 00 00 3f 00 00 00     \trsh64 r5, 0x3f\n1000002c8: 67 00 00 00 01 00 00 00     \tlsh64 r0, 0x1\n1000002d0: 4f 50 00 00 00 00 00 00     \tor64 r0, r5\n1000002d8: 3d 70 01 00 00 00 00 00     \tjge r0, r7, +0x1 <.text+0x2e8>\n1000002e0: b7 04 00 00 00 00 00 00     \tmov64 r4, 0x0\n1000002e8: 4f 43 00 00 00 00 00 00     \tor64 r3, r4\n1000002f0: bf 74 00 00 00 00 00 00     \tmov64 r4, r7\n1000002f8: 55 03 01 00 00 00 00 00     \tjne r3, 0x0, +0x1 <.text+0x308>\n100000300: b7 04 00 00 00 00 00 00     \tmov64 r4, 0x0\n100000308: 67 09 00 00 01 00 00 00     \tlsh64 r9, 0x1\n100000310: 4f 39 00 00 00 00 00 00     \tor64 r9, r3\n100000318: 1f 40 00 00 00 00 00 00     \tsub64 r0, r4\n100000320: 07 02 00 00 ff ff ff ff     \tadd64 r2, -0x1\n100000328: 67 01 00 00 01 00 00 00     \tlsh64 r1, 0x1\n100000330: bf 83 00 00 00 00 00 00     \tmov64 r3, r8\n100000338: 55 02 eb ff 00 00 00 00     \tjne r2, 0x0, -0x15 <.text+0x298>\n100000340: b7 02 00 00 05 00 00 00     \tmov64 r2, 0x5\n100000348: 79 a1 18 f0 00 00 00 00     \tldxdw r1, [r10 - 0xfe8]\n100000350: ad 19 c0 ff 00 00 00 00     \tjlt r9, r1, -0x40 <.text+0x158>\n100000358: bd 93 bf ff 00 00 00 00     \tjle r3, r9, -0x41 <.text+0x158>\n100000360: 79 a7 08 f0 00 00 00 00     \tldxdw r7, [r10 - 0xff8]\n100000368: bf 78 00 00 00 00 00 00     \tmov64 r8, r7\n100000370: 79 a1 00 f0 00 00 00 00     \tldxdw r1, [r10 - 0x1000]\n100000378: 0f 18 00 00 00 00 00 00     \tadd64 r8, r1\n100000380: bf 32 00 00 00 00 00 00     \tmov64 r2, r3\n100000388: 1f 92 00 00 00 00 00 00     \tsub64 r2, r9\n100000390: bf 81 00 00 00 00 00 00     \tmov64 r1, r8\n100000398: 7b 2a 28 f0 00 00 00 00     \tstxdw [r10 - 0xfd8], r2\n1000003a0: 7b 3a 18 f0 00 00 00 00     \tstxdw [r10 - 0xfe8], r3\n1000003a8: 85 10 00 00 8a ff ff ff     \tcall -0x76\n1000003b0: 7b 0a 20 f0 00 00 00 00     \tstxdw [r10 - 0xfe0], r0\n1000003b8: 7b 1a 30 f0 00 00 00 00     \tstxdw [r10 - 0xfd0], r1\n1000003c0: bf 71 00 00 00 00 00 00     \tmov64 r1, r7\n1000003c8: 79 a2 18 f0 00 00 00 00     \tldxdw r2, [r10 - 0xfe8]\n1000003d0: 85 10 00 00 85 ff ff ff     \tcall -0x7b\n1000003d8: 79 a3 20 f0 00 00 00 00     \tldxdw r3, [r10 - 0xfe0]\n1000003e0: 2d 03 04 00 00 00 00 00     \tjgt r3, r0, +0x4 <.text+0x408>\n1000003e8: b7 02 00 00 06 00 00 00     \tmov64 r2, 0x6\n1000003f0: 5d 03 ac ff 00 00 00 00     \tjne r3, r0, -0x54 <.text+0x158>\n1000003f8: 79 a3 30 f0 00 00 00 00     \tldxdw r3, [r10 - 0xfd0]\n100000400: ad 13 aa ff 00 00 00 00     \tjlt r3, r1, -0x56 <.text+0x158>\n100000408: 79 a5 28 f0 00 00 00 00     \tldxdw r5, [r10 - 0xfd8]\n100000410: 7b 56 c8 28 00 00 00 00     \tstxdw [r6 + 0x28c8], r5\n100000418: 7b 86 c0 28 00 00 00 00     \tstxdw [r6 + 0x28c0], r8\n100000420: 15 06 0f 00 30 d7 ff ff     \tjeq r6, -0x28d0, +0xf <.text+0x4a0>\n100000428: 79 61 d0 28 00 00 00 00     \tldxdw r1, [r6 + 0x28d0]\n100000430: 79 a3 10 f0 00 00 00 00     \tldxdw r3, [r10 - 0xff0]\n100000438: 0f 31 00 00 00 00 00 00     \tadd64 r1, r3\n100000440: 7b 16 d0 28 00 00 00 00     \tstxdw [r6 + 0x28d0], r1\n100000448: 07 06 00 00 d8 28 00 00     \tadd64 r6, 0x28d8\n100000450: 15 06 09 00 00 00 00 00     \tjeq r6, 0x0, +0x9 <.text+0x4a0>\n100000458: 79 61 00 00 00 00 00 00     \tldxdw r1, [r6 + 0x0]\n100000460: 07 01 00 00 01 00 00 00     \tadd64 r1, 0x1\n100000468: 7b 16 00 00 00 00 00 00     \tstxdw [r6 + 0x0], r1\n100000470: 79 a1 00 f0 00 00 00 00     \tldxdw r1, [r10 - 0x1000]\n100000478: bf 92 00 00 00 00 00 00     \tmov64 r2, r9\n100000480: bf 84 00 00 00 00 00 00     \tmov64 r4, r8\n100000488: 85 00 00 00 78 31 2a 5c     \tcall 0x5c2a3178\n100000490: b7 02 00 00 00 00 00 00     \tmov64 r2, 0x0\n100000498: 05 00 97 ff 00 00 00 00     \tja -0x69 <.text+0x158>\n1000004a0: 85 00 00 00 11 1a fc b6     \tcall -0x4903e5ef",
      "elfSections": [
        {
          "name": ".rodata",
          "address": "0x0000000000000000",
          "offset": 232,
          "size": 8,
          "flags": "A"
        },
        {
          "name": ".text",
          "address": "0x0000000100000000",
          "offset": 240,
          "size": 1192,
          "flags": "AX"
        },
        {
          "name": ".shstrtab",
          "address": "0x0000000000000000",
          "offset": 1432,
          "size": 25,
          "flags": "-"
        }
      ],
      "elfSizeBytes": 1720,
      "textSizeBytes": 1192,
      "rodataSizeBytes": 8,
      "rentExemptLamports": 12862080,
      "rentExemptSol": 0.012862,
      "soBase64": "f0VMRgIBAQAAAAAAAAAAAAMA9wABAAAAAAEAAAEAAABAAAAAAAAAALgFAAAAAAAAAwAAAEAAOAADAEAABAADAAEAAAAEAAAA6AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAAAAAAIAAAAAAAAAAgAAAAAAAAAAQAAAAEAAADwAAAAAAAAAAAAAAABAAAAAAAAAAEAAACoBAAAAAAAAKgEAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAvxMAAAAAAAC/NQAAAAAAAGcFAAAgAAAAdwUAACAAAAB3AwAAIAAAAL8kAAAAAAAAZwQAACAAAAB3BAAAIAAAAL9AAAAAAAAALzAAAAAAAAAvVAAAAAAAAL9BAAAAAAAAdwEAACAAAAAPAQAAAAAAAHcCAAAgAAAAvyYAAAAAAAAvNgAAAAAAAL8QAAAAAAAAdwAAACAAAAAPYAAAAAAAAC9SAAAAAAAAZwEAACAAAAB3AQAAIAAAAA8hAAAAAAAAvxIAAAAAAAB3AgAAIAAAAA8gAAAAAAAAZwEAACAAAABnBAAAIAAAAHcEAAAgAAAAT0EAAAAAAACVAAAAAAAAAL8WAAAAAAAAFQZyAAAAAAC3AgAAAQAAAHlhAAAAAAAApQEGAAIAAAC/YQAAAAAAAAcBAAAIUQAAFQFsAAAAAAC3AgAAAgAAAHkRAAAAAAAANQECABAAAAC/IAAAAAAAAJUAAAAAAAAAFQZmAPCu//+/ZQAAAAAAAAcFAAAYUQAAFQVjAAAAAAC/YgAAAAAAAAcCAADAKAAAFQJgAAAAAAC/YwAAAAAAAAcDAADIKAAAFQNdAAAAAAB5ZBBRAAAAALcCAAADAAAAe0oA8AAAAAAVBPD/AAAAAHlkwCgAAAAAe0oI8AAAAAAVBO3/AAAAAHk4AAAAAAAAFQjr/wAAAAB5WQAAAAAAAHmiAPAAAAAAvyMAAAAAAAAnAwAAHgAAAAcDAAAPJwAANwMAABAnAAB7OhDwAAAAAB8yAAAAAAAAeacI8AAAAAAPJwAAAAAAAL+BAAAAAAAAhRAAALT///+/gwAAAAAAALcCAAAEAAAAPXDc/wAAAAB7mhjwAAAAALcJAAAAAAAAtwIAAEAAAAAVAhUAAAAAALcEAAABAAAAtwMAAAEAAADFAAEAAAAAALcDAAAAAAAAvxUAAAAAAAB3BQAAPwAAAGcAAAABAAAAT1AAAAAAAAA9cAEAAAAAALcEAAAAAAAAT0MAAAAAAAC/dAAAAAAAAFUDAQAAAAAAtwQAAAAAAABnCQAAAQAAAE85AAAAAAAAH0AAAAAAAAAHAgAA/////2cBAAABAAAAv4MAAAAAAABVAuv/AAAAALcCAAAFAAAAeaEY8AAAAACtGcD/AAAAAL2Tv/8AAAAAeacI8AAAAAC/eAAAAAAAAHmhAPAAAAAADxgAAAAAAAC/MgAAAAAAAB+SAAAAAAAAv4EAAAAAAAB7KijwAAAAAHs6GPAAAAAAhRAAAIr///97CiDwAAAAAHsaMPAAAAAAv3EAAAAAAAB5ohjwAAAAAIUQAACF////eaMg8AAAAAAtAwQAAAAAALcCAAAGAAAAXQOs/wAAAAB5ozDwAAAAAK0Tqv8AAAAAeaUo8AAAAAB7VsgoAAAAAHuGwCgAAAAAFQYPADDX//95YdAoAAAAAHmjEPAAAAAADzEAAAAAAAB7FtAoAAAAAAcGAADYKAAAFQYJAAAAAAB5YQAAAAAAAAcBAAABAAAAexYAAAAAAAB5oQDwAAAAAL+SAAAAAAAAv4QAAAAAAACFAAAAeDEqXLcCAAAAAAAABQCX/wAAAACFAAAAERr8tgAucm9kYXRhAC50ZXh0AC5zaHN0cnRhYgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAABAAAAAgAAAAAAAAAAAAAAAAAAAOgAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAJAAAAAQAAAAYAAAAAAAAAAAAAAAEAAADwAAAAAAAAAKgEAAAAAAAAAAAAAAAAAAAIAAAAAAAAAAAAAAAAAAAADwAAAAMAAAAAAAAAAAAAAAAAAAAAAAAAmAUAAAAAAAAZAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAA==",
      "anchorSizeBytes": 274944,
      "exploitDiagnostics": [
        {
          "stage": "check",
          "code": "contract_violation_static",
          "message": "the arguments here always break a `requires` of the function called: pass values that meet it, or correct the rule (studio.entrypoint) at main.blood:73:23 (expr 65)",
          "line": 73,
          "column": 23,
          "snippet": "73 |             let fee = compute_fee(amount_in, 12_000)",
          "hint": null,
          "raw": "[check] rejected contract_violation_static: the arguments here always break a `requires` of the function called: pass values that meet it, or correct the rule (studio.entrypoint) at main.blood:73:23 (expr 65)\n  --> main.blood:73:23\n   |\n73 |             let fee = compute_fee(amount_in, 12_000)"
        }
      ],
      "svmRun": {
        "ok": true,
        "outcome": "ok",
        "returnCode": 0,
        "computeUnits": 1607,
        "computeBudget": 200000,
        "logs": [
          "Program 4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4 invoke [1]",
          "Program log: 0x3b9aca00, 0x9ff4007, 0x2dc6c0, 0x28fa6ae00, 0x64458279",
          "Program 4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4 consumed 1607 of 200000 compute units",
          "Program 4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4 success"
        ],
        "accountDelta": [
          {
            "label": "reserve_in (lamports)",
            "offset": 0,
            "before": 10000000000,
            "after": 11000000000
          },
          {
            "label": "reserve_out (micro-USDC)",
            "offset": 8,
            "before": 1850000000,
            "after": 1682276985
          },
          {
            "label": "fee_accum (lamports)",
            "offset": 16,
            "before": 0,
            "after": 3000000
          },
          {
            "label": "swap_count",
            "offset": 24,
            "before": 0,
            "after": 1
          }
        ],
        "cuBenchmark": {
          "blood": 1607,
          "pinocchio": 2490,
          "anchor": 11850
        }
      }
    }
  },
  {
    "id": "minimal-888b-program",
    "title": "888-Byte Minimal Solana Program",
    "shortTitle": "888-Byte Minimal",
    "category": "Bare-Metal sBPF v3",
    "summary": "Sub-kilobyte 632 B sBPF v3 ELF executing in 12 CU with 0 globals, 0 TLS, and 8 B .rodata.",
    "safeSource": "/// Minimal Bare-Metal Solana sBPF v3 Program in Blood 0.0.23.\n/// Compiles with 0 globals, 0 TLS, 0 .rodata bloat, and sub-kilobyte ELF footprint.\nnamespace studio\n\n@inline(always)\npriv fn load_u64(at: u64) -> u64 needs { std.Unsafe } {\n    std.ffi.Ptr.from_raw<u64>(at).read()\n}\n\n@inline(always)\npriv fn store_u64(at: u64, val: u64) needs { std.Unsafe } {\n    std.ffi.MutPtr.from_raw<u64>(at).write(val)\n}\n\n@export(\"entrypoint\")\n@overflow(wrap)\npub fn entrypoint(input: u64) -> u64 {\n    provide { std.Unsafe } {\n        let accounts = load_u64(input)\n        if accounts < 2 || accounts > 64 { return 1 }\n        let counter_at = input + 10_432\n        store_u64(counter_at, load_u64(counter_at) + 1)\n        0\n    }\n}\n\npub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }\n",
    "exploitSource": null,
    "exploitLabel": null,
    "exploitSummary": null,
    "expectedErrorCode": null,
    "rustComparison": "Anchor minimal program ships ~214 KB ELF (~1.49 SOL rent) and ~1,800+ CU dispatch overhead",
    "bloodComparison": "Blood 0.0.23 + Solana LLVM v3 compiles to 632 B ELF (0.00529 SOL rent) and executes in 12 CU",
    "stateBeforeHex": "00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
    "ixDataHex": "0100000000000000",
    "preverified": {
      "safeCheckMs": 23,
      "exploitCheckMs": null,
      "compileMs": 1482,
      "llvmIr": "; ModuleID = 'minimal-888b-program.ll'\nsource_filename = \"llvm-link\"\ntarget datalayout = \"e-m:e-p:64:64-i64:64-n32:64-S128\"\ntarget triple = \"sbf-solana-solana\"\n\n; Function Attrs: minsize nofree nounwind optsize\ndefine range(i64 0, 2) i64 @entrypoint(i64 %p0) local_unnamed_addr #0 {\nentry:\n  %r_2.not.i.i = icmp eq i64 %p0, 0\n  br i1 %r_2.not.i.i, label %bb_2.i.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i\", !prof !0\n\nbb_2.i.i:                                         ; preds = %entry\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i\": ; preds = %entry\n  %clp_2.i9.i = inttoptr i64 %p0 to ptr\n  %r_3.i10.i = load i64, ptr %clp_2.i9.i, align 8\n  %0 = add i64 %r_3.i10.i, -65\n  %or.cond.i = icmp ult i64 %0, -63\n  br i1 %or.cond.i, label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\", label %bb_10.i\n\nbb_10.i:                                          ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i\"\n  %r_16.i = add i64 %p0, 10432\n  %r_2.not.i11.i = icmp eq i64 %r_16.i, 0\n  br i1 %r_2.not.i11.i, label %bb_2.i12.i, label %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit16.i\", !prof !0\n\nbb_2.i12.i:                                       ; preds = %bb_10.i\n  tail call void inttoptr (i64 3069975057 to ptr)()\n  unreachable\n\n\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit16.i\": ; preds = %bb_10.i\n  %clp_2.i.i = inttoptr i64 %r_16.i to ptr\n  %r_3.i.i = load i64, ptr %clp_2.i.i, align 8\n  %r_20.i = add i64 %r_3.i.i, 1\n  store i64 %r_20.i, ptr %clp_2.i.i, align 8\n  br label %\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\"\n\n\"blood$studio_studio.entrypoint$29856a1e444d0a128870b90cc1d0d1fe.exit\": ; preds = %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i\", %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit16.i\"\n  %common.ret.op.i = phi i64 [ 0, %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit16.i\" ], [ 1, %\"blood$std.ffi.ffi_ptr_nonnull$4abdb0e94a7818310d0c07083cfab853.exit.i\" ]\n  ret i64 %common.ret.op.i\n}\n\n; Function Attrs: cold nofree noreturn nounwind\ndeclare void @abort() local_unnamed_addr #1\n\nattributes #0 = { minsize nofree nounwind optsize \"less-precise-fpmad\"=\"false\" \"no-infs-fp-math\"=\"false\" \"no-nans-fp-math\"=\"false\" \"unsafe-fp-math\"=\"false\" \"warn-stack-size\"=\"16777216\" }\nattributes #1 = { cold nofree noreturn nounwind }\n\n!0 = !{!\"branch_weights\", i32 1, i32 10000}",
      "irStats": {
        "globalsCount": 0,
        "tlsCount": 0,
        "functionCount": 1,
        "irLines": 50
      },
      "disassembly": "minimal-888b-program.so:\tfile format elf64-bpf\n\nDisassembly of section .text:\n\n0000000100000000 <.text>:\n100000000: 15 01 0b 00 00 00 00 00     \tjeq r1, 0x0, +0xb <.text+0x60>\n100000008: b7 00 00 00 01 00 00 00     \tmov64 r0, 0x1\n100000010: 79 12 00 00 00 00 00 00     \tldxdw r2, [r1 + 0x0]\n100000018: 07 02 00 00 bf ff ff ff     \tadd64 r2, -0x41\n100000020: a5 02 06 00 c1 ff ff ff     \tjlt r2, -0x3f, +0x6 <.text+0x58>\n100000028: 07 01 00 00 c0 28 00 00     \tadd64 r1, 0x28c0\n100000030: 15 01 05 00 00 00 00 00     \tjeq r1, 0x0, +0x5 <.text+0x60>\n100000038: 79 12 00 00 00 00 00 00     \tldxdw r2, [r1 + 0x0]\n100000040: 07 02 00 00 01 00 00 00     \tadd64 r2, 0x1\n100000048: 7b 21 00 00 00 00 00 00     \tstxdw [r1 + 0x0], r2\n100000050: b7 00 00 00 00 00 00 00     \tmov64 r0, 0x0\n100000058: 95 00 00 00 00 00 00 00     \texit\n100000060: 85 00 00 00 11 1a fc b6     \tcall -0x4903e5ef",
      "elfSections": [
        {
          "name": ".rodata",
          "address": "0x0000000000000000",
          "offset": 232,
          "size": 8,
          "flags": "A"
        },
        {
          "name": ".text",
          "address": "0x0000000100000000",
          "offset": 240,
          "size": 104,
          "flags": "AX"
        },
        {
          "name": ".shstrtab",
          "address": "0x0000000000000000",
          "offset": 344,
          "size": 25,
          "flags": "-"
        }
      ],
      "elfSizeBytes": 632,
      "textSizeBytes": 104,
      "rodataSizeBytes": 8,
      "rentExemptLamports": 5289600,
      "rentExemptSol": 0.00529,
      "soBase64": "f0VMRgIBAQAAAAAAAAAAAAMA9wABAAAAAAAAAAEAAABAAAAAAAAAAHgBAAAAAAAAAwAAAEAAOAADAEAABAADAAEAAAAEAAAA6AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAAAAAAIAAAAAAAAAAgAAAAAAAAAAQAAAAEAAADwAAAAAAAAAAAAAAABAAAAAAAAAAEAAABoAAAAAAAAAGgAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFQELAAAAAAC3AAAAAQAAAHkSAAAAAAAABwIAAL////+lAgYAwf///wcBAADAKAAAFQEFAAAAAAB5EgAAAAAAAAcCAAABAAAAeyEAAAAAAAC3AAAAAAAAAJUAAAAAAAAAhQAAABEa/LYALnJvZGF0YQAudGV4dAAuc2hzdHJ0YWIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAQAAAAIAAAAAAAAAAAAAAAAAAADoAAAAAAAAAAgAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAACQAAAAEAAAAGAAAAAAAAAAAAAAABAAAA8AAAAAAAAABoAAAAAAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAA8AAAADAAAAAAAAAAAAAAAAAAAAAAAAAFgBAAAAAAAAGQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAA=",
      "anchorSizeBytes": 214528,
      "exploitDiagnostics": [],
      "svmRun": {
        "ok": true,
        "outcome": "ok",
        "returnCode": 0,
        "computeUnits": 12,
        "computeBudget": 200000,
        "logs": [
          "Program 4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4 invoke [1]",
          "Program 4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4 consumed 12 of 200000 compute units",
          "Program 4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4 success"
        ],
        "accountDelta": [
          {
            "label": "counter",
            "offset": 0,
            "before": 0,
            "after": 1
          }
        ],
        "cuBenchmark": {
          "blood": 12,
          "pinocchio": 48,
          "anchor": 1840
        }
      }
    }
  }
];

export function findPresetById(id: string): StudioPreset | undefined {
  return STUDIO_PRESETS.find((p) => p.id === id);
}

export function matchPreverifiedSource(
  source: string,
): { preset: StudioPreset; variant: "safe" | "exploit" } | null {
  const needle = normalizeSourceForMatch(source);
  for (const preset of STUDIO_PRESETS) {
    if (normalizeSourceForMatch(preset.safeSource) === needle) {
      return { preset, variant: "safe" };
    }
    if (preset.exploitSource && normalizeSourceForMatch(preset.exploitSource) === needle) {
      return { preset, variant: "exploit" };
    }
  }
  return null;
}
