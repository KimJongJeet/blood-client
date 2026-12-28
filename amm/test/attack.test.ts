import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey, SystemProgram, TransactionInstruction, type AccountMeta } from "@solana/web3.js";
import {
  HOUSE, TOKEN, TOKEN_2022, accountOf, authorityOf, collect, deposit, makeAccount, swap, withdraw, type Pool,
} from "../../web/src/lib/amm.ts";
import { Refused, World } from "./world.ts";

const sharesOf = (pool: Pick<Pool, "sharesMint">) => ({ mint: pool.sharesMint, program: TOKEN });

/** Two pools over the same three mints, a victim with shares in both, and an attacker with a little of everything. */
function town() {
  const world = new World();
  const [a, b, c] = [world.mint(), world.namedMint(), world.mint(TOKEN_2022, 9)];
  const [victim, attacker] = [world.user(), world.user()];
  for (const who of [victim, attacker]) for (const m of [a, b, c]) world.give(who.publicKey, m, 1_000_000_000_000n);
  const [first, second] = [world.open(a, b), world.open(b, c, 30)];
  world.fill(first, victim, 50_000_000_000n, 20_000_000_000n);
  world.fill(second, victim, 10_000_000_000n, 90_000_000_000n);
  world.fill(first, attacker, 5_000_000n, 2_000_000n);
  world.fill(second, attacker, 1_000_000n, 9_000_000n);
  world.send([makeAccount(attacker.publicKey, HOUSE, a), makeAccount(attacker.publicKey, HOUSE, b), makeAccount(attacker.publicKey, HOUSE, c)], attacker);
  return { world, a, b, c, victim, attacker, first, second };
}

type Town = ReturnType<typeof town>;

/** What is in every account that is not the attacker's, and what the books say. */
function others({ world, a, b, c, victim, first, second }: Town) {
  const pools = [first, second].map((f) => world.pool(f.pool.address));
  return {
    pools,
    victim: [...[a, b, c], sharesOf(first.pool), sharesOf(second.pool)].map((m) => world.amount(accountOf(victim.publicKey, m))),
    vaults: pools.flatMap((p) => [world.amount(p.a.vault), world.amount(p.b.vault)]),
  };
}

/** The attacker may do a swap, a deposit or a withdrawal as anyone may. What must hold after it, whatever was sent. */
function unharmed(before: ReturnType<typeof others>, after: ReturnType<typeof others>, what: string) {
  before.victim.forEach((had, i) => assert.ok(after.victim[i] >= had, `${what}: the victim lost something`));
  after.pools.forEach((now, i) => {
    const old = before.pools[i];
    assert.ok(after.vaults[2 * i] >= now.a.has + now.a.owes && after.vaults[2 * i + 1] >= now.b.has + now.b.owes, `${what}: a vault does not cover the books`);
    // A share is worth the square root of both tokens behind it. Nothing may make it worth less.
    assert.ok(now.a.has * now.b.has * old.shares * old.shares >= old.a.has * old.b.has * now.shares * now.shares, `${what}: a share lost value`);
    assert.deepEqual([now.fee, now.a.mint, now.b.mint, now.a.vault, now.b.vault, now.sharesMint], [old.fee, old.a.mint, old.b.mint, old.a.vault, old.b.vault, old.sharesMint], what);
  });
}

test("no account can stand in for another", { timeout: 90_000 }, () => {
  const place = town();
  const { world, a, b, c, victim, attacker, first, second } = place;
  const me = attacker.publicKey;
  const [p, q] = [first.pool, second.pool];
  const known: Record<string, PublicKey> = {
    "the attacker": me, "the victim": victim.publicKey, "the house": HOUSE, "the program": world.program, "the system": SystemProgram.programId,
    "pool one": p.address, "pool two": q.address, "authority one": authorityOf(p.address, world.program), "authority two": authorityOf(q.address, world.program),
    "vault 1a": p.a.vault, "vault 1b": p.b.vault, "vault 2a": q.a.vault, "vault 2b": q.b.vault,
    "mint a": a.mint, "mint b": b.mint, "mint c": c.mint, "shares one": p.sharesMint, "shares two": q.sharesMint, Token: TOKEN, "Token-2022": TOKEN_2022,
  };
  for (const [name, m] of Object.entries({ a, b, c, "shares one": sharesOf(p), "shares two": sharesOf(q) })) {
    known[`the attacker's ${name}`] = accountOf(me, m);
    known[`the victim's ${name}`] = accountOf(victim.publicKey, m);
  }
  for (const [name, m] of Object.entries({ a, b, c })) known[`the house's ${name}`] = accountOf(HOUSE, m);
  const mine = { ...first, user: me };
  const [sideA, sideB] = [{ ...a, vault: p.a.vault }, { ...b, vault: p.b.vault }];
  const calls: Record<string, TransactionInstruction> = {
    swap: swap({ program: world.program, user: me, pool: p.address, from: sideA, to: sideB }, 1_000_000n, 0n),
    back: swap({ program: world.program, user: me, pool: p.address, from: sideB, to: sideA }, 1_000_000n, 0n),
    deposit: deposit(mine, 1_000_000n, 1_000_000n, 0n),
    withdraw: withdraw(mine, 10_000n, 0n, 0n),
    collect: collect(world.program, world.pool(p.address), a, b),
  };
  let [tried, passed] = [0, 0];
  for (const [name, call] of Object.entries(calls)) {
    for (let i = 0; i < call.keys.length; i++) {
      for (const [other, pubkey] of Object.entries(known)) {
        if (pubkey.equals(call.keys[i].pubkey)) continue;
        const keys: AccountMeta[] = call.keys.map((k, j) => (j === i ? { ...k, pubkey, isSigner: k.isSigner && pubkey.equals(me) } : k));
        const before = others(place);
        tried++;
        try {
          world.send([new TransactionInstruction({ programId: world.program, keys, data: call.data })], attacker);
          passed++;
        } catch (e) {
          if (!(e instanceof Refused)) throw e;
          continue;
        }
        unharmed(before, others(place), `${name} with ${other} as account ${i}`);
      }
    }
  }
  assert.ok(tried > 1_500, `${tried} tried`);
  console.log(`  ${tried} exchanged accounts, ${passed} harmless ones went through`);
});

test("compute units", () => {
  const world = new World();
  const [a, b] = [world.mint(), world.namedMint()];
  const user = world.user();
  for (const m of [a, b]) world.give(user.publicKey, m, 10n ** 15n);
  const of = world.open(a, b);
  const first = world.fill(of, user, 10n ** 12n, 10n ** 13n);
  const mine = { ...of, user: user.publicKey };
  const [x, y] = [{ ...a, vault: of.pool.a.vault }, { ...b, vault: of.pool.b.vault }];
  const used = {
    "first deposit and share account": first,
    deposit: world.send([deposit(mine, 10n ** 9n, 10n ** 10n, 0n)], user),
    swap: world.send([swap({ program: world.program, user: user.publicKey, pool: of.pool.address, from: x, to: y }, 10n ** 8n, 0n)], user),
    withdraw: world.send([withdraw(mine, 10n ** 8n, 0n, 0n)], user),
  };
  console.log("  compute units:", used);
  for (const units of Object.values(used)) assert.ok(units < 100_000);
});
