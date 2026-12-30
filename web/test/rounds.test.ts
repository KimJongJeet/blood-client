import assert from "node:assert/strict";
import { test } from "node:test";
import { type Rounds, readRounds, roundsTab } from "../src/lib/rounds-read.ts";
import { mute, site } from "./site.ts";

const [MINT, WALLET] = ["SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump", "PLaT9j1G4fh8iKeeevYCtmSy6yt1ZTdRCmDgjd9QAeE"];
const signed = (n: number) => String.fromCharCode(65 + (n % 8)).repeat(80) + "12345"[n % 5].repeat(8);
const AT = Date.UTC(2026, 11, 30, 20);
const burned = (more: object = {}) => ({ mint: MINT, at: AT, live: true, fees: "burn", wallet: WALLET, gathered: { sol: 0.62, of: 1 }, burn: { mint: MINT, name: "Blood Client", symbol: "BLOOD", burned: 12_430_000.5, share: 1.243, sol: 18.42 }, paid: null, rounds: [{ at: AT, sol: 1.02, amount: 1_240_000, holders: 0, signatures: [signed(1)] }], ...more });
const paid = (more: object = {}) => ({ ...burned(), fees: "holders", burn: null, paid: { sol: 18.42, holders: 1204 }, rounds: [{ at: AT, sol: 1, amount: 0.998, holders: 1204, signatures: Array.from({ length: 60 }, (_, i) => signed(i)) }], ...more });

test("a burn says how much is gone, for how much, and in which transaction", () => {
  assert.deepEqual(readRounds(burned()), {
    fees: "burn",
    wallet: WALLET,
    gathered: 0.62,
    of: 1,
    burn: { mint: MINT, name: "Blood Client", symbol: "BLOOD", burned: 12_430_000.5, share: 1.243, sol: 18.42 },
    paid: null,
    rounds: [{ at: AT, amount: 1_240_000, sol: 1.02, holders: 0, signatures: [signed(1)], more: 0 }],
  });
});

test("a payment to very many names its first transactions and counts the others", () => {
  const { burn, paid: all, rounds } = readRounds(paid())!;
  assert.deepEqual([burn, all], [null, { sol: 18.42, holders: 1204 }]);
  assert.deepEqual([rounds[0].signatures, rounds[0].more], [[signed(0), signed(1)], 58]);
});

test("what is not known yet is not made up", () => {
  const { gathered, burn, rounds } = readRounds(burned({ gathered: { sol: null, of: 1 }, burn: { mint: MINT, name: null, symbol: null, burned: 0, share: 0, sol: 0 }, rounds: [] }))!;
  assert.equal(gathered, null);
  assert.deepEqual([burn?.symbol, burn?.name, rounds.length], ["", "", 0]);
  // A round that is only just being paid.
  assert.deepEqual(readRounds(paid({ rounds: [{ at: AT, sol: 1, amount: 0, holders: 0, signatures: [] }] }))!.rounds, [{ at: AT, amount: 0, sol: 1, holders: 0, signatures: [], more: 0 }]);
});

test("the newest round comes first, and what makes no sense is left out", () => {
  const round = (at: unknown, more: object = {}) => ({ at, sol: 1, amount: 5, holders: 0, signatures: [signed(1)], ...more });
  const { rounds } = readRounds(burned({ rounds: [round(AT), round(AT + 5), round("now"), null, round(AT + 9, { sol: -1 }), round(AT + 2, { signatures: ["javascript:alert(1)", 7, signed(2)] })] }))!;
  assert.deepEqual(rounds.map(({ at }) => at - AT), [5, 2, 0]);
  assert.deepEqual(rounds[1].signatures, [signed(2)]);
  for (const nothing of [null, [], "x", {}, { fees: "creator" }]) assert.equal(readRounds(nothing), null);
  assert.equal(readRounds(burned({ burn: { mint: "x" } }))!.burn, null);
  assert.equal(readRounds(burned({ burn: { mint: MINT, symbol: "A\u202eB\nC", burned: 1, share: 1, sol: 1 } }))!.burn!.symbol, "AB C");
});

const ROUTE = "launchpad/rounds/[mint]";

test("the tab of a coin has its name, and counts the rounds as long as all of them are there", () => {
  const { rounds: [one] } = burned();
  const many = (length: number) => roundsTab(readRounds(burned({ rounds: Array.from({ length }, (_, i) => ({ ...one, at: AT - i })) })));
  assert.deepEqual([many(3), many(199)], [{ name: "Burns", count: 3 }, { name: "Burns", count: 199 }]);
  assert.deepEqual([many(0), many(200)], [{ name: "Burns", count: null }, { name: "Burns", count: null }]);
  assert.equal(roundsTab(readRounds(paid())).name, "Payouts");
  assert.deepEqual(roundsTab(null), { name: null, count: null });
});

test("the page of a coin asks us, and we ask our own service", async () => {
  const { get, asked } = site({ [`/pad/coin/${MINT}`]: () => burned() });
  const { status, body, headers } = await get(ROUTE, { mint: MINT });
  assert.equal(status, 200);
  assert.equal((body as unknown as Rounds).burn?.burned, 12_430_000.5);
  assert.match(headers.get("cache-control") ?? "", /s-maxage=3\b/);
  assert.deepEqual([...asked.keys()], [`/pad/coin/${MINT}`]);
});

test("a coin without a wallet of ours is no mistake, and one that is no address is", async () => {
  const { get, asked } = site({ "/pad/coin/*": () => new Response("", { status: 404 }) });
  const none = await get(ROUTE, { mint: MINT });
  assert.deepEqual([none.status, none.body], [200, null]);
  assert.match(none.headers.get("cache-control") ?? "", /s-maxage=20\b/);
  assert.equal((await get(ROUTE, { mint: "../../stop" })).status, 400);
  assert.equal(asked.size, 1);
});

test("while the service is away its last word stands, and before that nobody is told that there is nothing", async () => {
  let there = false;
  const { get } = site({ [`/pad/coin/${MINT}`]: () => (there ? burned() : new Response("", { status: 503 })) });
  assert.equal((await get(ROUTE, { mint: MINT })).status, 502);
  there = true;
  assert.equal((await get(ROUTE, { mint: MINT })).status, 200);
  there = false;
  await new Promise((later) => setTimeout(later, 3_100));
  assert.equal(((await get(ROUTE, { mint: MINT })).body as unknown as Rounds).gathered, 0.62);
});

test("a service that does not say anything is not waited for long", { timeout: 9_000 }, async () => {
  const { get } = site({ "/pad/coin/*": mute });
  assert.equal((await get(ROUTE, { mint: MINT })).status, 502);
});
