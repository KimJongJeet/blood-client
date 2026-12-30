import assert from "node:assert/strict";
import { test } from "node:test";
import { clockAt, type Post, readAccounts, type Standing } from "../src/lib/account-read.ts";
import { parseSvmAccount, standingOf } from "../src/lib/blood-rpc.ts";
import { twice } from "../src/lib/patience.ts";

// Accounts come from our own two servers, and of each one it has to be known at which slot it is right. A wallet may be shown
// as it was a minute ago, a swap may not be priced with that.

const [POOL, VAULT, MINT, WALLET] = [
  "7xH9W2u7EJdvoDxmheTrCL46TMByQAVMNXrAEUy77Bbi",
  "4hYZ1ZMFcmi5R7h9CXqA1Poi8AtGYzYD1hmQm9gcht93",
  "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump",
  "83astBRguLMdt2h5U1Tpdq5tjFoJ6noeGwaY3mDLVcri",
];
const [WSOL, CLOCK] = ["So11111111111111111111111111111111111111112", "SysvarC1ock11111111111111111111111111111111"];
const OWNER = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
/** The newest block and the last layer of the snapshot. */
const [T, X] = [487_772_244, 487_771_820];

const account = (lamports: number) => ({ lamports, owner: OWNER, executable: false, space: 3, dataBase64: "AQID" });
type Said = Record<string, unknown>;

const running = (lamports: number, slot = T): Said => ({ slot, known: true, sure: false, bankHashVerified: false, stale: false, changedSlot: slot - 3, account: account(lamports) });
const nothing: Said = { slot: T, known: false, sure: false, stale: false, changedSlot: null, account: null };
const untouched = (lamports: number, slot = T): Said => ({ slot, known: true, sure: true, stale: false, exact: true, partial: false, changedSlot: X - 9_000, account: account(lamports) });
const touched = (lamports: number, slot = X): Said => ({ slot, known: true, sure: false, stale: true, exact: true, partial: false, changedSlot: slot, account: account(lamports) });
const halfLoaded = (lamports: number): Said => ({ slot: X - 20_000, known: true, sure: false, stale: false, exact: false, partial: true, changedSlot: X - 20_000, account: account(lamports) });

/** A server that says this about these accounts, or nothing at all. It keeps what it was asked. */
function server(slot: number, has: Record<string, Said> | null | ((turn: number) => Record<string, Said>)): Post & { asked: string[][] } {
  const asked: string[][] = [];
  const post: Post = async (body) => {
    const addresses = body.split("\n");
    asked.push(addresses);
    if (has === null) throw new Error("down");
    const now = typeof has === "function" ? has(asked.length) : has;
    return { slot, accounts: addresses.map((address) => now[address] ?? nothing) };
  };
  return Object.assign(post, { asked });
}

const want = (needs: Standing, ...addresses: string[]) => addresses.map((address) => ({ address, needs }));
/** One that takes a question and never says anything, like a connection that has died. */
const mute = (): Post => () => new Promise(() => undefined);
const took = async <T,>(work: Promise<T>): Promise<[T, number]> => {
  const start = performance.now();
  return [await work, performance.now() - start];
};

test("what the engine has is right now, and nobody waits for the other one", async () => {
  const engine = server(T, { [POOL]: running(5), [VAULT]: running(6) });
  const [{ newest, values }, ms] = await took(readAccounts({ engine, state: mute() }, want("now", POOL, VAULT)));
  assert.deepEqual(values.map((one) => [one?.value?.lamports, one?.standing, one?.slot, one?.source]), [[5, "now", T, "blood-svm"], [6, "now", T, "blood-svm"]]);
  assert.deepEqual([newest, engine.asked], [T, [[POOL, VAULT]]]);
  assert.ok(ms < 150, `${ms}`);
});

test("an engine that does not answer holds nobody up", async () => {
  const [{ values }, ms] = await took(readAccounts({ engine: mute(), state: server(T, { [WALLET]: untouched(7) }) }, want("then", WALLET)));
  assert.equal(values[0]?.value?.lamports, 7);
  assert.ok(ms < 400, `${ms}`);
});

