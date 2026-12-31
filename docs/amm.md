# The swap program

A constant-product market maker for Solana, written in Blood. The source is in [`amm/`](../amm): 693 lines, and another hundred that test the formulas. It runs on mainnet at [`PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm`](https://explorer.solana.com/address/PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm).

The numbers on this page are those of version 1, the one on mainnet. The code here is version 2, which is not there yet: [On mainnet](#on-mainnet) says how to get to version 1.

Anybody can open a pool for two tokens, fill it and swap in it. Whoever opens it chooses the fee. Three quarters of every fee stay in the pool, one quarter goes to a fixed wallet that is written in the program.

No instruction can pause a pool, change its fee or close it. The program as a whole can still be changed by its deploy key, and nobody outside has audited it. Read [SECURITY.md](../SECURITY.md) before you put money in.

| File | |
|---|---|
| [`main.blood`](../amm/main.blood) | The entrypoint, which instruction is called, the fourteen refusals |
| [`input.blood`](../amm/input.blood) | The accounts and the data as Solana lays them out in memory |
| [`pool.blood`](../amm/pool.blood) | The five instructions and the state of a pool |
| [`curve.blood`](../amm/curve.blood) | The formulas |
| [`wide.blood`](../amm/wide.blood) | 128-bit products and quotients, made of 64-bit halves |
| [`token.blood`](../amm/token.blood) | Mints, token accounts, and the calls to the two token programs |
| [`build.mjs`](../amm/build.mjs), [`program.ld`](../amm/program.ld) | From Blood to sBPF |
| [`test/`](../amm/test) | Tests that run the built program |

## The five instructions

The first byte of the data is the tag. The numbers behind it are little-endian, and the data has to be exactly as long as the table says.

| Tag | Instruction | Data behind the tag | Bytes | |
|---|---|---|---|---|
| 0 | open | fee as `u16` | 3 | Checks seven accounts and writes the pool |
| 1 | deposit | most of A, most of B, fewest shares | 25 | Takes both tokens at the pool's price, mints shares |
| 2 | withdraw | shares, least of A, least of B | 25 | Burns shares, pays out their part of both tokens |
| 3 | swap | amount, least to get | 17 | Takes one token, pays the other |
| 4 | collect | nothing | 1 | Sends the fixed wallet what the pool owes it. Anybody may ask |

All of these numbers but the fee are `u64`, in the smallest unit of the token.

The accounts in their order. `s` signs, `w` is written to.

| | open | deposit, withdraw | swap | collect |
|---|---|---|---|---|
| 0 | pool `s` `w` | pool `w` | pool `w` | pool `w` |
| 1 | authority | authority | authority | authority |
| 2 | mint A | user `s` | user `s` | the fixed wallet's A `w` |
| 3 | mint B | user's A `w` | what the user pays from `w` | the fixed wallet's B `w` |
| 4 | vault A | user's B `w` | what the user is paid to `w` | vault A `w` |
| 5 | vault B | user's shares `w` | vault that is paid `w` | vault B `w` |
| 6 | shares mint | vault A `w` | vault that pays `w` | mint A |
| 7 | | vault B `w` | mint of the token paid in | mint B |
| 8 | | mint A | mint of the token paid out | Token |
| 9 | | mint B | token program of 7 | Token-2022 |
| 10 | | shares mint `w` | token program of 8 | |
| 11 | | Token | | |
| 12 | | Token-2022 | | |

- The authority is a program address with the pool's address as its only seed. It owns both vaults and is the only one that can mint shares.
- `open` makes no accounts, it only checks them. The client makes them first, in the same transaction: the pool's account (216 zero bytes that belong to the program), the shares mint and both vaults.
- The vaults say which way a swap goes. If account 5 is vault A, A comes in and B goes out.
- The program does not check whose the user's token accounts are. The token program does that inside the call: it takes tokens only from an account the user may spend from. What is paid out can go to anybody's account of the right mint.
- The token programs at the end are there for the calls. The program does not look at them.
- SOL goes in as wrapped SOL.

[`web/src/lib/amm.ts`](../web/src/lib/amm.ts) builds all five instructions and reads a pool. The tests use the same file, so what the site sends and what the program expects cannot drift apart.

## A pool

216 bytes, little-endian.

| Offset | Bytes | | |
|---|---|---|---|
| 0 | 8 | mark | `PLASMAMM` |
| 8 | 2 | fee | In hundredths of a percent |
| 10 | 1 | bump | Of the authority |
| 11 | 5 | | Zero |
| 16 | 32 | mint A | |
| 48 | 32 | mint B | |
| 80 | 32 | vault A | |
| 112 | 32 | vault B | |
| 144 | 32 | shares mint | |
| 176 | 8 | has A | What belongs to the shares |
| 184 | 8 | has B | |
| 192 | 8 | owes A | What waits for the fixed wallet |
| 200 | 8 | owes B | |
| 208 | 8 | shares | All of them, the 1,000 locked ones as well |

These are the pool's own books. Tokens that somebody sends straight to a vault are not in them. They move no price, and no instruction takes them out again. After every change the program checks that the vault still holds `has + owes`.

`getProgramAccounts` with `dataSize: 216` finds them all. An account without the mark has not been opened.

## A swap

```mermaid
flowchart LR
  A["amount"] -->|"fee, rounded up"| F["fee"]
  A -->|"the rest"| C["x · y = k"]
  C -->|"rounded down"| O["out"]
  F -->|"a quarter, rounded down"| W["owed to the fixed wallet"]
  F -->|"what is left"| H["stays in the pool"]
  classDef box fill:#18181a,stroke:#d3202b,color:#f7f4f3
  class A,F,C,O,W,H box
```

```
fee  = ⌈amount · rate / 10,000⌉
paid = amount − fee
out  = ⌊has_out · paid / (has_in + paid)⌋
owed = ⌊fee / 4⌋

has_in  grows by amount − owed
has_out falls by out
owes_in grows by owed
```

Every division rounds against whoever asks: fees up, payouts down. So nothing is gained by splitting a swap into many small ones. At the end the program multiplies both sides once more and refuses if the product has become smaller. The formulas already rule that out. The check is there in case a formula is wrong.

One swap, run by the built program: a pool of SOL and USDC with a fee of 1%, and 10 SOL that go in.

| | Before | After |
|---|---|---|
| has A | 500,000,000,000 | 509,975,000,000 |
| has B | 30,000,000,000 | 29,417,532,850 |
| owes A | 0 | 25,000,000 |

The fee is 100,000,000 lamports, 582.46715 USDC come out. The data of that instruction, with a limit half a percent below:

```
03  00e40b5402000000  fe4d8b2200000000
```

## Fees

A pool is opened with a fee from 1 to 1,000, in hundredths of a percent. That is 0.01% to 10%. It is taken in the token that is paid in. The rate never changes.

Three quarters of a fee stay in the pool, so every share is worth a little more. One quarter goes to a fixed wallet, the constant `HOUSE` in [`pool.blood`](../amm/pool.blood). Whoever opens a pool cannot choose another one or leave it out.

That quarter waits in the vault and is counted in `owes`, not in `has`. Anybody can send `collect`. The tokens can only go to token accounts of that wallet, and those have to exist already.

Deposits and withdrawals cost no fee.

## Deposits and withdrawals

The first deposit takes exactly what it names, and so sets the price:

```
shares = ⌊√(a · b)⌋
```

1,000 of these shares are locked. The pool counts them, but they are never minted. So a pool can never be emptied, and a share has a price that is hard to push around while there is little in it. A first deposit worth 1,000 shares or less is refused.

Every later deposit keeps the price. It gets as many shares as both amounts allow, and pays only what those cost:

```
shares = min(⌊most_a · all / has_a⌋, ⌊most_b · all / has_b⌋)
a      = ⌈shares · has_a / all⌉
b      = ⌈shares · has_b / all⌉
```

A withdrawal pays `⌊shares · has / all⌋` of both tokens.

Anybody can make the first deposit, not only whoever opened the pool. A client that opens a pool and fills it in a second transaction should name `⌊√(a · b)⌋ − 1,000` as its fewest shares. If somebody else has filled the pool in between at another price, fewer shares come out and the deposit is refused. A difference worth less than the locked shares passes. The site does it this way.

## Which tokens it takes

| Token program | Which mints |
|---|---|
| Token | Every mint |
| Token-2022 | Mints with nothing on them but metadata and groups, extensions 18 to 23 |

Every other extension is refused because it is not on the list: fees on transfers, hooks, a permanent delegate, a close authority, accounts that start frozen, interest, pausing, and whatever comes later.

The program looks neither at the mint authority nor at the freeze authority. USDC has a freeze authority, so refusing those would refuse USDC. Whoever holds one can freeze a vault.

A vault has to belong to the authority, must not be frozen, and must have no delegate and no close authority. The shares are a mint of the Token program with a supply of zero, the authority as mint authority and no freeze authority.

## Refusals

Solana shows them in hex: `custom program error: 0xb` is number 11. The program writes no log lines of its own. A sum that overflows ends in `abort`.

| Number | Error | When |
|---|---|---|
| 1 | BadInstruction | Another tag, another length, or more than 32 accounts |
| 2 | MissingAccount | The list of accounts ends too early |
| 3 | MissingSignature | The user has not signed, or the new pool |
| 4 | BadPool | Not a pool of this program, or on `open` one that is already open |
| 5 | BadMint | A mint the program does not take, or the same mint twice |
| 6 | BadVault | A vault that does not answer to the authority alone |
| 7 | BadShares | A shares mint that somebody else can mint or freeze, or that has a supply |
| 8 | BadFee | Zero, or more than 1,000 |
| 9 | WrongAccount | Not the account the pool names. On `collect`, an account of somebody else |
| 10 | NothingToDo | An amount of zero, an empty pool, or an amount the fee eats up |
| 11 | TooLittle | Less than the limit that was named, or nothing at all |
| 12 | TooMuch | More than fits into 64 bits, or more shares than can be taken out |
| 13 | NotCovered | A vault holds less than the books say, or the product has become smaller |
| 14 | CallFailed | A call came back with an error |

## From Blood to sBPF

Blood cannot build for Solana. `blood build --emit ir` prints the LLVM code it makes for 64-bit Arm Linux, though, and [`build.mjs`](../amm/build.mjs) goes on from there:

1. `llvm-link` puts the pieces together, without the file that holds Blood's runtime.
2. The script rewrites the text. Thread state and arenas become zeros, the hooks for crash reports do nothing, a trap becomes a call of `abort`.
3. `opt` keeps what the entrypoint reaches and drops the rest.
4. Solana's own clang compiles that for sBPF v3, the only version mainnet still takes for new programs.
5. The three system calls, `sol_invoke_signed_c`, `sol_try_find_program_address` and `abort`, are written into the code as numbers: the Murmur3 hash of their names.
6. `ld.lld` lays out two segments after [`program.ld`](../amm/program.ld): read-only data at 0 and code at `0x1_0000_0000`.

The build stops at whatever the script does not expect: another Blood than 0.0.28, a global that is written to, code for Arm only, a name Solana does not have, or a function besides the entrypoint that uses thread state or an arena.

| | Bytes |
|---|---|
| What Blood prints, 31 files | 3,433,802 |
| Linked | 3,283,489 |
| What the entrypoint reaches | 387,488 |
| The same from Solana's clang | 239,555 |
| The object file | 18,056 |
| The program | 16,496 |
| Code in it | 15,904 |

Solana's VM has no 128-bit arithmetic, so [`wide.blood`](../amm/wide.blood) builds products out of 64-bit halves and divides bit by bit. Nothing is ever allocated: the few tables have fixed places on the heap.

The way was found by [arihantbansal/blood-token](https://github.com/arihantbansal/blood-token).

## What an instruction costs

| | Compute units | In the program | In the token programs |
|---|---|---|---|
| open | 4,158 | 4,158 | 0 |
| deposit | 12,590 | 9,819 | 2,771 |
| withdraw | 10,015 | 7,240 | 2,775 |
| swap, A in | 8,663 | 6,011 | 2,652 |
| swap, B in | 8,640 | 5,988 | 2,652 |
| collect | 5,946 | 3,294 | 2,652 |

Measured in LiteSVM, with A from the Token program and B from Token-2022. `open` has to search for the authority, so its cost depends on the pool's address. These numbers and the sizes above are in [`web/src/lib/docs/amm.json`](../web/src/lib/docs/amm.json).

## Build it yourself

You need Linux, or Windows with Ubuntu in WSL. On Windows all of this belongs inside WSL, and Node.js on the Windows side as well, for `npm run`.

| | For | Where the script looks for it |
|---|---|---|
| Blood 0.0.28 ([how to install it](../README.md#run-it)), `rsync` | Everything | `~/.blood/bin`, then your PATH |
| Node.js 24 or newer | Everything | Your PATH |
| LLVM, for `llvm-link` and `opt` | `build` | `/usr/bin`, or the folder in `LLVM_BIN` |
| Solana's platform tools v1.57 | `build`, `figures` | `~/.cache/solana/v1.57/platform-tools/llvm/bin`, or the folder in `SOLANA_LLVM_BIN` |
| Solana's CLI, 4.4 or newer | `verify`, `chain`, `serve` | Your PATH, then `~/.local/share/solana/install/active_release/bin`, or the folder in `SOLANA_BIN` |

On Ubuntu, `sudo apt install llvm rsync` brings LLVM. `cargo-build-sbf --install-only --tools-version v1.57`, which comes with Solana's CLI, puts the platform tools in their place.

```sh
npm run amm build
npm run amm test
```

| Command | |
|---|---|
| `npm run amm build` | Writes `plasmamm.so` into `~/.cache/blood-client/amm/build` |
| `npm run amm test` | Six tests of the formulas in Blood, then 21 that build the program and run it in LiteSVM |
| `npm run amm check`, `lint` | Blood's own tools on the source |
| `npm run amm types` | TypeScript on the tests |
| `npm run amm figures` | Builds the program, measures it and writes `amm.json` |
| `npm run amm verify` | Builds the program and compares it with the one on mainnet. Asks our own RPC, or the one in `RPC_URL` |
| `npm run amm chain` | Starts a local chain with the features mainnet has, puts your build on it and goes through all five instructions |
| `npm run amm serve` | The same chain with three pools on it, on port 18899, until you stop it. The site reads it with `BLOOD_RPC_URL=http://127.0.0.1:18899` in `web/.env.local` |

[`amm.sh`](../amm/amm.sh) copies the source to `~/.cache/blood-client` and works there. `BLOOD_CLIENT_WORK` names another folder.

One of the tests makes 2,000 random moves with three users. After each one it checks that exactly the amounts of the formulas have moved and that no share is worth less. Another one makes 1,856 calls with one account swapped for a wrong one, and checks that nobody has lost anything to the caller.

The formulas exist twice, in [`curve.blood`](../amm/curve.blood) and in [`curve.ts`](../web/src/lib/curve.ts) for the site. The tests hold them against each other.

## On mainnet

| Address | `PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm` |
|---|---|
| Since | 28 December 2026, slot 486,746,498 |
| Deployed bytecode | **AMM v1** (`16,496` bytes, built from commit `308533212e6e99e97e2d8a2c579562a3e53063c9`) |
| sha256 (v1) | `2d8fd39d6eb755774ca98180323db0e28d1b66daf12a482078be8734f8de8bb9` |

Current `main` holds **AMM v2** (`17,408` bytes, Knuth Algorithm D `div64` in `amm/wide.blood`, `-41.8%` own CU on swap), which is LiteSVM-verified and pending mainnet program upgrade. Compiling current `main` will not match the deployed v1 mainnet sha256 until the on-chain program is upgraded.

To verify the deployed mainnet v1 binary byte-for-byte (built with version 0.0.23 of Blood, LLVM 21.1.8, and platform tools v1.57):

```sh
blood toolchain install 0.0.23   # version 0.0.23 of Blood goes beside the one you have
git checkout 3085332
BLOOD_TOOLCHAIN=0.0.23 RPC_URL=https://node.bloodclient.app/state/rpc npm run amm verify
```

It ends with `Mainnet holds exactly this program.` if every byte is the same.

The answer holds for the moment you ask. The program is upgradeable: its deploy key can put other code in its place, or close it.

The package is called `plasmamm`, its pools begin with `PLASMAMM` and its address with `PL`, because that was the working name. It stays: another name in the code would be another program.
