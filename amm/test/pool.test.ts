import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ExtensionType, createApproveInstruction, createInitializeDefaultAccountStateInstruction, createInitializeInterestBearingMintInstruction,
  createInitializeMintCloseAuthorityInstruction, createInitializeNonTransferableMintInstruction, createInitializePermanentDelegateInstruction,
  createInitializeTransferFeeConfigInstruction, createInitializeTransferHookInstruction, AccountState,
} from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import {
  HOUSE, LOCKED, SOL, TOKEN, TOKEN_2022, accountOf, authorityOf, collect, deposit, makeAccount, openPool, root, stake, swap, trade, unwrap,
  withdraw, worth, wrap, type Filling, type MintOf, type Opening, type Pool, type Swapping,
} from "../../web/src/lib/amm.ts";
import { AuthorityType, Refused, World, createSetAuthorityInstruction, type TestMint } from "./world.ts";

const refuses = (code: number | null, run: () => unknown, what?: string) =>
  assert.throws(run, (e) => {
    assert.ok(e instanceof Refused, String(e));
    if (code !== null) assert.equal(e.code, code, `${what ?? ""} ${e.message}`);
    return true;
  }, what);

const swapping = (of: Filling & { pool: Pool }, user: PublicKey, forth = true): Swapping => {
  const [a, b] = [{ ...of.a, vault: of.pool.a.vault }, { ...of.b, vault: of.pool.b.vault }];
  return { program: of.program, user, pool: of.pool.address, from: forth ? a : b, to: forth ? b : a };
};

/** A pool with 1,000 A and 4,000 B in it, and somebody with a million of both. */
function filled(world: World, fee = 100, a: TestMint = world.mint(), b: TestMint = world.namedMint()) {
  const user = world.user();
  for (const m of [a, b]) world.give(user.publicKey, m, 1_000_000_000_000n);
  const of = world.open(a, b, fee);
  world.fill(of, user, 1_000_000_000n, 4_000_000_000n);
  return { of, user, a, b };
}

/** The books of a pool never say more than its vaults hold. */
function solvent(world: World, at: PublicKey) {
  const pool = world.pool(at);
  assert.ok(world.amount(pool.a.vault) >= pool.a.has + pool.a.owes, "vault A holds too little");
  assert.ok(world.amount(pool.b.vault) >= pool.b.has + pool.b.owes, "vault B holds too little");
  return pool;
}

test("a pool opens empty, once, with the fee it was given", () => {
  const world = new World();
  const of = world.open(world.mint(), world.namedMint(), 25);
  assert.equal(of.pool.fee, 25);
  assert.deepEqual([of.pool.shares, of.pool.a.has, of.pool.b.has, of.pool.a.owes, of.pool.b.owes], [0n, 0n, 0n, 0n, 0n]);
  assert.ok(of.pool.a.vault.equals(accountOf(authorityOf(of.pool.address, world.program), of.a)));
  refuses(10, () => world.send([swap(swapping(of, world.bank.publicKey), 1_000n, 0n)], world.bank), "an empty pool sells nothing");
});

