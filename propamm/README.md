# Prop-AMM

A market maker program for Solana, written in [Blood](https://blood-lang.org) 0.0.28. One maker writes the price, everybody swaps at it. A maker rewrites his price all the time, so that has to be cheap: here it takes 76 compute units.

**This is a demonstration.** It is not on the chain and nobody from outside has audited it. It should not hold real money:

- It has no instruction to add tokens, to take them out or to close a pool. It trades with what lies in the two vaults when the pool is made; what is sent there later is stuck.
- The cap on a swap and the price that gets worse with its size count for one swap. An order in twenty swaps of one transaction gets around both.
- It takes only the original token program. Coins of Token-2022, as pump.fun makes them, are refused.
- A pool remembers its two vaults by a 64-bit number made of their addresses, not by the addresses.

## The three instructions

| | Accounts | | Compute units |
|---|---:|---|---:|
| `init_pool` | 5 | Makes a pool out of an empty account and two vaults | 2,214 |
| `update_quote` | 2 | The maker writes the price, two spreads, the skew, the cap and the last slot at which they count | 76 |
| `swap` | 8 | Anybody swaps at that price | 3,125 to 3,138 |

`bash propamm/propamm.sh test` measures this in LiteSVM. Of the units of a swap, 2,000 are what Solana takes for calling the token program twice, and 152 what the token program of LiteSVM used. The program is 6,704 bytes, 768 instructions.

## The price

Prices are fixed-point numbers with 32 bits behind the point. `spread` is the maker's, 5% at most; `skew` grows with the size of the swap against the vault that it goes into, up to what the maker allows, 20% at most.

- Selling the base token: `out = in * price * (1 - spread - skew)`
- Buying it: `out = in / (price * (1 + spread + skew))`

Every rounding is in favour of the pool. A test tries 20,000 random swaps there and back; none of them gains anything.

## A pool

96 bytes:

| Offset | Size | |
|---:|---:|---|
| 0 | 4 | `PROP` |
| 4 | 1 | Version, 1 |
| 5 | 1 | Bump of the address that owns the vaults, made from the pool's |
| 6 | 2 | Nothing |
| 8 | 32 | The maker, who may write the price |
| 40 | 8 | The price: quote per base, 32 bits behind the point |
| 48 | 2 | Spread when somebody sells the base token, in hundredths of a percent |
| 50 | 2 | Spread when somebody buys it |
| 52 | 2 | Skew |
| 54 | 2 | 0 open, 1 paused |
| 56 | 8 | The last slot at which the price counts |
| 64 | 8 | The most base tokens that one swap gives out |
| 72 | 8 | Base tokens in the vault, by the pool's own count |
| 80 | 8 | Quote tokens in the vault, by the pool's own count |
| 88 | 8 | The number made of the two vaults' addresses |

## What the compiler checks

`linear.blood` has types that only it can make and that have to be used up: one each for the maker's or the user's signature, the owner of the pool, a price that still counts, and two vaults that are not the same. A swap opens a `SolvencyObligation` with these four, and does not compile if a way through it forgets the last look at the two vaults. They are no guard around the token program: a transfer by itself does not ask for them.

## Files

| File | |
|---|---|
| `main.blood` | The entrypoint and the three instructions |
| `curve.blood` | The price of a swap |
| `state.blood` | The pool, the accounts as Solana hands them over, the calls to the token program |
| `linear.blood` | The types from above |
| `propamm_tests.blood` | Tests of the price, 20,000 random swaps among them |
| `test/bench-propamm.ts` | The program in LiteSVM: what it costs, and 13 cases that it has to refuse or survive |
| `build.mjs`, `propamm.sh` | From Blood over LLVM to an sBPF v3 `.so` |

## Try it

It needs Blood 0.0.28, Node.js and Solana's LLVM, on Linux or in WSL.

```bash
bash propamm/propamm.sh test     # the tests, the build and the bench
bash propamm/propamm.sh build    # only propamm.so
bash propamm/propamm.sh disasm   # its sections and instructions
```
