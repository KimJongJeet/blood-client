import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PublicKey } from "@solana/web3.js";
import { readBooks } from "../src/lib/forensics/books.ts";
import { type Holding, judge, partnersIn, type Picture, type Place } from "../src/lib/forensics/judge.ts";
import { asReport, standingOf } from "../src/lib/forensics/report.ts";
import { type Looked, type Stranger, strangerBy } from "../src/lib/forensics/strangers.ts";

// Coins that went from one to the other in six coins, and what our servers knew of those who exchanged them with several, as it
// was on December 31, 2026. In five of the six a till or an exchange had made one group of all its customers.

type Coin = { name: string; mint: string; addresses: string[]; passed: [from: number, to: number, share: number][]; holds: number[]; had: [who: number, share: number][]; places: [who: number, kind: Place["kind"], name: string][]; looked: [who: number, paid: number, trades: number, many: number, sol: number][] };
const COINS: Coin[] = JSON.parse(readFileSync(new URL("./fixtures/passed-on.json", import.meta.url), "utf8"));
/** The till of a market that the engine does not know. */
const TILL = "FSUXyUKbTJ4A5Ccz5M6Uo4J2myc3RsDKTPU9vZwyeXru";

function see({ mint, addresses, passed, holds, had, places, looked }: Coin): { before: Picture; after: Picture; strangers: Map<string, Stranger> } {
  const books = readBooks({
    mint, supply: 100, groups: [], wallets: had.map(([who]) => ({ wallet: addresses[who] })), moves: had.map(([, share], i) => [i, 1, share, null]),
    transfers: passed.map(([from, to, coins]) => ({ from: addresses[from], to: addresses[to], coins })),
  })!;
  const place = new Map(places.map(([who, kind, name]) => [who, { kind, name }]));
  const holdings = addresses.map((address, i): Holding => ({ address, coins: holds[i], place: place.get(i) ?? null })).sort((a, b) => b.coins - a.coins);
  const strangers = new Map<string, Stranger>(addresses.filter((one) => !PublicKey.isOnCurve(one)).map((one) => [one, "program"]));
  const partners = partnersIn(books, () => true);
  for (const [who, paid, trades, many, sol] of looked) {
    const what = strangerBy({ paid, trades, many: many === 1 }, sol * 1e9, partners.get(addresses[who]) ?? 0);
    if (what && !strangers.has(addresses[who])) strangers.set(addresses[who], what);
  }
  return { before: judge(books, holdings, true), after: judge(books, holdings, true, strangers), strangers };
}
const seen = new Map(COINS.map((coin) => [coin.name, see(coin)]));

test("the customers of a till or of an exchange have nothing to do with one another", () => {
  const largest = ({ groups }: Picture) => Math.max(...groups.map(({ wallets }) => wallets.length));
  assert.deepEqual([...seen].map(([name, { before, after }]) => [name, largest(before), largest(after)]), [["SOCK", 87, 6], ["HANDS", 40, 2], ["PNN", 34, 3], ["AINN", 31, 2], ["PNUT", 52, 5], ["INUYEAR", 42, 42]]);
  for (const [name, { after, strangers }] of seen) {
    const said = JSON.stringify([after.groups, after.links, after.knots]);
    for (const one of strangers.keys()) assert.ok(!said.includes(one), `${name}: ${one} ties somebody`);
  }
  // The till is named as what it is, on the map and in the rest of the page.
  const { after } = seen.get("SOCK")!;
  assert.equal(after.places.find(({ address }) => address === TILL)?.kind, "program");
  assert.ok(!asReport(after).nodes.some(({ address }) => address === TILL));
  assert.ok(standingOf(seen.get("PNUT")!.after).top10 < standingOf(seen.get("PNUT")!.before).top10);
});

test("whoever really passed coins on to friends stays with them", () => {
  const same = (name: string, i: number) => {
    const { before, after } = seen.get(name)!;
    const group = after.groups[i];
    assert.ok(before.groups.some(({ wallets }) => wallets.join() === group.wallets.join()), name);
    return [group.wallets.length, Number(Math.max(group.held, group.sent.share).toFixed(1))];
  };
  assert.deepEqual([same("SOCK", 0), same("INUYEAR", 0)], [[6, 7.1], [42, 14]]);
});

test("a service is known by whom it has paid or by its safe, and whoever cannot be told from one ties nobody", () => {
  const said = (paid: number, trades: number, many: boolean, sol: number, partners = 1): Stranger | null => strangerBy({ paid, trades, many } satisfies Looked, sol * 1e9, partners);
  // Two hot wallets of exchanges, and the safe of one.
  assert.deepEqual([said(100, 0, false, 17_853), said(100, 0, false, 489_213), said(2, 0, true, 839_662)], ["service", "service", "service"]);
  // Two holders of $BLOOD whom everybody sends rubbish to: they are holders like all others, but no friends of anybody.
  assert.deepEqual([said(2, 18, true, 1_006), said(0, 1, true, 102)], ["unknown", "unknown"]);
  // Somebody who shares a purchase with 41 others, and a bot that trades day and night.
  assert.deepEqual([said(0, 76, false, 271, 41), said(4, 574, false, 173, 3)], [null, null]);
  // Nobody could look them up.
  assert.deepEqual([strangerBy(null, 0, 3), strangerBy(null, 0, 2)], ["unknown", null]);
});
