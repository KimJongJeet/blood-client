use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct StudioPreset {
    pub id: &'static str,
    pub title: &'static str,
    pub category: &'static str,
    pub summary: &'static str,
    pub safe_source: &'static str,
    pub exploit_source: Option<&'static str>,
    pub exploit_label: Option<&'static str>,
    pub expected_error_code: Option<&'static str>,
    pub state_before_hex: &'static str,
    pub ix_data_hex: &'static str,
}

pub fn all_presets() -> &'static [StudioPreset] {
    PRESETS
}

pub fn find_preset(id: &str) -> Option<&'static StudioPreset> {
    PRESETS.iter().find(|p| p.id == id)
}

const PRESETS: &[StudioPreset] = &[
    StudioPreset {
        id: "linear-flash-loan",
        title: "Linear Flash Loan (Try to Skip Repay)",
        category: "Linear Types",
        summary: "Blood linear struct forces flash loan repayment at compile time with zero runtime receipt overhead.",
        safe_source: r#"/// Linear Flash Loan: Blood's `linear struct` makes skipping repayment a compile error.
/// Zero runtime receipt tracking — LLVM -Oz erases the proof token completely.
namespace studio

priv extern service Solana {
    fn log_64(a: u64, b: u64, c: u64, d: u64, e: u64) = "sol_log_64_"
}

@derive(Copy, Eq)
pub enum LoanFault { BadAccounts, InsufficientLiquidity, Underpaid }

/// Must be consumed exactly once. Dropping it without calling `repay_flash` is refused.
pub linear struct LoanReceipt {
    priv vault_at: u64
    priv owed: u64
    priv fee: u64
}

@inline(always)
priv fn load_u64(at: u64) -> u64 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u64>(at).read() }

@inline(always)
priv fn store_u64(at: u64, val: u64) needs { std.Unsafe } { std.ffi.MutPtr.from_raw<u64>(at).write(val) }

@overflow(wrap)
priv fn borrow_flash(vault_at: u64, amount: u64, fee_bps: u64) -> LoanReceipt needs { std.Unsafe } fails { LoanFault } {
    let balance = load_u64(vault_at)
    if amount == 0 || amount > balance { fail .InsufficientLiquidity }
    let fee = (amount * fee_bps + 9_999) / 10_000
    store_u64(vault_at, balance - amount)
    LoanReceipt { vault_at, owed: amount + fee, fee }
}

@overflow(wrap)
priv fn repay_flash(move receipt: LoanReceipt, returned: u64) -> u64 needs { std.Unsafe } fails { LoanFault } {
    let LoanReceipt { vault_at, owed, fee } = move receipt
    if returned < owed { fail .Underpaid }
    let after = load_u64(vault_at) + returned
    store_u64(vault_at, after)
    store_u64(vault_at + 8, load_u64(vault_at + 8) + fee)
    store_u64(vault_at + 16, load_u64(vault_at + 16) + 1)
    after
}

@overflow(wrap)
priv fn run_flash_loan(input: u64) -> u64 needs { std.Unsafe, Solana } fails { LoanFault } {
    if load_u64(input) < 2 { fail .BadAccounts }
    let vault_at = input + 10_432
    let amount: u64 = 500_000_000
    let arb_profit: u64 = 1_200_000
    let receipt = borrow_flash(vault_at, amount, 9)?
    let after = repay_flash(move receipt, amount + arb_profit)?
    Solana.log_64(amount, arb_profit, after, 9, 0)
    0
}

@export("entrypoint")
pub fn entrypoint(input: u64) -> u64 {
    provide { std.Unsafe } {
        provide { Solana } {
            try { run_flash_loan(input)? } catch {
                LoanFault.BadAccounts => 1
                LoanFault.InsufficientLiquidity => 2
                LoanFault.Underpaid => 3
            }
        }
    }
}

pub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }
"#,
        exploit_source: Some(r#"/// Linear Flash Loan: Blood's `linear struct` makes skipping repayment a compile error.
/// Zero runtime receipt tracking — LLVM -Oz erases the proof token completely.
namespace studio

priv extern service Solana {
    fn log_64(a: u64, b: u64, c: u64, d: u64, e: u64) = "sol_log_64_"
}

@derive(Copy, Eq)
pub enum LoanFault { BadAccounts, InsufficientLiquidity, Underpaid }

/// Must be consumed exactly once. Dropping it without calling `repay_flash` is refused.
pub linear struct LoanReceipt {
    priv vault_at: u64
    priv owed: u64
    priv fee: u64
}

@inline(always)
priv fn load_u64(at: u64) -> u64 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u64>(at).read() }

