// The programs on the shelf of the studio. Each runs as it stands, with what matters at its top. The black ones have one
// line changed that would cost somebody money, and Blood does not build them.

export type Vial = {
  id: string;
  name: string;
  source: string;
  /** What the account that it may write to holds before it runs, and what it is called with. */
  inputs: { state: string; data: string };
  /** What is wrong with the black one, and what stands in it in place of the good lines. */
  black?: { name: string; good: string; bad: string };
};

/** The program with its fault in it. */
export const spoiled = ({ source, black }: Vial) => (black ? source.replace(black.good, () => black.bad) : source);

const LOG = `priv extern service Solana {
    fn log_64(
        a: u64, b: u64, c: u64, d: u64, e: u64
    ) = "sol_log_64_"
}
`;

const MEMORY = `@inline(always)
priv fn load(at: u64) -> u64 needs { std.Unsafe } {
    std.ffi.Ptr.from_raw<u64>(at).read()
}

@inline(always)
priv fn store(at: u64, to: u64) needs { std.Unsafe } {
    std.ffi.MutPtr.from_raw<u64>(at).write(to)
}
`;

const MAIN = `pub fn main() {
    if std.perf.now_ns() == 0 { let _ = entrypoint(0) }
}
`;

/** Numbers as an account holds them: eight bytes each, the smallest first, and zeros up to its 64 bytes. */
const bytes = (...numbers: bigint[]) => numbers.map((n) => Array.from({ length: 8 }, (_, i) => ((n >> BigInt(8 * i)) & 255n).toString(16).padStart(2, "0")).join("")).join("");
const account = (...numbers: bigint[]) => bytes(...numbers).padEnd(128, "0");