test("a question that gets lost is asked once more, and one that fails at once", async () => {
  const state = server(T, { [WALLET]: untouched(7) });
  for (const [lost, most] of [[mute(), 700], [async () => null, 100]] as [Post, number][]) {
    let turn = 0;
    const post: Post = (...question) => (turn++ ? state : lost)(...question);
    const [{ values }, ms] = await took(readAccounts({ engine: async () => null, state: post }, want("then", WALLET)));
    assert.deepEqual([values[0]?.value?.lamports, turn], [7, 2]);
    assert.ok(ms < most, `${ms}`);
  }
});

test("nobody asks a third time, and nobody waits longer than is said", async () => {
  let turns = 0;
  const [none, ms] = await took(twice(() => (turns++, new Promise(() => undefined)), 200, 50));
  assert.deepEqual([none, turns], [undefined, 2]);
  assert.ok(ms < 400, `${ms}`);
  // What says no at once has answered, and nobody has to be asked again.
  turns = 0;
  assert.equal(await twice(async () => (turns++, null), 200, 50), null);
  assert.equal(turns, 1);
});

test("an account that no block has touched since the last layer is right now as well", async () => {
  const [engine, state] = [server(T, {}), server(T, { [POOL]: untouched(7) })];
  const { values } = await readAccounts({ engine, state }, want("now", POOL));
  assert.deepEqual([values[0]?.value?.lamports, values[0]?.standing, values[0]?.source], [7, "now", "blood-state"]);
});

test("a wallet may be a minute old, with its slot, and a price may not", async () => {
  const [engine, state] = [server(T, {}), server(T, { [WALLET]: touched(9) })];
  const { values } = await readAccounts({ engine, state }, want("then", WALLET));
  assert.deepEqual([values[0]?.value?.lamports, values[0]?.standing, values[0]?.slot], [9, "then", X]);
  assert.deepEqual((await readAccounts({ engine, state }, want("now", WALLET))).values, [undefined]);
});

test("an engine that is a little slow still has the word where the other one only knows what was there a minute ago", async () => {
  const slow = (post: Post): Post => (...question) => new Promise((resolve) => setTimeout(resolve, 300)).then(() => post(...question));
  const engine = slow(server(T, { [WALLET]: running(5), [POOL]: running(1), [VAULT]: running(2) }));
  // The wallet has just swapped.
  const state = server(T, { [WALLET]: touched(9), [POOL]: touched(10), [VAULT]: touched(20) });
  const { values: [wallet] } = await readAccounts({ engine, state }, want("then", WALLET));
  assert.deepEqual([wallet?.value?.lamports, wallet?.slot], [5, T]);
  const pool = await readAccounts({ engine, state }, want("then", POOL, VAULT), true);
  assert.deepEqual(pool.values.map((one) => one?.value?.lamports), [1, 2]);
  const [{ values }, ms] = await took(readAccounts({ engine, state: server(T, { [WALLET]: untouched(5) }) }, want("then", WALLET)));
  assert.equal(values[0]?.value?.lamports, 5);
  assert.ok(ms < 280, `${ms}`);
  // Without a word from it there is the old one, and that before long.
  const [old, waited] = await took(readAccounts({ engine: mute(), state }, want("then", WALLET)));
  assert.deepEqual([old.values[0]?.value?.lamports, old.values[0]?.slot], [9, X]);
  assert.ok(waited < 1_000, `${waited}`);
});

test("the two sides of a pool are of the same moment", async () => {
  const state = server(X, { [POOL]: untouched(10, X), [VAULT]: untouched(20, X), [MINT]: untouched(30, X) });
  const price = async (has: Record<string, Said>) => {
    const { values } = await readAccounts({ engine: server(T, has), state }, [...want("then", POOL, VAULT), ...want("once", MINT)], true);
    return values.map((one) => [one?.value?.lamports, one?.slot]);
  };
  // The engine has both of them, so this is the price of now.
  assert.deepEqual(await price({ [POOL]: running(1), [VAULT]: running(2), [MINT]: running(3) }), [[1, T], [2, T], [3, T]]);
  // It has one, or is in doubt about one: then both are as they were at the last layer. For the mint any moment will do.
  assert.deepEqual(await price({ [POOL]: running(1), [MINT]: running(3) }), [[10, X], [20, X], [3, T]]);
  assert.deepEqual(await price({ [POOL]: running(1), [VAULT]: { ...running(2), stale: true } }), [[10, X], [20, X], [30, X]]);
  assert.deepEqual(await price({}), [[10, X], [20, X], [30, X]]);
});