@inline(always)
priv fn store_u64(at: u64, val: u64) needs { std.Unsafe } { std.ffi.MutPtr.from_raw<u64>(at).write(val) }

@overflow(wrap)
priv fn borrow_flash(vault_at: u64, amount: u64, fee_bps: u64) -> LoanReceipt needs { std.Unsafe } fails { LoanFault } {
    let balance = load_u64(vault_at)
    if amount == 0 || amount > balance { fail .InsufficientLiquidity }
    let fee = (amount * fee_bps + 9_999) / 10_000
    store_u64(vault_at, balance - amount)
    LoanReceipt { vault_at, owed: amount + fee, fee }
}

@overflow(wrap)
priv fn repay_flash(move receipt: LoanReceipt, returned: u64) -> u64 needs { std.Unsafe } fails { LoanFault } {
    let LoanReceipt { vault_at, owed, fee } = move receipt
    if returned < owed { fail .Underpaid }
    let after = load_u64(vault_at) + returned
    store_u64(vault_at, after)
    store_u64(vault_at + 8, load_u64(vault_at + 8) + fee)
    store_u64(vault_at + 16, load_u64(vault_at + 16) + 1)
    after
}

@overflow(wrap)
priv fn run_flash_loan(input: u64) -> u64 needs { std.Unsafe, Solana } fails { LoanFault } {
    if load_u64(input) < 2 { fail .BadAccounts }
    let vault_at = input + 10_432
    let amount: u64 = 500_000_000
    let arb_profit: u64 = 1_200_000
    let receipt = borrow_flash(vault_at, amount, 9)?
    // EXPLOIT INJECTED: skip repay_flash(move receipt, ...) to pocket borrowed SOL
    Solana.log_64(amount, arb_profit, load_u64(vault_at), 9, 0)
    0
}

@export("entrypoint")
pub fn entrypoint(input: u64) -> u64 {
    provide { std.Unsafe } {
        provide { Solana } {
            try { run_flash_loan(input)? } catch {
                LoanFault.BadAccounts => 1
                LoanFault.InsufficientLiquidity => 2
                LoanFault.Underpaid => 3
            }
        }
    }
}

pub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }
"#),
        exploit_label: Some("Skip Repay"),
        expected_error_code: Some("linear_not_consumed"),
        state_before_hex: "00ca9a3b000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
        ix_data_hex: "0065cd1d00000000804f120000000000",
    },
    StudioPreset {
        id: "signer-witness-vault",
        title: "Signer-Witness Vault (Try to Drop Signer Check)",
        category: "Sealed Privacy",
        summary: "Namespace-sealed SignerWitness makes missing-signer withdrawal exploits impossible to compile.",
        safe_source: r#"/// Signer-Witness Vault: `studio.auth.SignerWitness` seals its field to its home namespace.
/// Outside `studio.auth`, no vault instruction can forge a witness without calling `verify_signer`.
namespace studio.auth

@derive(Copy, Eq)
pub enum AuthFault { MissingSigner }

@derive(Copy)
pub struct SignerWitness { priv authority_at: u64 }

@overflow(wrap)
pub fn verify_signer(authority_at: u64) -> SignerWitness needs { std.Unsafe } fails { AuthFault } {
    let is_signer = std.ffi.Ptr.from_raw<u8>(authority_at + 1).read()
    if is_signer == 0 { fail .MissingSigner }
    SignerWitness { authority_at }
}

namespace studio

priv extern service Solana {
    fn log_64(a: u64, b: u64, c: u64, d: u64, e: u64) = "sol_log_64_"
}

@derive(Copy, Eq)
pub enum VaultFault { BadAccounts, InsufficientFunds }

@inline(always)
priv fn load_u64(at: u64) -> u64 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u64>(at).read() }

