# blood-solana

A library for writing Solana programs in [Blood](https://blood-lang.org) 0.0.23. Its types make the compiler refuse a program that forgets certain checks. What comes out is an ordinary sBPF v3 program.

It is an experiment: no program on the chain is written with it, and nobody from outside has audited it.

## What the compiler refuses

`exploits/` holds eight programs with a mistake in them. None of them compiles:

| | The mistake | The compiler says |
|---|---|---|
| 1 | An account that nobody has looked at stands in for a signature | `type_mismatch` |
| 2 | A transfer uses a mint without a look at which program it belongs to | `type_mismatch` |
| 3 | A flash loan is not paid back | `linear_not_consumed` |
| 4 | An early `?` skips the last look at the balance of a vault | `linear_not_consumed` |
| 5 | One signature is used twice | `use_after_move` |
| 6 | A program makes up the proof of a signature | `privacy_violation` |
| 7 | A fee of 50% where 10% is the most | `contract_violation_static` |
| 8 | A function that should only compute a price moves tokens | `service_wiring` |

Eight types do that: `SignerWitness`, `OwnerChecked`, `VaultPairDisjoint`, `FlashReceipt`, `RepayIxVerified`, `SolvencyObligation`, `VaultBalanced` and `OracleFreshWitness`. Only the namespace `sol.kernel` can make them, by taking the look that they stand for, and each has to be used up exactly once.

## What it does not refuse

The types say that somebody looked, not that it was the right account. This is left to the program:

- **Who signed.** A `SignerWitness` stands for any signature. Compare the key with the one in your state.
- **Writing.** `write_u8`, `write_u64` and `write_pubkey` ask for no proof, and `write_u64_signed` takes any signature.
- **Payments out of a PDA.** `transfer_checked_pda` asks for no signature. Check who is calling before you pay.
- **What an account is.** `OwnerChecked` says which program an account belongs to, not what kind of account it is. If the program that you expect is read from the account itself, nothing is checked.
- **Which program a transfer calls.** It is the owner of the mint. Take `sol.token.verify_spl_mint`, which allows only the two token programs, and not `verify_owner`.
- **What belongs together.** Nothing ties a vault to its authority or a price to its two tokens.

Not there at all: PDAs with more than one seed, calls other than `TransferChecked`, making accounts, logs and events, an IDL.

## The example

`vault.blood` is a small program with a withdrawal, a flash loan and a swap at the price of an oracle. The swap shows what is left to the program: both vaults have to be the authority's, each for its mint, and the price has to be one of these two mints. Without these checks a user pays with a token that he made himself, or into an account of his own; two tests in `mock.blood` try that.

## Files

| File | |
|---|---|
| `kernel.blood` | Reads what Solana hands over and makes the system calls. The only file with `std.Unsafe` |
| `linear.blood` | The eight types and the functions that make them and use them up |
| `token.blood` | Mints, token accounts and `TransferChecked` of both token programs |
| `math.blood` | Fees, 128-bit multiplication and division, the constant product |
| `vault.blood`, `main.blood` | The example and its entrypoint |
| `mock.blood` | A Solana in memory, and the tests |
| `build.mjs` | From Blood over LLVM to an sBPF v3 `.so` |
| `verify-exploits.mjs` | Runs the tests, tries the eight mistakes, builds the example |

## Try it

It needs Blood 0.0.23 and Solana's LLVM, on Linux or in WSL.

```bash
node blood-solana/verify-exploits.mjs
node blood-solana/build.mjs --dir blood-solana --entry sol.main --name blood_solana_vault
```

The example is 11,304 bytes, 1,339 instructions. In LiteSVM, with the real token program, a withdrawal took 1,988 compute units, a flash loan 3,498 and a swap 4,692 (measured on 30 December 2026).