test("opening refuses what a pool must not trust", async (t) => {
  const world = new World();
  const [good, other] = [world.mint(), world.namedMint()];
  const opening = (a: MintOf, b: MintOf, change: (keys: { pubkey: PublicKey }[], o: Opening) => TransactionInstruction[] | void = () => {}, fee = 100, pool = Keypair.generate()) => {
    const shares = Keypair.generate();
    const o: Opening = { program: world.program, payer: world.bank.publicKey, pool: pool.publicKey, sharesMint: shares.publicKey, a, b, fee, rent: { pool: world.rent(216), mint: world.rent(82) } };
    const steps = openPool(o);
    const before = change(steps.at(-1)!.keys, o) ?? [];
    return () => world.send([...steps.slice(0, -1), ...before, steps.at(-1)!], world.bank, pool, shares);
  };
  await t.test("a fee of nothing or of more than 10%", () => {
    refuses(8, opening(good, other, undefined, 0));
    refuses(8, opening(good, other, undefined, 1_001));
    opening(good, other, undefined, 1)();
    opening(good, other, undefined, 1_000)();
  });
  await t.test("one mint twice", () => refuses(5, opening(good, good)));
  await t.test("mints whose owner keeps a hand on them", () => {
    const bank = world.bank.publicKey;
    const kinds: [string, ExtensionType, (mint: PublicKey) => TransactionInstruction][] = [
      ["a fee on transfers", ExtensionType.TransferFeeConfig, (m) => createInitializeTransferFeeConfigInstruction(m, bank, bank, 0, 0n, TOKEN_2022)],
      ["a hook", ExtensionType.TransferHook, (m) => createInitializeTransferHookInstruction(m, bank, PublicKey.default, TOKEN_2022)],
      ["a permanent delegate", ExtensionType.PermanentDelegate, (m) => createInitializePermanentDelegateInstruction(m, bank, TOKEN_2022)],
      ["a mint that closes", ExtensionType.MintCloseAuthority, (m) => createInitializeMintCloseAuthorityInstruction(m, bank, TOKEN_2022)],
      ["accounts that start frozen", ExtensionType.DefaultAccountState, (m) => createInitializeDefaultAccountStateInstruction(m, AccountState.Initialized, TOKEN_2022)],
      ["no transfers", ExtensionType.NonTransferable, (m) => createInitializeNonTransferableMintInstruction(m, TOKEN_2022)],
      ["interest", ExtensionType.InterestBearingConfig, (m) => createInitializeInterestBearingMintInstruction(m, bank, 100, TOKEN_2022)],
    ];
    for (const [name, extension, prepare] of kinds) {
      const bad = world.mint(TOKEN_2022, 6, [extension], (m) => [prepare(m)]);
      refuses(5, opening(bad, good), name);
      refuses(5, opening(good, bad), name);
    }
    opening(world.mint(TOKEN_2022), good)();
  });
  await t.test("things that are not mints", () => {
    refuses(5, opening(good, other, (keys) => void (keys[2].pubkey = world.account(good, world.bank.publicKey))));
    refuses(5, opening(good, other, (keys) => void (keys[3].pubkey = world.bank.publicKey)));
  });
  await t.test("vaults that answer to somebody else", () => {
    refuses(6, opening(good, other, (keys) => void (keys[4].pubkey = world.account(good, world.bank.publicKey))), "of another owner");
    refuses(6, opening(good, other, (keys, o) => void (keys[4].pubkey = world.account(world.mint(), authorityOf(o.pool, world.program)))), "of another mint");
    refuses(6, opening(good, other, (keys) => void ([keys[4].pubkey, keys[5].pubkey] = [keys[5].pubkey, keys[4].pubkey])), "the wrong way round");
    refuses(6, opening(good, other, (keys, o) => {
      const vault = world.account(good, world.bank.publicKey);
      keys[4].pubkey = vault;
      const [me, authority] = [world.bank.publicKey, authorityOf(o.pool, world.program)];
      return [
        createSetAuthorityInstruction(vault, me, AuthorityType.CloseAccount, me),
        createSetAuthorityInstruction(vault, me, AuthorityType.AccountOwner, authority),
      ];
    }), "that somebody can close");
  });
  await t.test("shares that somebody else can print", () => {
    const [mine] = [world.mint()];
    refuses(7, opening(good, other, (keys) => void (keys[6].pubkey = mine.mint)), "a mint of somebody else");
    refuses(7, opening(good, other, (keys) => void (keys[6].pubkey = good.mint)), "the pool's own token");
  });
  await t.test("a foreign authority, a used pool, a missing signature", () => {
    refuses(9, opening(good, other, (keys) => void (keys[1].pubkey = Keypair.generate().publicKey)));
    refuses(4, opening(good, other, (keys) => void (keys[0].pubkey = world.bank.publicKey)));
    const pool = Keypair.generate();
    world.open(good, other, 100, pool);
    const again = openPool({ program: world.program, payer: world.bank.publicKey, pool: pool.publicKey, sharesMint: pool.publicKey, a: other, b: good, fee: 1, rent: { pool: 0, mint: 0 } }).at(-1)!;
    refuses(4, () => world.send([again], world.bank, pool), "a pool that is open");
    again.keys[0].isSigner = false;
    refuses(3, () => world.send([again], world.bank));
  });
});

test("the first deposit sets the price, the next ones keep it", () => {
  const world = new World();
  const { of, user } = filled(world);
  const shares = root(1_000_000_000n * 4_000_000_000n);
  assert.equal(of.pool.shares, 0n);
  let pool = solvent(world, of.pool.address);
  assert.deepEqual([pool.a.has, pool.b.has, pool.shares], [1_000_000_000n, 4_000_000_000n, shares]);
  const mine = accountOf(user.publicKey, { mint: pool.sharesMint, program: TOKEN });
  assert.equal(world.amount(mine), shares - LOCKED);

  const second = world.user();
  for (const m of [of.a, of.b]) world.give(second.publicKey, m, 1_000_000_000n);
  const want = stake(777n, 1_000_000_000n, pool)!;
  refuses(11, () => world.fill(of, second, 777n, 1_000_000_000n, want.shares + 1n), "fewer shares than asked for");
  world.fill(of, second, 777n, 1_000_000_000n, want.shares);
  pool = solvent(world, of.pool.address);
  assert.deepEqual([pool.a.has, pool.b.has, pool.shares], [1_000_000_000n + want.a, 4_000_000_000n + want.b, shares + want.shares]);
  assert.equal(world.amount(accountOf(second.publicKey, { mint: pool.sharesMint, program: TOKEN })), want.shares);
  assert.ok(want.a <= 777n && want.b <= 3_108n);
});