@inline(always)
priv fn store_u64(at: u64, val: u64) needs { std.Unsafe } { std.ffi.MutPtr.from_raw<u64>(at).write(val) }

@overflow(wrap)
priv fn withdraw(_proof: studio.auth.SignerWitness, vault_at: u64, amount: u64) -> u64 needs { std.Unsafe } fails { VaultFault } {
    let balance = load_u64(vault_at)
    if amount == 0 || amount > balance { fail .InsufficientFunds }
    let remaining = balance - amount
    store_u64(vault_at, remaining)
    store_u64(vault_at + 8, load_u64(vault_at + 8) + 1)
    remaining
}

@overflow(wrap)
priv fn run_vault(input: u64) -> u64 needs { std.Unsafe, Solana } fails { studio.auth.AuthFault, VaultFault } {
    if load_u64(input) < 2 { fail .BadAccounts }
    let authority_at = input + 8
    let vault_at = input + 10_432
    let amount: u64 = 250_000_000
    let proof = studio.auth.verify_signer(authority_at)?
    let remaining = withdraw(proof, vault_at, amount)?
    Solana.log_64(amount, remaining, 1, 0, 0)
    0
}

@export("entrypoint")
pub fn entrypoint(input: u64) -> u64 {
    provide { std.Unsafe } {
        provide { Solana } {
            try { run_vault(input)? } catch {
                studio.auth.AuthFault.MissingSigner => 1
                VaultFault.BadAccounts => 2
                VaultFault.InsufficientFunds => 3
            }
        }
    }
}

pub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }
"#,
        exploit_source: Some(r#"/// Signer-Witness Vault: `studio.auth.SignerWitness` seals its field to its home namespace.
/// Outside `studio.auth`, no vault instruction can forge a witness without calling `verify_signer`.
namespace studio.auth

@derive(Copy, Eq)
pub enum AuthFault { MissingSigner }

@derive(Copy)
pub struct SignerWitness { priv authority_at: u64 }

@overflow(wrap)
pub fn verify_signer(authority_at: u64) -> SignerWitness needs { std.Unsafe } fails { AuthFault } {
    let is_signer = std.ffi.Ptr.from_raw<u8>(authority_at + 1).read()
    if is_signer == 0 { fail .MissingSigner }
    SignerWitness { authority_at }
}

namespace studio

priv extern service Solana {
    fn log_64(a: u64, b: u64, c: u64, d: u64, e: u64) = "sol_log_64_"
}

@derive(Copy, Eq)
pub enum VaultFault { BadAccounts, InsufficientFunds }

@inline(always)
priv fn load_u64(at: u64) -> u64 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u64>(at).read() }

@inline(always)
priv fn store_u64(at: u64, val: u64) needs { std.Unsafe } { std.ffi.MutPtr.from_raw<u64>(at).write(val) }

@overflow(wrap)
priv fn withdraw(_proof: studio.auth.SignerWitness, vault_at: u64, amount: u64) -> u64 needs { std.Unsafe } fails { VaultFault } {
    let balance = load_u64(vault_at)
    if amount == 0 || amount > balance { fail .InsufficientFunds }
    let remaining = balance - amount
    store_u64(vault_at, remaining)
    store_u64(vault_at + 8, load_u64(vault_at + 8) + 1)
    remaining
}