test("a coin that was launched a moment ago has a price as soon as the engine has it", async () => {
  // At the last layer there was neither its curve nor its pool, and of the pool the engine has never heard.
  const none = { ...untouched(0, X), account: null };
  const state = server(X, { [POOL]: none, [VAULT]: none, [WALLET]: none });
  const look = async (has: Record<string, Said>) => (await readAccounts({ engine: server(T, has), state }, want("then", POOL, VAULT, WALLET), true)).values.map((one) => one && (one.value?.lamports ?? null));
  assert.deepEqual(await look({ [POOL]: running(1), [VAULT]: running(2) }), [1, 2, null]);
  assert.deepEqual(await look({}), [null, null, null]);
  // It is there, but the engine is in doubt about what is in it. A minute ago does not help: then it was not there.
  assert.deepEqual(await look({ [POOL]: { ...running(1), stale: true } }), [undefined, null, null]);
});

test("nobody waits for an account that neither of the two has", async () => {
  const [engine, state] = [server(T, {}), server(T, {})];
  const [{ values }, ms] = await took(readAccounts({ engine, state }, want("now", POOL)));
  assert.deepEqual([values, engine.asked.length, state.asked.length], [[undefined], 1, 1]);
  assert.ok(ms < 150, `${ms}`);
});

test("a server that names its last layer and no newer block does not say what is right now", async () => {
  const state: Post = async (body) => ({ slot: X, exactSlot: X, accounts: body.split("\n").map(() => untouched(7, X)) });
  const engine = server(T, null);
  assert.deepEqual((await readAccounts({ engine, state }, want("now", POOL))).values, [undefined]);
  assert.deepEqual((await readAccounts({ engine, state }, want("then", POOL))).values.map((one) => [one?.standing, one?.slot]), [["then", X]]);
});

test("a server that has missed blocks does not say what is right now", async () => {
  // Untouched as far as it knows, which is up to a block some minutes ago.
  const [engine, state] = [server(T, {}), server(T, { [POOL]: untouched(7, T - 600) })];
  assert.deepEqual((await readAccounts({ engine, state }, want("now", POOL))).values, [undefined]);
  assert.deepEqual((await readAccounts({ engine, state }, want("then", POOL))).values.map((one) => [one?.standing, one?.slot]), [["then", T - 600]]);
  // The same for an engine that is behind.
  const late = server(T - 600, { [POOL]: running(1, T - 600) });
  assert.deepEqual((await readAccounts({ engine: late, state: server(T, {}) }, want("now", POOL, VAULT))).values, [undefined, undefined]);
});

test("what was right an hour ago is no answer", async () => {
  const [engine, state] = [server(T, {}), server(T, { [WALLET]: touched(9, T - 9_000) })];
  assert.deepEqual((await readAccounts({ engine, state }, want("then", WALLET))).values, [undefined]);
  assert.equal((await readAccounts({ engine, state }, want("once", WALLET))).values[0]?.value?.lamports, 9);
});

test("a snapshot that is still loading does for what hardly ever changes", async () => {
  const [engine, state] = [server(T, {}), server(T, { [MINT]: halfLoaded(3), [WALLET]: halfLoaded(9) })];
  const { values } = await readAccounts({ engine, state }, [...want("once", MINT), ...want("then", WALLET)]);
  assert.deepEqual(values.map((one) => one?.value?.lamports), [3, undefined]);
});

test("that there is no account has to be certain", async () => {
  const none = { ...untouched(0), account: null };
  const cases: [Said, Standing, boolean][] = [
    [none, "now", true],
    [none, "once", true],
    // Not there at the last layer, a minute ago.
    [{ ...touched(0), account: null }, "now", false],
    [{ ...touched(0), account: null }, "then", true],
    [{ ...touched(0), account: null }, "once", true],
    [{ ...halfLoaded(0), account: null }, "once", false],
    [nothing, "once", false],
  ];
  for (const [said, needs, certain] of cases) {
    const { values } = await readAccounts({ engine: server(T, {}), state: server(T, { [MINT]: said }) }, want(needs, MINT));
    assert.equal(values[0] !== undefined, certain, `${JSON.stringify(said)} ${needs}`);
    if (certain) assert.equal(values[0]!.value, null);
  }
});

