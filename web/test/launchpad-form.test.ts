import assert from "node:assert/strict";
import { test } from "node:test";
import { BLOOD, called, check, type Draft, EMPTY, example, fitting, fuelOf, linkOf, meaning, MOST, PAIRS, pictureWrong, SELF } from "../src/lib/launchpad-form.ts";

const [, SOL, USDC] = PAIRS;
const OTHER = { mint: "FkbiagJX1zctqvzVbi39bwScEp3zAy8ZLs27XBP8pump", symbol: "$MOON", name: "Moon", fee: 0.01, start: null, bond: null };
const picture = new File(["x"], "coin.png", { type: "image/png" });
const whole = (more: Partial<Draft> = {}): Draft => ({ ...EMPTY, picture, name: " Red Moon ", symbol: "$MOON", ...more });
const said = (more: Partial<Draft>) => check(whole(more)) as { why: string; at: string };

test("a name ends with a whole character, however many bytes that has", () => {
  assert.equal(fitting("Blood", 3), "Blo");
  assert.equal(fitting("kan\u0131 ", 4), "kan");
  assert.equal(fitting("a\u{1F9DB}b", 5), "a\u{1F9DB}");
  assert.equal(fitting("a\u{1F9DB}b", 4), "a");
});

test("a coin that says everything is sent trimmed, with whole links and addresses", () => {
  const form = check(whole({ sol: "1.5", website: "bloodclient.app/launchpad", x: "@bloodclientapp", telegram: "t.me/blood", description: " Drip. " }));
  assert.deepEqual(form, {
    picture, name: "Red Moon", symbol: "MOON", sol: 1.5, description: "Drip.",
    website: "https://bloodclient.app/launchpad", x: "https://x.com/bloodclientapp", telegram: "https://t.me/blood",
    pair: BLOOD.mint, fees: "creator", burn: null,
  });
});

test("what is missing or wrong is said in one sentence, and at its field", () => {
  assert.equal(said({ picture: null }).at, "picture");
  assert.equal(said({ name: "  " }).at, "name");
  assert.equal(said({ symbol: " $ " }).at, "symbol");
  assert.equal(said({ website: "not a link" }).at, "website");
  assert.equal(said({ x: "https://example.com/blood" }).at, "x");
  assert.equal(said({ telegram: "a b" }).at, "telegram");
  assert.match(said({ picture: null }).why, /^[A-Z].*\.$/);
});

test("only addresses of the web are links", () => {
  for (const no of ["javascript:alert(1)", "ftp://a.b", "blood", "https://user@evil.com", ""]) assert.equal(linkOf(no), null, no);
  assert.equal(linkOf("http://a.b/c"), "http://a.b/c");
});

test("a picture is one that pump.fun takes, up to its size and not a byte less", () => {
  assert.equal(pictureWrong({ type: "image/gif", size: MOST.picture }), null);
  assert.equal(pictureWrong({ type: "image/png", size: MOST.picture + 1 })?.at, "picture");
  assert.equal(pictureWrong({ type: "application/pdf", size: 1 })?.at, "picture");
});

test("a coin to burn is only sent if one is to be burned", () => {
  const burns = (more: Partial<Draft>) => (check(whole(more)) as { burn: string | null }).burn;
  assert.equal(burns({ fees: "burn" }), SELF);
  assert.equal(burns({ fees: "burn", burn: OTHER }), OTHER.mint);
  // Somebody chose a coin first and holders after that.
  assert.equal(burns({ fees: "holders", burn: OTHER }), null);
});

test("the numbers of the fees come from the pair, and together they are all of it", () => {
  assert.equal(meaning("creator", BLOOD), "You earn 0.8% of every trade.");
  assert.equal(meaning("holders", OTHER), "Everyone who holds the coin shares 0.8% of every trade.");
  assert.equal(meaning("burn", BLOOD), "0.8% of every trade buys a coin and burns it forever.");
  for (const pair of [BLOOD, SOL, USDC, OTHER, { ...OTHER, fee: 0.0095 }]) {
    const [, theirs, ours] = example(whole({ pair })).match(/\$100 .*\$(\d+\.\d\d).*\$(\d+\.\d\d)/)!;
    assert.ok(Math.abs(Number(theirs) + Number(ours) - pair.fee * 100) < 0.0051, pair.symbol);
    assert.ok(Math.abs(Number(theirs) - 4 * Number(ours)) < 0.026, pair.symbol);
  }
});

test("against money the fee is only promised until the bond, against a coin for good", () => {
  for (const pair of [SOL, USDC]) {
    for (const fees of ["creator", "holders", "burn"] as const) assert.match(meaning(fees, pair), /0\.24% of every trade before the bond/);
    assert.match(example(whole({ pair })), /before the bond/);
  }
  for (const pair of [BLOOD, OTHER]) assert.doesNotMatch(meaning("creator", pair) + example(whole({ pair })), /bond/);
});

test("the example names the coin that burns, by its ticker as soon as it has one", () => {
  assert.match(example(whole({ fees: "burn" })), /buys and burns \$MOON and/);
  assert.match(example(whole({ fees: "burn", symbol: "" })), /buys and burns your coin and/);
  assert.match(example(whole({ fees: "burn", burn: BLOOD })), /buys and burns \$BLOOD and/);
  assert.deepEqual([SOL, USDC, BLOOD, OTHER].map(called), ["SOL", "USDC", "$BLOOD", "$MOON"]);
});

test("a first buy is always seen in the tank, and the largest fills it", () => {
  assert.equal(fuelOf(0), 0);
  assert.ok(fuelOf(0.0001) > 0.3);
  assert.equal(fuelOf(0.7931), 1);
  assert.equal(fuelOf(0.9), 1);
});