export const VIALS: readonly Vial[] = [
  {
    id: "loan",
    name: "Loan",
    inputs: { state: account(1_000_000_000n), data: "" },
    black: {
      name: "Loan that is never paid back",
      good: "    let receipt = borrow(vault, borrowed)?\n    let in_vault = repay(move receipt, paid_back)?\n",
      bad: "    // The thief never pays it back.\n    let receipt = borrow(vault, borrowed)?\n    let in_vault = load(vault)\n",
    },
    source: `/// Borrows half a SOL and pays it back at once.
/// Without the repay line Blood does not build it.
namespace studio

priv fn flash_loan(vault: u64)
    needs { std.Unsafe, Solana } fails { Fault } {
    let borrowed: u64 = 500_000_000
    let paid_back: u64 = 501_200_000
    let receipt = borrow(vault, borrowed)?
    let in_vault = repay(move receipt, paid_back)?
    Solana.log_64(borrowed, paid_back, in_vault, 0, 0)
}

/// A debt. It has to be handed back exactly once.
pub linear struct Receipt {
    priv vault: u64
    priv owed: u64
}

@derive(Copy, Eq)
pub enum Fault { NotEnough, Underpaid }

@overflow(wrap)
priv fn borrow(vault: u64, amount: u64) -> Receipt
    needs { std.Unsafe } fails { Fault } {
    let balance = load(vault)
    if amount > balance { fail .NotEnough }
    store(vault, balance - amount)
    Receipt { vault, owed: amount + amount / 1_000 }
}

@overflow(wrap)
priv fn repay(move receipt: Receipt, paid: u64) -> u64
    needs { std.Unsafe } fails { Fault } {
    let Receipt { vault, owed } = move receipt
    if paid < owed { fail .Underpaid }
    let balance = load(vault) + paid
    store(vault, balance)
    balance
}

@export("entrypoint")
pub fn entrypoint(input: u64) -> u64 {
    provide { std.Unsafe, Solana } {
        if load(input) < 2 { return 1 }
        try { flash_loan(input + 10_432)? } catch {
            Fault.NotEnough => return 2
            Fault.Underpaid => return 3
        }
        0
    }
}

${LOG}
${MEMORY}
${MAIN}`,
  },
  {
    id: "vault",
    name: "Vault",
    inputs: { state: account(2_500_000_000n), data: "" },
    black: {
      name: "Vault without its owner",
      good: "    let proof = studio.auth.signed_by(owner)?\n",
      bad: "    // The thief forges the proof.\n    let proof = studio.auth.Proof { owner }\n",
    },
    source: `/// A vault that pays out only when its owner has signed.
/// Nobody but signed_by can make the proof for that.
namespace studio

priv fn open(owner: u64, vault: u64)
    needs { std.Unsafe, Solana }
    fails { studio.auth.Fault, Fault } {
    let paid_out: u64 = 250_000_000
    let proof = studio.auth.signed_by(owner)?
    let left = pay_out(proof, vault, paid_out)?
    Solana.log_64(paid_out, left, 0, 0, 0)
}

@derive(Copy, Eq)
pub enum Fault { NotEnough }

@overflow(wrap)
priv fn pay_out(
    _proof: studio.auth.Proof, vault: u64, amount: u64
) -> u64 needs { std.Unsafe } fails { Fault } {
    let balance = load(vault)
    if amount > balance { fail .NotEnough }
    store(vault, balance - amount)
    balance - amount
}

@export("entrypoint")
pub fn entrypoint(input: u64) -> u64 {
    provide { std.Unsafe, Solana } {
        if load(input) < 2 { return 1 }
        try { open(input + 8, input + 10_432)? } catch {
            studio.auth.Fault.NotSigned => return 2
            Fault.NotEnough => return 3
        }
        0
    }
}

${LOG}
${MEMORY}
${MAIN}
namespace studio.auth

/// The owner has signed. Only this namespace says so.
@derive(Copy)
pub struct Proof { priv owner: u64 }

@derive(Copy, Eq)
pub enum Fault { NotSigned }

@overflow(wrap)
pub fn signed_by(owner: u64) -> Proof
    needs { std.Unsafe } fails { Fault } {
    let mark = std.ffi.Ptr.from_raw<u8>(owner + 1)
    if mark.read() == 0 { fail .NotSigned }
    Proof { owner }
}
`,
  },
  {
    id: "yield",
    name: "Yield",
    inputs: { state: account(4_000_000_000n), data: "" },
    black: {
      name: "Yield that reads a clock",
      good: "    let interest = balance * 50 / 10_000\n",
      bad: "    // Looks at a clock that nobody gave it.\n    let interest = balance * std.sys.Clock.now()\n",
    },
    source: `/// Pays half a percent on what lies in an account.
/// It may touch the ledger and nothing else.
namespace studio

@overflow(wrap)
priv fn pay_interest(account: u64)
    needs { Ledger, Solana } {
    let balance = Ledger.read(account)
    let interest = balance * 50 / 10_000
    let new_balance = balance + interest
    Ledger.write(account, new_balance)
    Solana.log_64(interest, new_balance, 0, 0, 0)
}

pub service Ledger {
    fn read(at: u64) -> u64
    fn write(at: u64, to: u64)
}

/// The accounts on Solana.
pub layer Ledger.Live: Ledger needs { std.Unsafe } {
    fn read(at: u64) -> u64 { load(at) }
    fn write(at: u64, to: u64) { store(at, to) }
}

/// For tests: every account holds 4 SOL.
pub layer Ledger.Mock: Ledger {
    fn read(_at: u64) -> u64 { 4_000_000_000 }
    fn write(_at: u64, _to: u64) {}
}

@export("entrypoint")
pub fn entrypoint(input: u64) -> u64 {
    provide { std.Unsafe } {
        provide { Solana, Ledger.Live } {
            if Ledger.read(input) < 2 { return 1 }
            pay_interest(input + 10_432)
            0
        }
    }
}

${LOG}
${MEMORY}
${MAIN}`,
  },
  {
    id: "quote",
    name: "Quote",
    inputs: { state: account(185_000_000n, 185_222_000n, 41n), data: bytes(185_200_000n) },
    black: {
      name: "Quote with a spread of 25 percent",
      good: "        let ask = ask_of(bid, 12)\n",
      bad: "        // A spread of 25 percent.\n        let ask = ask_of(bid, 2_500)\n",
    },
    source: `/// A market maker writes its new price: bid and ask.
/// A spread of more than 5 percent does not build.
namespace studio

@inline(always)
@overflow(wrap)
priv fn ask_of(bid: u64, spread: u64) -> u64
    requires spread <= 500 {
    bid + bid * spread / 10_000
}

@export("entrypoint")
@overflow(wrap)
pub fn entrypoint(input: u64) -> u64 {
    provide { std.Unsafe } {
        if load(input) < 2 { return 1 }
        if !has_signed(input + 8) { return 2 }
        let price = input + 10_432
        let bid = load(input + 20_752)
        let ask = ask_of(bid, 12)
        store(price, bid)
        store(price + 8, ask)
        store(price + 16, load(price + 16) + 1)
        0
    }
}

@inline(always)
priv fn has_signed(who: u64) -> bool
    needs { std.Unsafe } {
    std.ffi.Ptr.from_raw<u8>(who + 1).read() != 0
}

${MEMORY}
${MAIN}`,
  },
  {
    id: "swap",
    name: "Swap",
    inputs: { state: account(10_000_000_000n, 1_850_000_000n), data: bytes(1_000_000_000n, 160_000_000n) },
    black: {
      name: "Swap with a fee of 120 percent",
      good: "    let fee = fee_of(paid, 30)\n",
      bad: "    // A fee of 120 percent.\n    let fee = fee_of(paid, 12_000)\n",
    },
    source: `/// A swap in a pool, along the curve x * y = k.
/// A fee of more than 10 percent does not build.
namespace studio

@overflow(wrap)
priv fn swap(pool: u64, paid: u64, least: u64) -> u64
    needs { std.Unsafe, Solana } {
    let x = load(pool)
    let y = load(pool + 8)
    let fee = fee_of(paid, 30)
    let new_x = x + paid - fee
    let product = multiply(y, paid - fee)
    if paid == 0 || product.high >= new_x { return 2 }
    let received = product.divide(new_x)
    if received < least || received >= y { return 3 }
    store(pool, x + paid)
    store(pool + 8, y - received)
    Solana.log_64(paid, received, fee, 0, 0)
    0
}

@inline(always)
@overflow(wrap)
priv fn fee_of(amount: u64, fee: u64) -> u64
    requires fee <= 1_000 {
    (amount * fee + 9_999) / 10_000
}

@export("entrypoint")
@overflow(wrap)
pub fn entrypoint(input: u64) -> u64 {
    provide { std.Unsafe, Solana } {
        if load(input) < 2 { return 1 }
        let paid = load(input + 20_752)
        let least = load(input + 20_760)
        swap(input + 10_432, paid, least)
    }
}

/// A number of 128 bits, in two halves.
@derive(Copy, Eq)
pub struct Wide { high: u64, low: u64 }

priv const HALF: u64 = 0xffff_ffff

@overflow(wrap)
priv fn multiply(a: u64, b: u64) -> Wide {
    let (a1, a0) = (a >> 32, a & HALF)
    let (b1, b0) = (b >> 32, b & HALF)
    let low = a0 * b0
    let middle = a1 * b0 + (low >> 32)
    let cross = a0 * b1 + (middle & HALF)
    let high = a1 * b1 + (middle >> 32) + (cross >> 32)
    Wide { high, low: (cross << 32) | (low & HALF) }
}

@overflow(wrap)
priv fn Wide.divide(n: Wide, by: u64) -> u64
    requires n.high < by {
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

${LOG}
${MEMORY}
${MAIN}`,
  },
  {
    id: "counter",
    name: "Counter",
    inputs: { state: account(41n), data: "" },
    source: `/// The smallest one: a number that grows by one.
/// Change what it adds and run it again.
namespace studio

@export("entrypoint")
@overflow(wrap)
pub fn entrypoint(input: u64) -> u64 {
    provide { std.Unsafe, Solana } {
        if load(input) < 2 { return 1 }
        let counter = input + 10_432
        let number = load(counter) + 1
        store(counter, number)
        Solana.log_64(number, 0, 0, 0, 0)
        0
    }
}

${LOG}
${MEMORY}
${MAIN}`,
  },
];
