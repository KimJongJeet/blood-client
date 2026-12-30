# Blood Prop-AMM (`propamm.so`)

A sub-100 CU oracle-priced proprietary AMM (Prop-AMM) for Solana sBPF v3, written in [Blood](https://blood-lang.org) `0.0.23` and compiled through Solana LLVM `v1.57` (`clang --target=sbf-solana-solana -mcpu=v3` + `ld.lld`).

Modelled after Solana's 2026 low-CU Prop-AMM battlefield (HumidiFi / SolFi / Tessera V): a market maker continuously streams oracle-priced mid/spread/skew quotes on-chain via a 2-account `update_quote` fast path, while takers execute fixed-point Q32.32 skewed swaps with zero division loops and compile-time linear solvency enforcement.

## Verified Live Measurements (LiteSVM, sBPF v3)

All Blood figures below are **measured live in LiteSVM** against `propamm.so` built from this directory (`bash propamm/propamm.sh test`).

| Metric | Measured Value |
|---|---|
| **`update_quote` CU** | **76 CU** (76 sBPF v3 instructions, 0 heap, 0 stack spills; 5× deterministic `[76, 76, 76, 76, 76]`) |
| **`swap` A→B (sell base)** | **973 Net Own CU** (`2,973` Caller CU incl. 2× 1,000 Agave CPI invoke fee; **3,125 Total CU** incl. 2× SPL Token CPI) |
| **`swap` B→A (buy base)** | **986 Net Own CU** (`2,986` Caller CU incl. 2× 1,000 Agave CPI invoke fee; **3,138 Total CU** incl. 2× SPL Token CPI) |
| **`swap` A→B (skewed, 500 bps)** | **980 Net Own CU** (`2,980` Caller CU; **3,132 Total CU**) |
| **`init_pool` CU** | **2,214 CU** (deterministic PDA derivation + vault validation) |
| **ELF binary size (`.so`)** | **6,704 bytes** (`6.55 KB`) |
| **`.text` section** | **6,144 bytes** (`6.00 KB`, `768` sBPF v3 instructions) |
| **`.rodata` section** | **40 bytes** |
| **Mainnet deployment rent** | **0.018131 SOL** (`18,130,575` lamports: 36 B Program + 45 B header + 6,704 B ProgramData) |
| **Target header** | `e_machine = 247` (`EM_SBPF`), `sBPF v3` |
| **SHA-256 (`propamm.so`)** | `e7da9a1e00d826aac4f96fc86b31943a1c91bb7a13b84599eee2dd7e9368f640` |

> **CU Accounting Note:** Solana's Agave runtime charges `invoke_units = 1,000 CU` directly to the caller's compute meter for every `sol_invoke_signed_c` call (`2 × 1,000 = 2,000 CU` for a 2-leg token swap), independent of caller code. The benchmark separates **Net Own CU** (pure Blood logic + `sol_get_clock_sysvar` + CPI setup + PDA seed verification, excluding the fixed `2,000 CU` runtime CPI invoke tax and callee execution) from **Caller CU** (`Total - SPL Token callee`) and **Total CU** (`Program <propamm> consumed`).

## Honest 3-Way Comparison

| Implementation | Data Source | `update_quote` | `swap` Net Own CU | `swap` Caller CU (incl. 2× CPI tax) | `swap` Total CU | ELF Size | Compile-Time Safety |
|---|---|---:|---:|---:|---:|---:|---|
| **Blood Prop-AMM** (`propamm.so`) | **Measured LIVE in LiteSVM** | **76 CU** | **973 / 986 CU** | **2,973 / 2,986 CU** | **3,125 / 3,138 CU** (p-token) | **6,704 B** (`6.55 KB`) | Sealed `linear struct` witnesses + nominal refined `SpreadBps`/`SkewBps` (0 CU) |
| **Pinocchio Prop-AMM** (`bench/pinocchio-ref/lib.rs`) | 1:1 idiomatic Rust `no_std` port (typical Solana range, not compiled here) | ~120 – 220 CU | ~1,100 – 2,200 CU | ~3,100 – 4,200 CU | ~3,300 – 4,500 (p-token) / ~11,000 – 13,500 (SPL) | ~14 – 28 KB | Manual runtime checks (no linear obligations) |
| **Anchor Prop-AMM** (`bench/anchor-ref/lib.rs`) | 1:1 idiomatic Rust/Anchor port (typical Solana range, not compiled here) | ~2,500 – 4,800 CU | ~7,500 – 16,000 CU | ~9,500 – 18,000 CU | ~9,700 – 18,500 (p-token) / ~18,000 – 28,000 (SPL) | ~200 – 380 KB | Macro runtime constraints (no linear obligations) |

## Architecture

### Packed 96-Byte Pool State (`propamm/state.blood`)

Every 64-bit field is naturally 8-byte aligned inside an exact 96-byte account:

| Offset | Size | Field | Description |
|---:|---:|---|---|
| `0..4` | 4 B | `magic: u32` | `"PROP"` (`0x504f_5250`) initialized discriminator |
| `4` | 1 B | `version: u8` | State version (`1`) |
| `5` | 1 B | `bump: u8` | Canonical PDA bump for `[pool.key]` |
| `6..8` | 2 B | `reserved: u16` | Reserved (`0`) |
| `8..40` | 32 B | `authority: [u8; 32]` | Authorized market-maker quote updater pubkey |
| `40..48` | 8 B | `mid_price_q32: u64` | Q32.32 mid price (`quote_atoms / base_atom * 2^32`, `>= 2`) |
| `48..50` | 2 B | `bid_spread_bps: u16` | Refined `SpreadBps` (`<= 500` bps) |
| `50..52` | 2 B | `ask_spread_bps: u16` | Refined `SpreadBps` (`<= 500` bps) |
| `52..54` | 2 B | `skew_bps: u16` | Refined `SkewBps` (`<= 2_000` bps) |
| `54..56` | 2 B | `quote_flags: u16` | `0` = active, `1` = paused |
| `56..64` | 8 B | `valid_until_slot: u64` | Inclusive oracle quote expiry slot (`Clock.slot <= valid_until_slot`) |
| `64..72` | 8 B | `max_base_out: u64` | Per-swap base output cap (toxic-flow guard) |
| `72..80` | 8 B | `vault_a_books: u64` | Tracked base vault balance |
| `80..88` | 8 B | `vault_b_books: u64` | Tracked quote vault balance |
| `88..96` | 8 B | `vault_pair_hash: u64` | Order-sensitive 64-bit commitment binding `(vault_a, vault_b)` |

### Sealed Compile-Time Linear Witnesses & Refinements (`propamm/linear.blood`)

`propamm/linear.blood` declares `namespace propamm.linear`, sealing construction and destructuring of all linear structs away from `namespace propamm` (`main.blood`, `state.blood`, `curve.blood`):

- `linear struct SignerWitness {}` — required signer verified
- `linear struct OwnerChecked {}` — pool account owner verified against `program_id`
- `linear struct OracleFreshWitness {}` — live `Clock.slot <= valid_until_slot` verified
- `linear struct VaultPairDisjoint {}` — `vault_a.key != vault_b.key` verified
- `linear struct SolvencyObligation {}` — opened once all four pre-swap witnesses are consumed; **must** be discharged via `verify_solvency -> VaultBalanced` after post-CPI vault balance checks (or explicitly aborted on a failing rollback path)
- `type SpreadBps = u64 where self <= 500;` and `type SkewBps = u64 where self <= 2_000;` — path-sensitively proved nominal refined bounds

Forgetting to verify solvency or dropping any witness on any branch fails compilation with Blood's `linear_not_consumed` error; trying to forge a witness outside `propamm.linear` fails with `privacy_violation`. Because all witness structs are zero-sized and `@inline(always)`, LLVM erases them to **0 sBPF instructions (0 CU)**.

### Fixed-Point Q32.32 Pricing — Zero Division Loops (`propamm/curve.blood`)

- **A→B (sell base):** `eff_bid_q32 = floor(mid_price_q32 * (2^32 - (bid_spread + skew_adj) * 429_497) / 2^32)`, then `quote_out = floor(base_in * eff_bid_q32 / 2^32)` via 64×64→128 wide multiply + `>> 32` shift.
- **B→A (buy base):** `eff_ask_q32 = ceil(mid_price_q32 * (2^32 + (ask_spread + skew_adj) * 429_497) / 2^32)`, exact floor reciprocal `inv_ask_q32 = floor(2^64 / eff_ask_q32) = 1 + (0u64.wrapping_sub(eff_ask_q32) / eff_ask_q32)` (single native 1-CU `div64`, zero loops!), then `base_out = floor(quote_in * inv_ask_q32 / 2^32)`.
- Every rounding direction strictly favors the pool; verified across 20,000 randomized fuzz cases in `propamm_tests.blood` with zero round-trip arbitrage.

### Proof of Zero-Cost Erasure (`llvm-objdump -d`)

In `propamm.o`, `<entrypoint>` inlines `update_quote_fast` at `-O3` directly off `r1` (`0x1588..0x17e8`):

- **76 sBPF v3 instructions** executed on the happy path (= **76 CU** measured live in LiteSVM)
- **0 stack spills** (`r10` untouched), **0 heap accesses**, **0 `lddw` immediates**, **0 function calls**
- **0 instructions** for `SignerWitness`, `OwnerChecked`, `SpreadBps`, `SkewBps`, or `commit_quote_update`
- Ends in 4 straight `stxdw` writes (`[r1+0xa0]`, `[r1+0x98]`, `[r1+0x90]`, `[r1+0x88]`), `mov64 r0, 0`, `exit`

## Files

- `propamm/package.blood` — Blood package manifest (`propamm.main` + FFI syscall exports)
- `propamm/linear.blood` — Sealed `propamm.linear` witness state machine & nominal refined types
- `propamm/state.blood` — 96-byte state layout, direct-register Solana accessors, vault commitment hash, 5-register SPL Token CPI
- `propamm/curve.blood` — Pure Q32.32 skewed quote pricing (wide multiply + 1-div reciprocal, zero division loops)
- `propamm/main.blood` — `entrypoint`, 76-CU `update_quote_fast`, `init_pool_ix`, and `swap_ix`
- `propamm/propamm_tests.blood` — Native Blood unit + 20,000-case fuzz tests (`blood test`)
- `propamm/build.mjs` — Blood 0.0.23 → LLVM IR → runtime strip → selective `-O3`/`-Oz` → Solana LLVM v1.57 → `propamm.so`
- `propamm/propamm.sh` — Reproducible Linux build/test/disasm/bench driver (`$HOME/.cache/propamm-a7`)
- `propamm/test/bench-propamm.ts` — Reproducible LiteSVM CU, ELF, rent, and 13-case security verification suite
- `propamm/bench/pinocchio-ref/lib.rs` — Honest 1:1 idiomatic Pinocchio (`no_std`) reference implementation
- `propamm/bench/anchor-ref/lib.rs` — Honest 1:1 idiomatic Anchor (`zero_copy`) reference implementation

## Reproduce

```bash
# Run native Blood unit + 20,000-case fuzz tests, build propamm.so, and run LiteSVM benchmark + 13 security tests
bash propamm/propamm.sh test

# Build propamm.so only
bash propamm/propamm.sh build

# Inspect ELF sections and full sBPF v3 disassembly
bash propamm/propamm.sh disasm

# Run LiteSVM benchmark (human table or --json)
bash propamm/propamm.sh bench
bash propamm/propamm.sh bench --json
```
