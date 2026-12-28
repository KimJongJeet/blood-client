import assert from "node:assert/strict";
import { test } from "node:test";
import type { TransactionInstruction } from "@solana/web3.js";
import { TOKEN, accountOf, collect, deposit, makeAccount, stake, swap, trade, withdraw, worth, type Filling, type Pool } from "../../web/src/lib/amm.ts";
import { Refused, World, type TestMint } from "./world.ts";

/** A stream of numbers that is the same every time. */
function dice(seed: number) {
  let x = BigInt(seed) * 0x9e3779b97f4a7c15n + 1n;
  const next = () => {
    x ^= (x << 13n) & 0xffffffffffffffffn;
    x ^= x >> 7n;
    x ^= (x << 17n) & 0xffffffffffffffffn;
    return x;
  };
  return { below: (n: bigint) => next() % n, pick: <T>(from: T[]): T => from[Number(next() % BigInt(from.length))], size: () => next() % (1n << (next() % 40n + 1n)) + 1n };
}

const sharesOf = (pool: Pick<Pool, "sharesMint">) => ({ mint: pool.sharesMint, program: TOKEN });

test("two thousand random moves of three users keep the books", { timeout: 90_000 }, () => {
  for (const seed of [1, 2]) {
    const { below, pick, size } = dice(seed);
    const world = new World();
    const mints: [TestMint, TestMint] = [world.mint(TOKEN, 9), world.namedMint()];
    const users = [world.user(1_000), world.user(1_000), world.user(1_000)];
    for (const user of users) for (const m of mints) world.give(user.publicKey, m, 1n << 50n);
    const fee = Number(below(1_000n)) + 1;
    const of: Filling & { pool: Pool } = world.open(...mints, fee);
    world.fill(of, users[0], size() + 5_000n, size() + 5_000n);
    for (const user of users) world.send([makeAccount(user.publicKey, user.publicKey, sharesOf(of.pool))], user);
    const counts: Record<string, number> = {};
    for (let i = 0; i < 1_000; i++) {
      const user = pick(users);
      const pool = world.pool(of.pool.address);
      const mine = { ...of, user: user.publicKey };
      const have = [of.a, of.b, sharesOf(pool)].map((m) => world.amount(accountOf(user.publicKey, m)));
      const move = pick(["swap", "swap", "swap", "back", "back", "back", "deposit", "withdraw", "collect"]);
      let call: TransactionInstruction;
      let want: [bigint, bigint, bigint] | null = null;
      if (move === "swap" || move === "back") {
        const forth = move === "swap";
        const [from, to] = forth ? [pool.a, pool.b] : [pool.b, pool.a];
        const amount = size();
        const [x, y] = [{ ...of.a, vault: pool.a.vault }, { ...of.b, vault: pool.b.vault }];
        call = swap({ program: world.program, user: user.publicKey, pool: pool.address, from: forth ? x : y, to: forth ? y : x }, amount, 0n);
        const done = trade(amount, from.has, to.has, pool.fee);
        if (done) want = forth ? [-amount, done.out, 0n] : [done.out, -amount, 0n];
      } else if (move === "deposit") {
        const [mostA, mostB] = [size(), size()];
        call = deposit(mine, mostA, mostB, 0n);
        const done = stake(mostA, mostB, pool);
        if (done) want = [-done.a, -done.b, done.shares];
      } else if (move === "withdraw") {
        const shares = have[2] === 0n ? 1n : below(have[2]) + 1n;
        call = withdraw(mine, shares, 0n, 0n);
        const done = worth(shares, pool);
        if (have[2] >= shares) want = [done.a, done.b, -shares];
      } else {
        call = collect(world.program, pool, of.a, of.b);
        if (pool.a.owes === 0n && pool.b.owes === 0n) want = [0n, 0n, 0n];
      }
      if (want && (have[0] + want[0] < 0n || have[1] + want[1] < 0n)) want = null;
      try {
        world.send([call], user);
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        assert.equal(want, null, `${move} should have gone through: ${e.message}`);
        counts.refused = (counts.refused ?? 0) + 1;
        continue;
      }
      assert.ok(want, `${move} should have been refused`);
      counts[move] = (counts[move] ?? 0) + 1;
      const now = [of.a, of.b, sharesOf(pool)].map((m) => world.amount(accountOf(user.publicKey, m)));
      assert.deepEqual(now, have.map((h, j) => h + want[j]), `${move} moved other amounts than the formula`);
      const after = world.pool(of.pool.address);
      assert.equal(world.amount(after.a.vault), after.a.has + after.a.owes);
      assert.equal(world.amount(after.b.vault), after.b.has + after.b.owes);
      assert.ok(after.a.has * after.b.has * pool.shares ** 2n >= pool.a.has * pool.b.has * after.shares ** 2n, `${move} made a share worth less`);
    }
    console.log(`  fee ${fee / 100}%:`, counts);
  }
});
