# `blood-solana` — Linear-Type Solana Program SDK for Blood 0.0.23 -> sBPF v3

`blood-solana` is a zero-bloat, capability-safe Solana program SDK written in [Blood 0.0.23](https://blood-lang.org) and compiled to native mainnet-compatible **sBPF v3** ELF binaries via Blood LLVM IR -> Solana LLVM v1.57.

It turns entire classes of catastrophic Solana DeFi exploits — missing signer checks (Wormhole), spoofed mint/collateral owners (Cashio), unpaid flash loans, early-return `?` invariant leaks, witness replays, forged proofs, out-of-bounds fee parameters, and hidden CPIs inside pricing math — into **compile-time compiler refusals** with zero runtime overhead.

## Architecture

| File | Namespace | `std.Unsafe`? | Purpose |
|---|---|---|---|
| `kernel.blood` | `sol.kernel` | **Yes (confined here)** | The sole trusted micro-kernel: raw Solana input deserialization, fixed `0x3_0000_0000` heap scratch layout, C-ABI syscalls (`sol_invoke_signed_c`, `sol_try_find_program_address`, `sol_get_clock_sysvar`), and zero-cost `Live` layers for `SolRead`, `SolWrite`, `SolCpi`, `SolSysvar`. |
| `linear.blood` | `sol.kernel` | **No** | The 8 sealed `linear struct` witnesses, `Pubkey`, `AccountRef`, `SolError`, and capability-polymorphic constructors/dischargers. |
| `token.blood` | `sol.token` | **No** | Witness-gated SPL Token & Token-2022 mint/vault validation and `TransferChecked` CPIs (`transfer_checked`, `transfer_checked_pda`). |
| `math.blood` | `sol.math` | **No** | Pure (zero `needs`) `@overflow(trap)` DeFi math with nominal refinement types (`FeeBps`, `SpreadBps`, `NonZeroU64`) and 2-step 32-bit Knuth Algorithm D `Wide.divide` using native sBPF v3 `div64`. |
| `mock.blood` | `sol.kernel` | **No** | Unified stateful `layer MockSolana` (`SolRead, SolWrite, SolCpi, SolSysvar`) and `std.Tape` shrinking property tests running natively without BPF compilation. Stripped to 0 bytes from `.so` output by `internalize,globaldce`. |
| `vault.blood` | `sol.vault` | **No** | Clean reference DeFi program implementing `withdraw_signed`, `flash_loan_atomic`, and `oracle_quoted_swap` across all 8 linear witnesses. |
| `main.blood` | `sol` | Root `provide` only | Thin `@export("entrypoint")` boot shim wiring `sol.kernel.parse_input` + `sol.kernel.LiveSolana` into `sol.vault.dispatch`. |
| `build.mjs` | — | — | Standalone Blood 0.0.23 -> LLVM IR -> Solana LLVM v1.57 -> sBPF v3 `.so` compiler. |
| `verify-exploits.mjs` | — | — | End-to-end verifier checking the clean reference, running `blood test`, asserting **8/8** exploits are refused with exact Blood error codes, and compiling the reference `.so`. |

## The 8 Sealed Linear Witnesses

Every witness is declared `pub linear struct` with `priv` fields inside `namespace sol.kernel`. External namespaces cannot construct or destructure them (`privacy_violation`), cannot drop or leak them across `?` (`linear_not_consumed`), cannot clone them (`linear_copy`), and cannot move them twice (`use_after_move`):

1. **`SignerWitness`** — Issued by `verify_signer` / `verify_signer_and_owner_either`; consumed once by signed CPIs (`SolCpi.transfer_signed`) or signed writes (`SolWrite.write_u64_signed`).
2. **`OwnerChecked`** — Issued by `verify_owner` / `verify_owner_either` / `sol.token.verify_spl_mint`; consumed once by token CPIs or owner-checked account reads.
3. **`VaultPairDisjoint`** — Issued by `verify_vault_pair_disjoint` after proving 32-byte `pubkey(a) != pubkey(b)`; consumed into paired `SolvencyObligation`s.
4. **`FlashReceipt`** — Hot-potato flash-loan debt token issued by `flash_borrow`; has **no** unconditional destructor and can only be discharged by `flash_repay` (proving `post_balance >= pre_balance + fee`) or `rollback_flash` (unconditionally failing the transaction so Solana rolls back all state).
5. **`RepayIxVerified`** — Issued by `verify_repay_ix` after executing the signed repayment transfer and proving the vault balance grew by at least `repay_amount`; consumed by `flash_repay`.
6. **`SolvencyObligation`** — Hot-potato vault reserve check opened by `begin_solvency` / `begin_pair_solvency`; must be discharged via `verify_solvency` / `verify_pair_solvency` into `VaultBalanced`.
7. **`VaultBalanced`** — Terminal proof produced exclusively by `verify_solvency` or `flash_repay`; sealed by `seal_balanced` / `seal_pair_balanced`.
8. **`OracleFreshWitness`** — Issued by `verify_oracle_fresh` after checking oracle owner, nonzero price, and `Clock` sysvar slot freshness (`now_slot - publish_slot <= max_age_slots`); consumed by `consume_oracle_price`.

## Zero-Cost Capabilities & Refinement Types

- **Capabilities:** `service SolRead`, `service SolWrite`, `service SolCpi`, and `service SolSysvar`.
  - Pure math in `sol.math` declares **zero** `needs`, so any hidden CPI or account mutation is rejected with `service_wiring`.
  - Under `build.mjs`, `SolRead.Live`, `SolWrite.Live`, `SolCpi.Live`, and `SolSysvar.Live` monomorphize directly to sBPF v3 loads, stores, and Murmur3 syscalls with **zero vtables, zero heap allocations, and zero writable globals**.
  - Under `blood test`, `provide { MockSolana(state.share()) }` runs the exact same user program against an in-memory ledger with `std.Tape` shrinking property tests.
- **Nominal Refinement Types:**
  - `FeeBps = u64 where self <= 1_000` (10% max protocol fee)
  - `SpreadBps = u64 where self <= 500` (5% max oracle spread)
  - `NonZeroU64 = u64 where self > 0` (eliminates division-by-zero)
  - Default `@overflow(trap)` protects all user-level `+`, `-`, and `*` arithmetic.

## The 8-Exploit Museum (Empirically Verified on Blood 0.0.23)

Run the full automated museum + test + sBPF v3 build suite:

```bash
node blood-solana/verify-exploits.mjs
```

| # | Exploit File | Vulnerability Class | Verified Blood 0.0.23 Refusal Code |
|---|---|---|---|
| 1 | `exploits/01_missing_signer.blood` | Wormhole-style missing authority signature | `type_mismatch` (`expected sol.kernel.SignerWitness, found sol.kernel.AccountRef`) |
| 2 | `exploits/02_fake_mint_owner.blood` | Cashio-style fake mint / unverified owner | `type_mismatch` (`expected sol.kernel.OwnerChecked, found sol.kernel.AccountRef`) |
| 3 | `exploits/03_unpaid_flash_loan.blood` | Skipping `flash_repay` on `FlashReceipt` | `linear_not_consumed` |
| 4 | `exploits/04_early_return_leak.blood` | Early `?` leaking `SolvencyObligation` | `linear_not_consumed` |
| 5 | `exploits/05_double_spend_witness.blood` | Replaying consumed `SignerWitness` | `use_after_move` |
| 6 | `exploits/06_forged_witness.blood` | Constructing sealed `linear struct` outside `sol.kernel` | `privacy_violation` |
| 7 | `exploits/07_invalid_fee_bps.blood` | Passing `5_000` bps (50%) into `FeeBps` (`<= 1_000`) | `contract_violation_static` |
| 8 | `exploits/08_unauthorized_cpi_in_math.blood` | Calling `SolCpi` inside a pure pricing function | `service_wiring` |

## Standalone sBPF v3 Build

Compile the reference vault program (or any external `blood-solana` program) to a mainnet-ready sBPF v3 `.so` ELF:

```bash
node blood-solana/build.mjs --dir blood-solana --entry sol.main --name blood_solana_vault
```

Verified reference build (`sol.vault` with signed withdraw, atomic flash loan, oracle-quoted swap, Knuth Algorithm D `div64` math, SPL Token / Token-2022 `TransferChecked` CPIs, `Clock` sysvar, and all 8 linear witnesses):

- **ELF size:** `9,664` bytes
- **`.text` section:** `9,072` bytes (**`1,134` sBPF v3 instructions**)
- **`.rodata` section:** `72` bytes
- **ELF header:** `e_machine = 247` (`EM_BPF`), `e_flags = 3` (sBPF v3), 0 undefined symbols, 0 writable globals.
- **Live LiteSVM execution (total CU including real SPL Token CPIs & `Clock` sysvar):**
  - `withdraw_signed`: `1,954` CU (1x SPL `TransferChecked` CPI)
  - `flash_loan_atomic`: `3,494` CU (2x SPL `TransferChecked` CPIs)
  - `oracle_quoted_swap`: `4,049` CU (live `sol_get_clock_sysvar` + 2x SPL `TransferChecked` CPIs)