test("an account that cannot be read is not one that does not exist", async () => {
  const cases: Said[] = [
    { ...untouched(1), account: { lamports: 1, owner: OWNER, executable: false, space: 3 } },
    { ...untouched(1), account: { ...account(1), owner: "nobody" } },
    // Too long to be handed out with others.
    { ...running(1), account: null, truncated: true },
    { ...running(1), account: { ...account(1), dataBase64: null } },
  ];
  for (const said of cases) {
    assert.deepEqual((await readAccounts({ engine: server(T, { [MINT]: said }), state: server(T, { [MINT]: said }) }, want("once", MINT))).values, [undefined], JSON.stringify(said));
  }
  assert.equal(parseSvmAccount(cases[1])?.known, false);
});

test("one of the two is down", async () => {
  const has = { [POOL]: untouched(7) };
  assert.equal((await readAccounts({ engine: server(T, null), state: server(T, has) }, want("now", POOL))).values[0]?.value?.lamports, 7);
  assert.equal((await readAccounts({ engine: server(T, { [POOL]: running(5) }), state: server(T, null) }, want("now", POOL))).values[0]?.value?.lamports, 5);
  const none = await readAccounts({ engine: server(T, null), state: server(T, null) }, want("once", POOL, CLOCK));
  assert.deepEqual(none, { newest: 0, values: [undefined, undefined] });
});

test("the clock goes with the newest block, whatever a snapshot says", async () => {
  const [engine, state] = [server(T, {}), server(T, { [CLOCK]: untouched(1) })];
  const { values: [clock] } = await readAccounts({ engine, state }, want("now", CLOCK));
  const data = Buffer.from(clock!.value!.dataBase64, "base64");
  assert.deepEqual([data.length, Number(data.readBigUInt64LE(0)), Number(data.readBigUInt64LE(16))], [40, T, 1129]);
  assert.ok(Math.abs(Number(data.readBigInt64LE(32)) - Date.now() / 1000) < 3);
  assert.equal(clockAt(431_999, 0).dataBase64 === clockAt(432_000, 0).dataBase64, false);
  // The engine's own one is better.
  const own = await readAccounts({ engine: server(T, { [CLOCK]: running(4) }), state }, want("now", CLOCK));
  assert.equal(own.values[0]?.value?.lamports, 4);
});

test("the mint of wrapped SOL never changes and is asked of nobody", async () => {
  const [engine, state] = [server(T, {}), server(T, {})];
  const { values } = await readAccounts({ engine, state }, want("now", WSOL));
  assert.equal(Buffer.from(values[0]!.value!.dataBase64, "base64")[44], 9);
  assert.deepEqual([engine.asked, state.asked], [[], []]);
});

test("many accounts go out a hundred at a time and come back in order", async () => {
  const names = Array.from({ length: 230 }, (_, i) => `${"1".repeat(30)}${String.fromCharCode(65 + (i % 8))}${"abcdefghij"[Math.floor(i / 8) % 10]}${"ABCDEFGH"[Math.floor(i / 80)]}`);
  const has = Object.fromEntries(names.map((name, i) => [name, running(i)]));
  const engine = server(T, has);
  const { values } = await readAccounts({ engine, state: server(T, {}) }, want("now", ...names));
  assert.deepEqual(values.map((one) => one?.value?.lamports), names.map((_, i) => i));
  assert.deepEqual(engine.asked.map((part) => part.length), [100, 100, 30]);
});

test("the state server's words about an account", () => {
  const says = (raw: Said) => standingOf(parseSvmAccount(raw));
  assert.deepEqual(says(untouched(1)), { slot: T, tip: true });
  assert.deepEqual(says(touched(1)), { slot: X, tip: false });
  assert.equal(says(halfLoaded(1)), null);
  assert.equal(says(nothing), null);
  // As the server spoke before it knew where a value is right: stale, and no word about the slot.
  assert.equal(says({ slot: T, known: true, sure: false, stale: true, changedSlot: X, account: account(1) }), null);
  assert.equal(standingOf(null), null);
});