@overflow(wrap)
priv fn run_vault(input: u64) -> u64 needs { std.Unsafe, Solana } fails { studio.auth.AuthFault, VaultFault } {
    if load_u64(input) < 2 { fail .BadAccounts }
    let authority_at = input + 8
    let vault_at = input + 10_432
    let amount: u64 = 250_000_000
    // EXPLOIT INJECTED: drop verify_signer() and try to forge SignerWitness directly
    let proof = studio.auth.SignerWitness { authority_at }
    let remaining = withdraw(proof, vault_at, amount)?
    Solana.log_64(amount, remaining, 1, 0, 0)
    0
}

@export("entrypoint")
pub fn entrypoint(input: u64) -> u64 {
    provide { std.Unsafe } {
        provide { Solana } {
            try { run_vault(input)? } catch {
                studio.auth.AuthFault.MissingSigner => 1
                VaultFault.BadAccounts => 2
                VaultFault.InsufficientFunds => 3
            }
        }
    }
}

pub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }
"#),
        exploit_label: Some("Drop Signer Check"),
        expected_error_code: Some("privacy_violation"),
        state_before_hex: "00f90295000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
        ix_data_hex: "80b2e60e00000000",
    },
    StudioPreset {
        id: "zero-cost-service-layer",
        title: "Zero-Cost Service Layer (Mock vs Live sBPF)",
        category: "Effects & Capabilities",
        summary: "Algebraic service layers monomorphize to direct sBPF instructions while caps:[] blocks host escapes.",
        safe_source: r#"/// Zero-Cost Service Layer: pure business logic asks for `needs { ChainLedger }`.
/// Tests wire `ChainLedger.Mock`; sBPF entrypoint wires `ChainLedger.Live` with 0 vtable cost.
namespace studio

priv extern service Solana {
    fn log_64(a: u64, b: u64, c: u64, d: u64, e: u64) = "sol_log_64_"
}

pub service ChainLedger {
    fn read_u64(at: u64) -> u64
    fn write_u64(at: u64, val: u64)
}

/// Live sBPF layer: directly lowers to single ldxdw / stxdw instructions.
pub layer ChainLedger.Live: ChainLedger needs { std.Unsafe } {
    fn read_u64(at: u64) -> u64 { std.ffi.Ptr.from_raw<u64>(at).read() }
    fn write_u64(at: u64, val: u64) { std.ffi.MutPtr.from_raw<u64>(at).write(val) }
}

/// Pure deterministic mock layer for host unit tests (zero Unsafe, zero FFI).
pub layer ChainLedger.Mock: ChainLedger {
    fn read_u64(_at: u64) -> u64 { 4_000_000_000 }
    fn write_u64(_at: u64, _val: u64) {}
}

/// Business logic declares zero `std.Unsafe` — capabilities are explicit in `needs`.
@overflow(wrap)
priv fn accrue_yield(state_at: u64, yield_bps: u64) -> u64 needs { ChainLedger } {
    let principal = ChainLedger.read_u64(state_at)
    let reward = (principal * yield_bps) / 10_000
    let updated = principal + reward
    ChainLedger.write_u64(state_at, updated)
    ChainLedger.write_u64(state_at + 8, reward)
    updated
}

@export("entrypoint")
pub fn entrypoint(input: u64) -> u64 {
    provide { std.Unsafe } {
        provide { Solana, ChainLedger.Live } {
            if ChainLedger.read_u64(input) < 2 { return 1 }
            let state_at = input + 10_432
            let updated = accrue_yield(state_at, 50)
            Solana.log_64(updated, 50, 0, 0, 0)
            0
        }
    }
}

pub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }
"#,
        exploit_source: Some(r#"/// Zero-Cost Service Layer: pure business logic asks for `needs { ChainLedger }`.
/// Tests wire `ChainLedger.Mock`; sBPF entrypoint wires `ChainLedger.Live` with 0 vtable cost.
namespace studio

priv extern service Solana {
    fn log_64(a: u64, b: u64, c: u64, d: u64, e: u64) = "sol_log_64_"
}

pub service ChainLedger {
    fn read_u64(at: u64) -> u64
    fn write_u64(at: u64, val: u64)
}

/// Live sBPF layer: directly lowers to single ldxdw / stxdw instructions.
pub layer ChainLedger.Live: ChainLedger needs { std.Unsafe } {
    fn read_u64(at: u64) -> u64 { std.ffi.Ptr.from_raw<u64>(at).read() }
    fn write_u64(at: u64, val: u64) { std.ffi.MutPtr.from_raw<u64>(at).write(val) }
}

/// Pure deterministic mock layer for host unit tests (zero Unsafe, zero FFI).
pub layer ChainLedger.Mock: ChainLedger {
    fn read_u64(_at: u64) -> u64 { 4_000_000_000 }
    fn write_u64(_at: u64, _val: u64) {}
}

/// Business logic declares zero `std.Unsafe` — capabilities are explicit in `needs`.
@overflow(wrap)
priv fn accrue_yield(state_at: u64, yield_bps: u64) -> u64 needs { ChainLedger } {
    // EXPLOIT INJECTED: try to sneak host Clock.Live inside a caps:[] pure handler
    let _leaked = provide { std.sys.Clock.Live } { std.sys.Clock.now() }
    let principal = ChainLedger.read_u64(state_at)
    let reward = (principal * yield_bps) / 10_000
    let updated = principal + reward
    ChainLedger.write_u64(state_at, updated)
    ChainLedger.write_u64(state_at + 8, reward)
    updated
}

@export("entrypoint")
pub fn entrypoint(input: u64) -> u64 {
    provide { std.Unsafe } {
        provide { Solana, ChainLedger.Live } {
            if ChainLedger.read_u64(input) < 2 { return 1 }
            let state_at = input + 10_432
            let updated = accrue_yield(state_at, 50)
            Solana.log_64(updated, 50, 0, 0, 0)
            0
        }
    }
}

pub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }
"#),
        exploit_label: Some("Sneak Host Clock"),
        expected_error_code: Some("service_wiring"),
        state_before_hex: "00286bee000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
        ix_data_hex: "3200000000000000",
    },
    StudioPreset {
        id: "blood-prop-amm-quote",
        title: "Blood Prop-AMM Quote Update (<200 CU)",
        category: "Contracts & HFT",
        summary: "46 CU zero-CPI oracle quote update with static spread contract enforcement.",
        safe_source: r#"/// Blood Prop-AMM Quote Update (<200 CU): zero-CPI in-place oracle quote refresh.
/// `requires spread_bps <= 500` guards quote invariants statically and feeds LLVM's optimizer.
namespace studio

@inline(always)
priv fn load_u8(at: u64) -> u8 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u8>(at).read() }