test("a first deposit worth no more than the locked shares is refused", () => {
  const world = new World();
  const of = world.open(world.mint(), world.mint());
  const user = world.user();
  for (const m of [of.a, of.b]) world.give(user.publicKey, m, 1_000_000n);
  refuses(11, () => world.fill(of, user, 1_000n, 1_000n));
  refuses(11, () => world.fill(of, user, 0n, 1_000_000n));
  world.fill(of, user, 1_001n, 1_001n);
  assert.equal(world.amount(accountOf(user.publicKey, { mint: of.pool.sharesMint, program: TOKEN })), 1n);
});

test("a swap pays what the formula says, both ways", () => {
  const world = new World();
  const { of, user } = filled(world);
  for (const forth of [true, false, false, true]) {
    const before = solvent(world, of.pool.address);
    const [from, to] = forth ? [before.a, before.b] : [before.b, before.a];
    const [mintIn, mintOut] = forth ? [of.a, of.b] : [of.b, of.a];
    const amount = 123_456_789n;
    const want = trade(amount, from.has, to.has, before.fee)!;
    const [paid, got] = [world.amount(accountOf(user.publicKey, mintIn)), world.amount(accountOf(user.publicKey, mintOut))];
    refuses(11, () => world.send([swap(swapping(of, user.publicKey, forth), amount, want.out + 1n)], user), "more than the pool pays");
    world.send([swap(swapping(of, user.publicKey, forth), amount, want.out)], user);
    assert.equal(world.amount(accountOf(user.publicKey, mintIn)), paid - amount);
    assert.equal(world.amount(accountOf(user.publicKey, mintOut)), got + want.out);
    const after = solvent(world, of.pool.address);
    const [now, then] = forth ? [after.a, after.b] : [after.b, after.a];
    assert.equal(want.fee, (amount * 100n + 9_999n) / 10_000n);
    assert.equal(now.owes - from.owes, want.fee / 4n);
    assert.equal(now.has, from.has + amount - want.fee / 4n);
    assert.equal(then.has, to.has - want.out);
    assert.ok(after.a.has * after.b.has > before.a.has * before.b.has);
  }
  refuses(10, () => world.send([swap(swapping(of, user.publicKey), 0n, 0n)], user));
  refuses(10, () => world.send([swap(swapping(of, user.publicKey), 1n, 0n)], user), "all of it would be the fee");
  refuses(null, () => world.send([swap(swapping(of, user.publicKey), 10n ** 13n, 0n)], user), "more than the user has");
  refuses(null, () => world.send([swap(swapping(of, user.publicKey), (1n << 64n) - 1n, 0n)], user), "more than there can be");
});

test("shares are worth their part, and never more", () => {
  const world = new World();
  const { of, user } = filled(world);
  const mine = accountOf(user.publicKey, { mint: of.pool.sharesMint, program: TOKEN });
  const take = (shares: bigint, a = 0n, b = 0n, who = user) => world.send([withdraw({ ...of, user: who.publicKey }, shares, a, b)], who);
  const pool = world.pool(of.pool.address);
  const half = world.amount(mine) / 2n;
  const want = worth(half, pool);
  refuses(11, () => take(half, want.a + 1n, 0n));
  refuses(11, () => take(half, 0n, want.b + 1n));
  refuses(10, () => take(0n));
  refuses(12, () => take(pool.shares), "the locked shares as well");
  const before = [of.a, of.b].map((m) => world.amount(accountOf(user.publicKey, m)));
  take(half, want.a, want.b);
  assert.deepEqual([of.a, of.b].map((m) => world.amount(accountOf(user.publicKey, m))), [before[0] + want.a, before[1] + want.b]);
  const thief = world.user();
  for (const m of [of.a, of.b]) world.give(thief.publicKey, m, 1n);
  world.send([makeAccount(thief.publicKey, thief.publicKey, { mint: of.pool.sharesMint, program: TOKEN })], thief);
  refuses(null, () => take(1n, 0n, 0n, thief), "shares the thief does not have");
  const steal = withdraw({ ...of, user: thief.publicKey }, 1_000n, 0n, 0n);
  steal.keys[5].pubkey = mine;
  refuses(null, () => world.send([steal], thief), "shares of somebody else");
  take(world.amount(mine));
  const left = solvent(world, of.pool.address);
  assert.equal(left.shares, LOCKED);
  assert.ok(left.a.has > 0n && left.b.has > 0n);
  // The pool lives on: whoever comes next finds the old price.
  world.fill(of, user, 1_000_000_000n, 1_000_000_000n);
  solvent(world, of.pool.address);
});