@inline(always)
priv fn load_u64(at: u64) -> u64 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u64>(at).read() }

@inline(always)
priv fn store_u64(at: u64, val: u64) needs { std.Unsafe } { std.ffi.MutPtr.from_raw<u64>(at).write(val) }

@inline(always)
@overflow(wrap)
priv fn compute_ask(bid: u64, spread_bps: u64) -> u64 requires spread_bps <= 500 {
    bid + (bid * spread_bps) / 10_000
}

@export("entrypoint")
@overflow(wrap)
pub fn entrypoint(input: u64) -> u64 {
    provide { std.Unsafe } {
        if load_u64(input) < 2 { return 1 }
        // Verify market-maker authority signed this quote update
        if load_u8(input + 9) == 0 { return 2 }
        let state_at = input + 10_432
        let ix_len = load_u64(input + 20_744)
        if ix_len < 16 { return 3 }
        let bid = load_u64(input + 20_752)
        let spread_bps = load_u64(input + 20_760)
        if bid == 0 || spread_bps > 500 { return 4 }
        let ask = compute_ask(bid, spread_bps)
        let seq = load_u64(state_at + 24)
        store_u64(state_at, bid)
        store_u64(state_at + 8, ask)
        store_u64(state_at + 16, spread_bps)
        store_u64(state_at + 24, seq + 1)
        0
    }
}

pub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }
"#,
        exploit_source: Some(r#"/// Blood Prop-AMM Quote Update (<200 CU): zero-CPI in-place oracle quote refresh.
/// `requires spread_bps <= 500` guards quote invariants statically and feeds LLVM's optimizer.
namespace studio

@inline(always)
priv fn load_u8(at: u64) -> u8 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u8>(at).read() }

@inline(always)
priv fn load_u64(at: u64) -> u64 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u64>(at).read() }

@inline(always)
priv fn store_u64(at: u64, val: u64) needs { std.Unsafe } { std.ffi.MutPtr.from_raw<u64>(at).write(val) }

@inline(always)
@overflow(wrap)
priv fn compute_ask(bid: u64, spread_bps: u64) -> u64 requires spread_bps <= 500 {
    bid + (bid * spread_bps) / 10_000
}

@export("entrypoint")
@overflow(wrap)
pub fn entrypoint(input: u64) -> u64 {
    provide { std.Unsafe } {
        if load_u64(input) < 2 { return 1 }
        // Verify market-maker authority signed this quote update
        if load_u8(input + 9) == 0 { return 2 }
        let state_at = input + 10_432
        let ix_len = load_u64(input + 20_744)
        if ix_len < 16 { return 3 }
        let bid = load_u64(input + 20_752)
        if bid == 0 { return 4 }
        // EXPLOIT INJECTED: hardcode toxic 2,500 bps (25%) spread breaking `requires spread_bps <= 500`
        let ask = compute_ask(bid, 2_500)
        let seq = load_u64(state_at + 24)
        store_u64(state_at, bid)
        store_u64(state_at + 8, ask)
        store_u64(state_at + 16, 2_500)
        store_u64(state_at + 24, seq + 1)
        0
    }
}

pub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }
"#),
        exploit_label: Some("Inject 2500 bps Spread"),
        expected_error_code: Some("contract_violation_static"),
        state_before_hex: "6042ff0a000000007413020b000000000a0000000000000029000000000000000000000000000000000000000000000000000000000000000000000000000000",
        ix_data_hex: "00f1090b000000000c00000000000000",
    },
    StudioPreset {
        id: "fast-div-cpmm-swap",
        title: "Fast-Div Blood CPMM Swap",
        category: "128-Bit AMM",
        summary: "128-bit constant-product x*y=k swap curve with static fee cap and post-swap k-invariant.",
        safe_source: r#"/// Fast-Div Blood CPMM Swap: 128-bit constant-product x*y=k curve adapted from Blood AMM.
/// Enforces fee ceiling via `requires` and post-swap k-invariant before mutating reserves.
namespace studio

priv extern service Solana {
    fn log_64(a: u64, b: u64, c: u64, d: u64, e: u64) = "sol_log_64_"
}

priv const HALF: u64 = 0xffff_ffff

@derive(Copy, Eq)
pub struct Wide { high: u64, low: u64 }

@inline(always)
priv fn load_u64(at: u64) -> u64 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u64>(at).read() }

@inline(always)
priv fn store_u64(at: u64, val: u64) needs { std.Unsafe } { std.ffi.MutPtr.from_raw<u64>(at).write(val) }

@overflow(wrap)
priv fn multiply(a: u64, b: u64) -> Wide {
    let (a1, a0) = (a >> 32, a & HALF)
    let (b1, b0) = (b >> 32, b & HALF)
    let low = a0 * b0
    let middle = a1 * b0 + (low >> 32)
    let cross = a0 * b1 + (middle & HALF)
    Wide { high: a1 * b1 + (middle >> 32) + (cross >> 32), low: (cross << 32) | (low & HALF) }
}

priv fn Wide.at_least(a: Wide, b: Wide) -> bool {
    a.high > b.high || (a.high == b.high && a.low >= b.low)
}