test("tokens dropped into a vault change no price", () => {
  const world = new World();
  const { of, user, a } = filled(world);
  const before = world.pool(of.pool.address);
  world.drop(user, a, before.a.vault, 500_000_000_000n);
  assert.deepEqual(world.pool(of.pool.address), before);
  const want = trade(1_000_000n, before.a.has, before.b.has, before.fee)!;
  world.send([swap(swapping(of, user.publicKey), 1_000_000n, want.out)], user);
  solvent(world, of.pool.address);
});

test("the house gets its part, and only the house", () => {
  const world = new World();
  const { of, user, a, b } = filled(world);
  const anybody = world.user();
  world.send([makeAccount(anybody.publicKey, HOUSE, a), makeAccount(anybody.publicKey, HOUSE, b)], anybody);
  world.send([collect(world.program, of.pool, a, b)], anybody);
  assert.equal(world.amount(accountOf(HOUSE, a)), 0n);
  world.send([swap(swapping(of, user.publicKey), 100_000_000n, 0n), swap(swapping(of, user.publicKey, false), 50_000_000n, 0n)], user);
  const pool = world.pool(of.pool.address);
  assert.deepEqual([pool.a.owes, pool.b.owes], [250_000n, 125_000n]);
  const theft = collect(world.program, of.pool, a, b);
  theft.keys[2].pubkey = accountOf(user.publicKey, a);
  refuses(9, () => world.send([theft], user));
  const other = collect(world.program, of.pool, a, b);
  other.keys[3].pubkey = accountOf(user.publicKey, b);
  refuses(9, () => world.send([other], user));
  world.send([collect(world.program, of.pool, a, b)], anybody);
  assert.deepEqual([world.amount(accountOf(HOUSE, a)), world.amount(accountOf(HOUSE, b))], [250_000n, 125_000n]);
  const after = solvent(world, of.pool.address);
  assert.deepEqual([after.a.owes, after.b.owes, after.a.has, after.b.has], [0n, 0n, pool.a.has, pool.b.has]);
});

test("SOL goes in and out in one transaction", () => {
  const world = new World();
  const coin = world.namedMint();
  const user = world.user(100);
  world.give(user.publicKey, coin, 10n ** 15n);
  const of = world.open(SOL, coin);
  const shares = makeAccount(user.publicKey, user.publicKey, { mint: of.pool.sharesMint, program: TOKEN });
  world.send([...wrap(user.publicKey, 10_000_000_000n), shares, deposit({ ...of, user: user.publicKey }, 10_000_000_000n, 10n ** 14n, 0n), unwrap(user.publicKey)], user);
  const pool = solvent(world, of.pool.address);
  const want = trade(1_000_000_000n, pool.a.has, pool.b.has, pool.fee)!;
  world.send([...wrap(user.publicKey, 1_000_000_000n), swap(swapping(of, user.publicKey), 1_000_000_000n, want.out), unwrap(user.publicKey)], user);
  assert.equal(world.data(accountOf(user.publicKey, SOL)), null);
  solvent(world, of.pool.address);
});

test("a pool of another program, a copy of a pool, or no pool at all", () => {
  const world = new World();
  const { of, user } = filled(world);
  const data = world.data(of.pool.address)!;
  const fake = Keypair.generate().publicKey;
  world.svm.setAccount({ address: fake.toBase58(), data, executable: false, lamports: 10n ** 9n, programAddress: SystemProgram.programId.toBase58(), space: 216n } as never);
  for (const address of [fake, user.publicKey, of.pool.a.vault]) {
    refuses(4, () => world.send([swap({ ...swapping(of, user.publicKey), pool: address }, 1_000n, 0n)], user));
  }
});

test("what is not an instruction is refused", () => {
  const world = new World();
  const { of, user } = filled(world);
  const good = swap(swapping(of, user.publicKey), 1_000n, 0n);
  const send = (data: Uint8Array, keys = good.keys) => world.send([new TransactionInstruction({ programId: world.program, keys, data: Buffer.from(data) })], user);
  for (const data of [[], [5], [255], [3], [...good.data, 0], [...good.data.subarray(0, 16)], [4, 0], [0, 100]]) refuses(1, () => send(Uint8Array.from(data)));
  for (let n = 0; n < good.keys.length - 2; n++) refuses(null, () => send(good.data, good.keys.slice(0, n)), `${n} accounts`);
  const unsigned = good.keys.map((k, i) => (i === 2 ? { ...k, pubkey: world.bank.publicKey, isSigner: false } : k));
  refuses(3, () => send(good.data, unsigned));
});