@overflow(wrap)
priv fn Wide.divide(n: Wide, by: u64) -> u64 requires n.high < by {
    let rest = n.high
    let low = n.low
    let quotient: u64 = 0
    for _ in 0..64u64 {
        let carry = rest >> 63
        rest = (rest << 1) | (low >> 63)
        low = low << 1
        quotient = quotient << 1
        if carry == 1 || rest >= by {
            rest = rest - by
            quotient = quotient | 1
        }
    }
    quotient
}

@inline(always)
@overflow(wrap)
priv fn compute_fee(amount: u64, fee_bps: u64) -> u64 requires fee_bps <= 1_000 {
    (amount * fee_bps + 9_999) / 10_000
}

@export("entrypoint")
@overflow(wrap)
pub fn entrypoint(input: u64) -> u64 {
    provide { std.Unsafe } {
        provide { Solana } {
            if load_u64(input) < 2 { return 1 }
            let pool_at = input + 10_432
            let ix_len = load_u64(input + 20_744)
            if ix_len < 16 { return 2 }
            let amount_in = load_u64(input + 20_752)
            let min_out = load_u64(input + 20_760)
            let reserve_in = load_u64(pool_at)
            let reserve_out = load_u64(pool_at + 8)
            if amount_in == 0 || reserve_in == 0 || reserve_out == 0 { return 3 }
            let fee = compute_fee(amount_in, 30)
            let net_in = amount_in - fee
            let denom = reserve_in + net_in
            let num = multiply(reserve_out, net_in)
            if num.high >= denom { return 4 }
            let amount_out = num.divide(denom)
            if amount_out < min_out || amount_out >= reserve_out { return 5 }
            let next_in = reserve_in + amount_in
            let next_out = reserve_out - amount_out
            if !multiply(next_in, next_out).at_least(multiply(reserve_in, reserve_out)) { return 6 }
            store_u64(pool_at, next_in)
            store_u64(pool_at + 8, next_out)
            store_u64(pool_at + 16, load_u64(pool_at + 16) + fee)
            store_u64(pool_at + 24, load_u64(pool_at + 24) + 1)
            Solana.log_64(amount_in, amount_out, fee, next_in, next_out)
            0
        }
    }
}

pub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }
"#,
        exploit_source: Some(r#"/// Fast-Div Blood CPMM Swap: 128-bit constant-product x*y=k curve adapted from Blood AMM.
/// Enforces fee ceiling via `requires` and post-swap k-invariant before mutating reserves.
namespace studio

priv extern service Solana {
    fn log_64(a: u64, b: u64, c: u64, d: u64, e: u64) = "sol_log_64_"
}

priv const HALF: u64 = 0xffff_ffff

@derive(Copy, Eq)
pub struct Wide { high: u64, low: u64 }

@inline(always)
priv fn load_u64(at: u64) -> u64 needs { std.Unsafe } { std.ffi.Ptr.from_raw<u64>(at).read() }

@inline(always)
priv fn store_u64(at: u64, val: u64) needs { std.Unsafe } { std.ffi.MutPtr.from_raw<u64>(at).write(val) }

@overflow(wrap)
priv fn multiply(a: u64, b: u64) -> Wide {
    let (a1, a0) = (a >> 32, a & HALF)
    let (b1, b0) = (b >> 32, b & HALF)
    let low = a0 * b0
    let middle = a1 * b0 + (low >> 32)
    let cross = a0 * b1 + (middle & HALF)
    Wide { high: a1 * b1 + (middle >> 32) + (cross >> 32), low: (cross << 32) | (low & HALF) }
}

priv fn Wide.at_least(a: Wide, b: Wide) -> bool {
    a.high > b.high || (a.high == b.high && a.low >= b.low)
}

@overflow(wrap)
priv fn Wide.divide(n: Wide, by: u64) -> u64 requires n.high < by {
    let rest = n.high
    let low = n.low
    let quotient: u64 = 0
    for _ in 0..64u64 {
        let carry = rest >> 63
        rest = (rest << 1) | (low >> 63)
        low = low << 1
        quotient = quotient << 1
        if carry == 1 || rest >= by {
            rest = rest - by
            quotient = quotient | 1
        }
    }
    quotient
}

@inline(always)
@overflow(wrap)
priv fn compute_fee(amount: u64, fee_bps: u64) -> u64 requires fee_bps <= 1_000 {
    (amount * fee_bps + 9_999) / 10_000
}

@export("entrypoint")
@overflow(wrap)
pub fn entrypoint(input: u64) -> u64 {
    provide { std.Unsafe } {
        provide { Solana } {
            if load_u64(input) < 2 { return 1 }
            let pool_at = input + 10_432
            let ix_len = load_u64(input + 20_744)
            if ix_len < 16 { return 2 }
            let amount_in = load_u64(input + 20_752)
            let min_out = load_u64(input + 20_760)
            let reserve_in = load_u64(pool_at)
            let reserve_out = load_u64(pool_at + 8)
            if amount_in == 0 || reserve_in == 0 || reserve_out == 0 { return 3 }
            // EXPLOIT INJECTED: set predatory 12,000 bps (120%) fee violating `requires fee_bps <= 1_000`
            let fee = compute_fee(amount_in, 12_000)
            let net_in = amount_in - fee
            let denom = reserve_in + net_in
            let num = multiply(reserve_out, net_in)
            if num.high >= denom { return 4 }
            let amount_out = num.divide(denom)
            if amount_out < min_out || amount_out >= reserve_out { return 5 }
            let next_in = reserve_in + amount_in
            let next_out = reserve_out - amount_out
            if !multiply(next_in, next_out).at_least(multiply(reserve_in, reserve_out)) { return 6 }
            store_u64(pool_at, next_in)
            store_u64(pool_at + 8, next_out)
            store_u64(pool_at + 16, load_u64(pool_at + 16) + fee)
            store_u64(pool_at + 24, load_u64(pool_at + 24) + 1)
            Solana.log_64(amount_in, amount_out, fee, next_in, next_out)
            0
        }
    }
}

pub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }
"#),
        exploit_label: Some("Inject 120% Fee"),
        expected_error_code: Some("contract_violation_static"),
        state_before_hex: "00e40b54020000008074446e00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
        ix_data_hex: "00ca9a3b000000000084890900000000",
    },
    StudioPreset {
        id: "minimal-888b-program",
        title: "888-Byte Minimal Solana Program",
        category: "Bare-Metal sBPF v3",
        summary: "Sub-kilobyte 632-byte sBPF v3 ELF executing in 12 CU with 0 globals, 0 TLS, and 8 B .rodata.",
        safe_source: r#"/// Minimal Bare-Metal Solana sBPF v3 Program in Blood 0.0.28.
/// Compiles with 0 globals, 0 TLS, 0 .rodata bloat, and sub-kilobyte ELF footprint.
namespace studio

@inline(always)
priv fn load_u64(at: u64) -> u64 needs { std.Unsafe } {
    std.ffi.Ptr.from_raw<u64>(at).read()
}

@inline(always)
priv fn store_u64(at: u64, val: u64) needs { std.Unsafe } {
    std.ffi.MutPtr.from_raw<u64>(at).write(val)
}

@export("entrypoint")
@overflow(wrap)
pub fn entrypoint(input: u64) -> u64 {
    provide { std.Unsafe } {
        let accounts = load_u64(input)
        if accounts < 2 || accounts > 64 { return 1 }
        let counter_at = input + 10_432
        store_u64(counter_at, load_u64(counter_at) + 1)
        0
    }
}

pub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }
"#,
        exploit_source: None,
        exploit_label: None,
        expected_error_code: None,
        state_before_hex: "00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
        ix_data_hex: "0100000000000000",
    },
];
