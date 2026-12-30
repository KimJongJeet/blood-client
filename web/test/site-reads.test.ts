import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { accountOf, POOL_LEN, PROGRAM, WSOL } from "../src/lib/amm.ts";
import { mute, type Page, site } from "./site.ts";

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------------------
// The node. X is the slot of the last layer of the snapshot, T that of the newest block.
// ---------------------------------------------------------------------------

const [T, X] = [487_700_300, 487_700_000];
type Has = Record<string, { owner: string; data: Buffer; lamports?: number }>;
const lines = (body: string) => body.split("\n").filter(Boolean);
const raw = ({ owner, data, lamports = 1 }: Has[string]) => ({ dataBase64: data.toString("base64"), executable: false, lamports, owner, space: data.length });

/** The state server: it knows every account there is, as it was at the last layer. */
const state = (has: Has): Page => (body) => ({
  slot: X,
  exactSlot: X,
  accounts: lines(body).map((key) => ({ account: has[key] ? raw(has[key]) : null, changedSlot: X, exact: true, known: true, partial: false, slot: X, stale: false, sure: true })),
});
/** The engine: what it has is right now, and of the rest it knows nothing. */
const engine = (has: Has = {}): Page => (body) => ({
  slot: T,
  ready: Object.keys(has).length > 0,
  accounts: lines(body).map((key) => (has[key] ? { account: raw(has[key]), known: true, sure: true, slot: T, stale: false } : { account: null, known: false, sure: false, slot: 0, stale: true })),
});
/** Answers one after the other, and the last one for good. */
const turns = (...pages: Page[]): Page => {
  let turn = 0;
  return (body) => pages[Math.min(turn++, pages.length - 1)](body);
};
const down: Page = () => new Response("", { status: 502 });

// ---------------------------------------------------------------------------
// The price of a coin
// ---------------------------------------------------------------------------

const BLOOD = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
const { accounts } = JSON.parse(readFileSync(new URL("./fixtures/pump.json", import.meta.url), "utf8")) as { accounts: Record<string, [owner: string, length: number, data: string]> };
const chain: Has = Object.fromEntries(Object.entries(accounts).map(([key, [owner, length, data]]) => [key, { owner, data: Buffer.concat([Buffer.from(data, "base64")], length) }]));
const curve = (pages: Record<string, Page>) => {
  const home = site(pages);
  return { ...home, price: () => home.timed("curve/[mint]", { mint: BLOOD }) };
};
const paid = (body: Record<string, unknown>) => (body.coin as { pool: { quote: string } | null } | undefined)?.pool?.quote;

test("the first price of a coin takes one question to the state server, and so does every other one", async () => {
  const { price, asked } = curve({ "/state/accounts": state(chain), "/market/rpc/accounts": engine() });
  const first = await price();
  assert.deepEqual([first.status, first.headers.get("x-blood-slot"), asked.get("/state/accounts")], [200, String(X), 1]);
  assert.ok(Number(paid(first.body)) > 0);
  await price();
  assert.equal(asked.get("/state/accounts"), 2);
});

test("one answer that gets lost or fails is no missing price", async () => {
  for (const [lost, most] of [[mute, 400], [down, 50]] as const) {
    const { price, asked } = curve({ "/state/accounts": turns(lost, state(chain)), "/market/rpc/accounts": engine() });
    const { status, ms } = await price();
    assert.deepEqual([status, asked.get("/state/accounts")], [200, 2]);
    assert.ok(ms < most, `${ms}`);
  }
});

test("an engine that says nothing does not hold up a price, and nor does a state server that is not needed", async () => {
  const alone = await curve({ "/state/accounts": state(chain), "/market/rpc/accounts": mute }).price();
  assert.equal(alone.status, 200);
  assert.ok(alone.ms < 550, `${alone.ms}`);
  // The first time it takes both of them to tell what kind of coin it is.
  const { price } = curve({ "/state/accounts": turns(state(chain), mute), "/market/rpc/accounts": engine(chain) });
  await price();
  const running = await price();
  assert.deepEqual([running.status, running.headers.get("x-blood-slot")], [200, String(T)]);
  assert.ok(running.ms < 50, `${running.ms}`);
});

test("while a price cannot be read the last good one stands in for a minute, with its own slot, and a no never does", async () => {
  let up = true;
  const { price, get } = curve({ "/state/accounts": (body) => (up ? state(chain) : down)(body), "/market/rpc/accounts": engine() });
  const none = async () => (await get("curve/[mint]", { mint: ME.toBase58() })).status;
  const first = await price();
  assert.deepEqual([first.status, await none()], [200, 404]);
  up = false;
  const again = await price();
  assert.deepEqual([again.status, again.body, again.headers.get("x-blood-slot"), await none()], [200, first.body, String(X), 502]);
  const now = Date.now;
  Date.now = () => now() + 61_000;
  try {
    assert.equal((await price()).status, 502);
  } finally {
    Date.now = now;
  }
});

test("the bank outlives a restart of the heart, and nobody gets the zeros of one that has not looked yet", async () => {
  const HEART = "http://127.0.0.1:4780/bank";
  const [full, empty] = [{ coin: { mint: BLOOD }, earned: 12, at: 1_798_640_000_000 }, { coin: null, earned: 0, at: 0 }];
  const { get } = site({ [HEART]: turns(() => full, () => empty) });
  assert.equal((await get("bank", {})).body.earned, 12);
  const now = Date.now;
  Date.now = () => now() + 6_000;
  try {
    const { status, body } = await get("bank", {});
    assert.deepEqual([status, body.earned, (body.coin as { mint: string }).mint], [200, 12, BLOOD]);
  } finally {
    Date.now = now;
  }
  for (const page of [() => empty, down]) assert.equal((await site({ [HEART]: page }).get("bank", {})).status, 503);
});

test("without anybody who can tell there is a short error and no price", async () => {
  const { status, body, ms } = await curve({}).price();
  assert.deepEqual([status, body], [502, { error: "There is no price right now. Try again." }]);
  assert.ok(ms < 50, `${ms}`);
});

// ---------------------------------------------------------------------------
// What became of a transaction
// ---------------------------------------------------------------------------

test("a transaction has gone through as soon as the engine has run it, and the validators' own word counts for more", async () => {
  const SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
  const ran = (units: number) => ({ at: 1, tx: { sig: SIG, slot: T, ok: true, kind: 1, units } });
  const said = (status: string, err: unknown = null) => ({ found: true, slot: T, execVerified: status !== "unknown", status, err });
  const slipped = { InstructionError: [3, { Custom: 6002 }] };
  const look = async (engineSays: unknown, stateSays: unknown) => {
    const { get } = site({ [`/market/explorer/tx/${SIG}`]: () => engineSays, [`/state/tx/${SIG}`]: () => stateSays });
    const { body, headers } = await get("tx/[signature]", { signature: SIG });
    return [body.status, body.slot, headers.get("x-blood-source"), typeof body.error];
  };
  assert.deepEqual(await look(ran(64_761), said("unknown")), ["done", T, "blood-svm", "undefined"]);
  assert.deepEqual(await look({}, said("ok")), ["done", T, "blood-state", "undefined"]);
  assert.deepEqual(await look(ran(64_761), said("failed", slipped)), ["failed", T, "blood-state", "string"]);
  // Seen in a block, and nobody has run it yet.
  assert.equal((await look(ran(0), said("unknown")))[0], "unknown");
});

// ---------------------------------------------------------------------------
// A wallet
// ---------------------------------------------------------------------------

const ME = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
const coin = new PublicKey(BLOOD);
const newer = new PublicKey(chain[BLOOD].owner);
const mine = accountOf(ME, { mint: coin, program: newer }).toBase58();
/** A token account with so much in it. */
function slip(mint: PublicKey, owner: PublicKey, amount: bigint) {
  const data = Buffer.alloc(165);
  mint.toBuffer().copy(data, 0);
  owner.toBuffer().copy(data, 32);
  data.writeBigUInt64LE(amount, 64);
  data[108] = 1;
  return data;
}
const me: Has = { [ME.toBase58()]: { owner: PublicKey.default.toBase58(), data: Buffer.alloc(0), lamports: 2_500_000_000 } };
const listed = (amount: string, complete = true): Page => () => ({ slot: X, complete, tokens: [{ pubkey: mine, mint: BLOOD, owner: ME.toBase58(), amount, program: newer.toBase58(), slot: X, lamports: 1, dataBase64: "", decimals: 6 }] });
const wallet = (pages: Record<string, Page>) => site({ "/market/rpc/accounts": engine(), ...pages }).timed("wallet/[address]", { address: ME.toBase58() });
const held = (body: Record<string, unknown>) => (body.tokens as { mint: string; amount: string }[]).map(({ mint, amount }) => [mint, amount]);

test("a wallet shows its SOL and its tokens as they were at the last layer, with the slot", async () => {
  const { status, body } = await wallet({ "/state/accounts": state({ ...chain, ...me }), [`/state/tokens/${ME}`]: listed("7000000") });
  assert.deepEqual([status, body.sol, held(body), body.complete, body.slot], [200, "2500000000", [[BLOOD, "7000000"]], true, X]);
});

test("what may stay in a wallet and what a new pool has to hold is what the chain asks for right now", async () => {
  const [perByte, asked]: [number, number[]] = [2_575, []];
  const rent: Page = (body) => {
    const [size] = JSON.parse(body) as [number];
    asked.push(size);
    return (128 + size) * perByte;
  };
  const chainAndMe = { "/state/accounts": state({ ...chain, ...me }) };
  assert.equal((await wallet({ ...chainAndMe, "rpc getMinimumBalanceForRentExemption": rent })).body.least, "329600");
  // Without an answer there is no number, but a wallet all the same.
  const unsaid = await wallet(chainAndMe);
  assert.deepEqual([unsaid.status, unsaid.body.sol, unsaid.body.least], [200, "2500000000", null]);

  const hash = { "/blockhash": () => ({ blockhash: BLOOD, slot: T }), "rpc getLatestBlockhash": () => ({ context: { slot: T }, value: { blockhash: BLOOD, lastValidBlockHeight: T } }) };
  asked.length = 0;
  const pages = site({ ...hash, "rpc getMinimumBalanceForRentExemption": rent });
  assert.deepEqual((await pages.get("blockhash", {}, "?pools")).body.rent, { pool: 885_800, mint: 540_750 });
  // It is asked for once in a while, not for everybody.
  assert.deepEqual((await pages.get("blockhash", {}, "?pools")).body.rent, { pool: 885_800, mint: 540_750 });
  assert.deepEqual(asked, [216, 82]);
  // Who trades needs no rent: without it there is still a blockhash.
  const { status, body } = await site(hash).get("blockhash", {}, "?pools");
  assert.deepEqual([status, body.rent, typeof body.blockhash], [200, null, "string"]);
});

test("after a swap a wallet shows what the engine has seen, long before the next layer", async () => {
  const now = engine({ ...me, [mine]: { owner: newer.toBase58(), data: slip(coin, ME, 9_000_000n) } });
  // More of a coin that it had, and one that it never had before.
  const more = await wallet({ "/state/accounts": state({ ...chain, ...me }), [`/state/tokens/${ME}`]: listed("7000000"), "/market/rpc/accounts": now });
  assert.deepEqual(held(more.body), [[BLOOD, "9000000"]]);
  const token = { mint: BLOOD, symbol: "BLOOD", name: "Blood Client", amountRaw: "9000000", decimals: 6, uiAmount: 9, priceUsd: null, valueUsd: null, tokenProgram: newer.toBase58() };
  const first = await wallet({
    "/state/accounts": state({ ...chain, ...me }),
    [`/state/tokens/${ME}`]: () => ({ slot: X, complete: true, tokens: [] }),
    [`/market/rpc/tokens/${ME}`]: () => ({ at: 1, slot: T, owner: ME.toBase58(), tokens: [token] }),
    "/market/rpc/accounts": now,
  });
  assert.deepEqual(held(first.body), [[BLOOD, "9000000"]]);
  // The engine may take longer than the state server, which only has the SOL from before the swap.
  const late: Page = async (body, headers) => (await new Promise((resolve) => setTimeout(resolve, 300)), engine({ ...me, [ME.toBase58()]: { ...me[ME.toBase58()], lamports: 1_900_000_000 } })(body, headers));
  const spent = await wallet({ "/state/accounts": state({ ...chain, ...me }), [`/state/tokens/${ME}`]: listed("7000000"), "/market/rpc/accounts": late });
  assert.deepEqual([spent.body.sol, spent.body.slot], ["1900000000", T]);
  // It has sold all of it.
  const none = await wallet({ "/state/accounts": state({ ...chain, ...me }), [`/state/tokens/${ME}`]: listed("7000000"), "/market/rpc/accounts": engine({ ...me, [mine]: { owner: newer.toBase58(), data: slip(coin, ME, 0n) } }) });
  assert.deepEqual([held(none.body), none.body.complete], [[], true]);
});

test("a list that nobody can read is not an empty wallet, and without the SOL there is no wallet at all", async () => {
  const only = await wallet({ "/state/accounts": state({ ...chain, ...me }) });
  assert.deepEqual([only.status, only.body.sol, only.body.tokens, only.body.complete], [200, "2500000000", [], false]);
  // The list of a wallet with very many tokens is cut, refused, or takes longer than anybody waits.
  const part = await wallet({ "/state/accounts": state({ ...chain, ...me }), [`/state/tokens/${ME}`]: listed("7000000", false) });
  assert.deepEqual([held(part.body), part.body.complete], [[[BLOOD, "7000000"]], false]);
  const refused = await wallet({ "/state/accounts": state({ ...chain, ...me }), [`/state/tokens/${ME}`]: () => ({ slot: X, complete: false, total: null, tokens: [] }) });
  assert.deepEqual([refused.status, refused.body.sol, refused.body.tokens, refused.body.complete], [200, "2500000000", [], false]);
  const slow = await wallet({ "/state/accounts": state({ ...chain, ...me }), [`/state/tokens/${ME}`]: mute });
  assert.deepEqual([slow.status, slow.body.sol, slow.body.tokens, slow.body.complete], [200, "2500000000", [], false]);
  assert.ok(slow.ms < 2_600, `${slow.ms}`);
  const none = await wallet({ [`/state/tokens/${ME}`]: listed("7000000") });
  assert.deepEqual([none.status, none.body], [502, { error: "The wallet cannot be read right now." }]);
});

// ---------------------------------------------------------------------------
// Our own pools
// ---------------------------------------------------------------------------

/** The one that a stranger opened before all others. */
const oldest = "ETUo18KxnYkKD9anNfgvF7fP2SjydhmHYGu2yQVsf4Yg";
const pool = Keypair.generate().publicKey.toBase58();
/** The account of a pool of SOL and the coin. */
function poolAccount(sol: bigint, coins: bigint): Has[string] {
  const data = Buffer.alloc(POOL_LEN);
  data.write("PLASMAMM", 0);
  data.writeUInt16LE(30, 8);
  [WSOL, coin, ...Array.from({ length: 3 }, () => Keypair.generate().publicKey)].forEach((key, i) => key.toBuffer().copy(data, 16 + i * 32));
  [sol, coins, 0n, 0n, 1_000n].forEach((n, i) => data.writeBigUInt64LE(n, 176 + i * 8));
  return { owner: PROGRAM.toBase58(), data };
}
const found: Page = () => ({ accounts: [{ pubkey: pool, account: { data: ["", "base64"], owner: PROGRAM.toBase58(), lamports: 1 } }], paginationKey: null });
const nothing: Page = () => ({ accounts: [], paginationKey: null });
const filed = (snapshotReady: boolean): Page => () => ({ ok: true, snapshotReady });
const pools = (pages: Record<string, Page>) => site({ "/market/rpc/accounts": engine(), ...pages });

test("the pools that are known are listed, whether or not somebody can look for newer ones", async () => {
  const layer = state({ ...chain, [oldest]: poolAccount(39n, 26_234n), [pool]: poolAccount(4_000_000_000n, 9_000_000n) });
  const list = async (page: Record<string, Page>) => {
    const { status, body } = await pools({ "/state/accounts": layer, ...page }).get("pools", {});
    return [status, (body.pools as { address: string }[]).map(({ address }) => address)];
  };
  assert.deepEqual(await list({ "rpc getProgramAccountsV2": found }), [200, [oldest, pool]]);
  for (const page of [{ "rpc getProgramAccountsV2": nothing, "/state/health": filed(true) }, { "rpc getProgramAccountsV2": nothing, "/state/health": filed(false) }, {}] as Record<string, Page>[]) {
    assert.deepEqual(await list(page), [200, [oldest]]);
  }
});

test("pools that nobody can read are no empty list", async () => {
  const { status, body } = await pools({ "rpc getProgramAccountsV2": nothing, "/state/health": filed(true) }).get("pools", {});
  assert.deepEqual([status, body], [502, { error: "The pools cannot be read right now." }]);
});

test("a pool that was seen once stays on the list with what it had, and says that this is old", async () => {
  let [layer, running] = [state({ ...chain, [pool]: poolAccount(4_000_000_000n, 9_000_000n) }), engine({ [pool]: poolAccount(5_000_000_000n, 7_000_000n) })];
  const { load } = pools({ "rpc getProgramAccountsV2": found, "/state/accounts": (body) => layer(body), "/market/rpc/accounts": (body) => running(body) });
  const { allPools, onePool } = await load<typeof import("../src/lib/pool-list.ts")>("lib/pool-list.ts");
  const read = async () => (await allPools()).map(({ address, a, b, old }) => [address, a.symbol, a.has, b.mint, b.has, old]);
  // The engine has it as it is right now.
  assert.deepEqual(await read(), [[pool, "SOL", "5000000000", BLOOD, "7000000", undefined]]);
  // Ten seconds later neither of the two can say what is in it.
  [layer, running] = [down, engine()];
  const { now } = Date;
  Date.now = () => now() + 11_000;
  try {
    assert.deepEqual(await read(), [[pool, "SOL", "5000000000", BLOOD, "7000000", true]]);
  } finally {
    Date.now = now;
  }
  await assert.rejects(onePool(pool), /cannot be read/);
});

test("a pool that nobody has ever opened is not there, and one that cannot be read is another matter", async () => {
  const none = await pools({ "/state/accounts": state(chain) }).get("pools/[address]", { address: pool });
  assert.deepEqual([none.status, none.body], [404, { error: "There is no pool at this address." }]);
  const lost = await pools({}).get("pools/[address]", { address: pool });
  assert.deepEqual([lost.status, lost.body], [502, { error: "The pool cannot be read right now." }]);
});

/** Who has the most of a coin: accounts with the owner and the amount of each. What programs have besides is `else`. */
const holding = (rows: [owner: string, amount: bigint][], other: Page = nothing): Page => (body) => {
  const [, config] = JSON.parse(body) as [string, { withContext?: boolean }];
  if (!config.withContext) return other(body);
  const data = ([owner, amount]: [string, bigint]) => Buffer.concat([new PublicKey(owner).toBuffer(), Buffer.from(new BigUint64Array([amount]).buffer)]).toString("base64");
  return { context: { slot: X }, value: { accounts: rows.map((row) => ({ pubkey: Keypair.generate().publicKey.toBase58(), account: { data: [data(row), "base64"], owner: "" } })) } };
};

test("pools of others that could not be looked for are looked for again right away", async () => {
  const [one, other] = [WSOL.toBase58(), BLOOD];
  // What the RPC says while it does not have every account yet.
  const refused: Page = () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32016, message: "Not every account is here yet." } });
  let list = refused;
  const { get, asked } = site({ "/state/accounts": state({ ...chain }), "/market/rpc/accounts": engine(), "/state/health": filed(true), "rpc getProgramAccountsV2": (body) => list(body) });
  const look = async () => {
    const { status, body } = await get("venues/[one]/[other]", { one, other });
    return [status, body.venues, asked.get("rpc getProgramAccountsV2")];
  };
  const [, , first] = await look();
  assert.ok(Number(first) > 0);
  assert.deepEqual(await look(), [502, undefined, first]);
  list = holding([[ME.toBase58(), 5n]]);
  const { now } = Date;
  Date.now = () => now() + 2_000;
  try {
    const [status, venues, all] = await look();
    assert.deepEqual([status, venues], [200, []]);
    assert.ok(Number(all) > Number(first));
  } finally {
    Date.now = now;
  }
});

test("a program is asked for a pool only if it has one, and only once, however long it takes", async () => {
  const RAYDIUM = "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1";
  const look = async (rows: [string, bigint][]) => {
    let long = 0;
    const list = holding(rows, (body) => (long++, mute(body)));
    const { get } = site({ "/state/accounts": state({ ...chain }), "/market/rpc/accounts": engine(), "/state/health": filed(true), "rpc getProgramAccountsV2": list });
    const { status, body } = await get("venues/[one]/[other]", { one: WSOL.toBase58(), other: BLOOD });
    return [status, body.venues, long];
  };
  assert.deepEqual(await look([[ME.toBase58(), 5n]]), [200, [], 0]);
  // One for each of the two places where the coin may stand in a pool.
  assert.deepEqual(await look([[ME.toBase58(), 50n], [RAYDIUM, 5n]]), [502, undefined, 2]);
});

test("our own servers are told that this site is asking, and nobody else is", async () => {
  const told: [string, string | null][] = [];
  const page = (name: string, answer: unknown): Page => (_, headers) => { told.push([name, headers!.get("x-send-key")]); return answer; };
  const { load } = site({
    ...{ "/live": page("/live", {}), "/market/state": page("/market/state", {}), "/state/health": page("/state/health", {}), "/state/accounts": page("/state/accounts", {}) },
    ...{ "rpc getSlot": page("the RPC", X), "rpc getEpochInfo": page("the RPC, away", new Response("", { status: 502 })) },
    "https://rpc.bloodclient.app/": page("the CDN", { jsonrpc: "2.0", id: 1, result: { epoch: 1 } }),
  });
  process.env.SEND_KEY = "a key of this verification";
  try {
    const { readNode, readMarket, readState, postState } = await load<typeof import("../src/lib/node.ts")>("lib/node.ts");
    const { rpc } = await load<typeof import("../src/lib/rpc.ts")>("lib/rpc.ts");
    await Promise.all([readNode("/live", 1), readMarket("/market/state", 1), readState("/state/health"), postState("/state/accounts", "[]"), rpc("getSlot")]);
    assert.deepEqual(told.map(([name]) => name).sort(), ["/live", "/market/state", "/state/accounts", "/state/health", "the RPC"]);
    assert.ok(told.every(([, key]) => key === "a key of this verification"));
    told.length = 0;
    assert.deepEqual(await rpc("getEpochInfo"), { epoch: 1 });
    assert.deepEqual(told.at(-1), ["the CDN", null]);
  } finally {
    delete process.env.SEND_KEY;
  }
});

// ---------------------------------------------------------------------------
// Who holds a coin
// ---------------------------------------------------------------------------

test("who holds a coin that the engine has not followed all the time stands in the accounts of the coin", async () => {
  const [wallet, other, pump] = [ME, Keypair.generate().publicKey, new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA")];
  const amm = Keypair.generate().publicKey;
  // The wallet has two accounts, and each of them has less than the pool.
  const inside: [PublicKey, bigint][] = [[amm, 500_000_000n], [wallet, 300_000_000n], [wallet, 250_000_000n], [other, 0n]];
  const cut = ([owner, amount]: (typeof inside)[number]) => slip(coin, owner, amount).subarray(32, 72).toString("base64");
  const list = { context: { slot: X }, value: { accounts: inside.map((one) => ({ pubkey: mine, account: { data: [cut(one), "base64"], owner: newer.toBase58() } })) } };
  const has = { ...chain, ...me, [amm.toBase58()]: { owner: pump.toBase58(), data: Buffer.alloc(301), lamports: 3_000_000 } };
  const told = (whole: number) => ({ whole, price: 0.25, supply: 1, wallets: [[other.toBase58(), 0, 1_000_000_000]] });
  const pages = (more: Record<string, Page>) => site({ "/state/accounts": state(has), "/market/rpc/accounts": engine(), "/state/health": filed(true), [`/market/holders/${BLOOD}`]: () => told(0), ...more });
  const holders = (home: ReturnType<typeof site>) => home.get("market/[...path]", { path: ["holders", BLOOD] });

  const { status, body } = await holders(pages({ "rpc getProgramAccountsV2": () => list }));
  assert.deepEqual([status, body.held, body.knownSlot, body.price], [200, 1, X, 0.25]);
  assert.ok(Number(body.supply) > 900_000_000);
  const empty = [null, null, null, null, null, null, 0];
  assert.deepEqual(body.wallets, [[wallet.toBase58(), 0, 550, ...empty, 2.5, null], [amm.toBase58(), 2, 500, ...empty, 0.003, "PumpSwap"]]);
  // An engine that knows them all is asked and nobody else, and what it says of some of them is still there if nobody else answers.
  const whole = pages({ [`/market/holders/${BLOOD}`]: () => told(1) });
  assert.deepEqual([(await holders(whole)).body, whole.asked.get("rpc getProgramAccountsV2")], [told(1), undefined]);
  assert.deepEqual((await holders(pages({}))).body, told(0));
  // It may not know the coin at all.
  const unheard = { [`/market/holders/${BLOOD}`]: () => new Response("", { status: 404 }) };
  assert.equal((await holders(pages({ ...unheard, "rpc getProgramAccountsV2": () => list }))).body.held, 1);
  assert.equal((await holders(pages(unheard))).status, 502);
  assert.equal((await holders(pages({ ...unheard, "/state/accounts": state({}) }))).status, 404);
});

test("the coins that the bank has locked are a lock among the holders, not a whale", async () => {
  const lock = "8uKzq9nHjHtuvGxMTRybhtrx9pqs4nXxpFyLhwDhduuK";
  const cut = (owner: PublicKey, amount: bigint) => slip(coin, owner, amount).subarray(32, 72).toString("base64");
  const list = { context: { slot: X }, value: { accounts: [cut(new PublicKey(lock), 400_000_000n), cut(ME, 300_000_000n)].map((data) => ({ pubkey: mine, account: { data: [data, "base64"], owner: newer.toBase58() } })) } };
  // The account that holds them is its own owner, so what stands there is a token account like any other.
  const has = { ...chain, ...me, [lock]: { owner: newer.toBase58(), data: slip(coin, new PublicKey(lock), 400_000_000n) } };
  const told = (whole: number) => ({ whole, supply: 1_000, wallets: [[lock, 0, 400, 0, 0, 0, 0, 0, 0, 0], [ME.toBase58(), 0, 300, 5, 0, 400, 0, 1, 0, 0]] });
  for (const whole of [0, 1]) {
    const home = site({ "/state/accounts": state(has), "/market/rpc/accounts": engine(), "/state/health": filed(true), "rpc getProgramAccountsV2": () => list, [`/market/holders/${BLOOD}`]: () => told(whole) });
    const { readOurHolders } = await home.load<typeof import("../src/lib/ours-read.ts")>("lib/ours-read.ts");
    const { body } = await home.get("market/[...path]", { path: ["holders", BLOOD] });
    assert.deepEqual(readOurHolders(body)?.map(({ address, kind, name, amount }) => [address, kind, name, amount]), [[lock, "lock", "Locked", 400], [ME.toBase58(), "wallet", null, 300]]);
  }
});

test("in the browser no answer is one thing, and a coin that nobody knows another one", async () => {
  const { load } = site({});
  let status = 404;
  globalThis.fetch = async () => new Response("null", { status });
  const { ourCoins, ourHolders, ourTrades, ourTrader, ourTraders, ourPools } = await load<typeof import("../src/lib/ours.ts")>("lib/ours.ts");
  const { fromOurs } = await load<typeof import("../src/lib/candles.ts")>("lib/candles.ts");
  const candles = () => fromOurs({ mint: BLOOD, step: "1m", what: "cap", unit: "usd" }, 100, null, new AbortController().signal);
  const all = [() => ourHolders(BLOOD), () => ourTraders(BLOOD), () => ourTrades(BLOOD), () => ourTrader(BLOOD, STRANGER), () => ourPools(BLOOD), candles];
  for (const ask of all) assert.equal(await ask(), null);
  status = 502;
  for (const ask of all) await assert.rejects(ask, /says 502/);
  assert.equal(await ourCoins("new"), null);
});

test("a chart says that there are no candles only if somebody has said so", async () => {
  const { load } = site({});
  const { follow } = await load<typeof import("../src/components/market/chart/follow.ts")>("components/market/chart/follow.ts");
  Object.assign(globalThis, { document: { hidden: false, addEventListener() {}, removeEventListener() {} } });
  const drawing = { holds: () => 100, show() {}, clear() {}, add() {}, dig() {}, edge() {}, near: false };
  const said = async (answer: Response) => {
    globalThis.fetch = async () => answer;
    const states: string[] = [];
    const { stop } = follow(drawing as never, new Map(), { mint: BLOOD, step: "1m", what: "cap", unit: "usd" }, () => null, (state) => states.push(state));
    await new Promise((done) => setTimeout(done, 20));
    stop();
    return states;
  };
  try {
    assert.deepEqual(await said(new Response("", { status: 503 })), ["lost"]);
    assert.deepEqual(await said(new Response("", { status: 404 })), ["none"]);
    assert.deepEqual(await said(Response.json({ whole: true, candles: [[1_798_600_000, 1, 1, 1, 1, 1]] })), ["there"]);
  } finally {
    Reflect.deleteProperty(globalThis, "document");
  }
});

// ---------------------------------------------------------------------------
// Prices that the engine does not know
// ---------------------------------------------------------------------------

/** The pool that says what a SOL costs. The root of its price is a quarter, and SOL has a thousand times the units of a dollar. */
const solPool = (): Has => {
  const data = Buffer.alloc(1_544);
  [WSOL, new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")].forEach((key, i) => key.toBuffer().copy(data, 73 + i * 32));
  data.writeBigUInt64LE(1n << 62n, 253);
  return { "3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv": { owner: "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK", data } };
};
const STRANGER = "8Nushf96rj4Sk9B1YkGP67mgfJpXrqp8gEyogQeepump";
const quiet = [null, 0, 0, 0, 0, 0, null, null];
/** A row of the engine. Those of an older one end after 26 cells. */
const row = (mint: string, [price, own, inside]: (number | null)[] = [null, null, null], cells = 29) =>
  [mint, "Coin", "COIN", 0, price, own, 1_000_000_000, inside, null, null, null, null, 100, 1_798_500_000, null, null, null, 0, 0, 0, 1_798_600_000, quiet, quiet, quiet, quiet, quiet, 1_798_500_000, 487_000_000, 1_798_500_000].slice(0, cells);
const rows = (...all: unknown[][]): Page => () => ({ at: 1_798_600_000, since: 1_798_400_000, sol: null, rows: all });
const both = `${STRANGER},${BLOOD}`;
const asOf = (pages: Record<string, Page>) => {
  const home = site({ "/state/accounts": state({ ...chain, ...solPool() }), "/market/rpc/accounts": engine(), ...pages });
  return { ...home, of: async () => (await home.get("market/[...path]", { path: ["of", both] })).body.rows as (number | null)[][] };
};

test("our coin has its price from its pool while the engine has none, and every other coin has none", async () => {
  const [ours, other] = await asOf({ [`/market/of/${both}`]: rows(row(BLOOD), row(STRANGER)) }).of();
  assert.ok(ours[5]! > 0 && ours[7]! > 0);
  assert.equal(ours[4], ours[5]! * 62.5);
  assert.equal(ours[27], X);
  assert.ok(Math.abs(ours[26]! - Date.now() / 1000) < 60);
  assert.deepEqual([other[4], other[5], other[7], other[26], other[27]], [null, null, null, 1_798_500_000, 487_000_000]);
  // An engine that cannot tell until when its price was true.
  const [old] = await asOf({ [`/market/of/${both}`]: rows(row(BLOOD, [9, 9, 9], 26), row(STRANGER, [9, 9, 9], 26)) }).of();
  assert.deepEqual([old[4], old[5], old.length], [ours[4], ours[5], 26]);
});

test("a price of the engine stands as it is, and without the pool there is none", async () => {
  const running = asOf({ [`/market/of/${both}`]: rows(row(BLOOD, [0.3, 0.005, 20_000]), row(STRANGER, [0.2, 0.003, 9_000])) });
  assert.deepEqual((await running.of())[0].slice(4, 8), [0.3, 0.005, 1_000_000_000, 20_000]);
  assert.equal(running.asked.get("/state/accounts"), undefined);
  for (const page of [down, state(chain)]) {
    const [ours] = await asOf({ [`/market/of/${both}`]: rows(row(BLOOD)), "/state/accounts": page }).of();
    assert.deepEqual([ours[4], ours[5], ours[7]], [null, null, null]);
  }
});

test("while the engine starts again the page of a coin stands as it was, and our coin has its price of now", async () => {
  let away = false;
  const said = (page: Page): Page => (body, headers) => (away ? down(body, headers) : page(body, headers));
  const candles = `/market/candles/${STRANGER}/60/500`;
  const { get, of } = asOf({
    [`/market/of/${both}`]: said(rows(row(BLOOD, [9, 0.15, 9]), row(STRANGER, [0.25, 0.004, 9_000]))),
    [`/market/trades/${STRANGER}`]: said(() => ({ at: 1, trades: [[1]] })),
    [candles]: said(() => ({ whole: 1, supply: 1_000_000_000, sol: 60, candles: [[1_798_600_020, 1, 2, 1, 2, 5, 60]] })),
  });
  const look = async () => {
    const [head, trades, chart] = [await of(), await get("market/[...path]", { path: ["trades", STRANGER] }), await get("candles/[mint]", { mint: STRANGER })];
    return { ours: head[0][4]!, other: head[1].slice(4, 8), trades: trades.status, chart: [chart.status, (chart.body.candles as unknown[]).length], keep: [trades, chart].map(({ headers }) => headers.get("cache-control")!.includes("stale-if-error=600")) };
  };
  const running = await look();
  assert.deepEqual(running, { ours: 9, other: [0.25, 0.004, 1_000_000_000, 9_000], trades: 200, chart: [200, 1], keep: [true, true] });
  away = true;
  const { now } = Date;
  try {
    Date.now = () => now() + 300_000;
    const { ours, ...rest } = await look();
    assert.deepEqual({ ...rest, ours: 9 }, running);
    // Out of its pool, with a SOL at 62.50 dollars there.
    assert.ok(ours > 0 && ours < 1, `${ours}`);
    Date.now = () => now() + 700_000;
    assert.deepEqual([(await get("market/[...path]", { path: ["of", both] })).status, (await get("candles/[mint]", { mint: STRANGER })).status], [503, 503]);
    away = false;
    assert.deepEqual(await look(), running);
  } finally {
    Date.now = now;
  }
});

test("the coin of the site has its price even if the engine is away", async () => {
  const { get } = site({ "/state/accounts": state({ ...chain, ...solPool() }) });
  const { body } = await get("coin", {});
  const coin = body.coin as { mint: string; price: number; cap: number; stage: string };
  assert.deepEqual([coin.mint, coin.stage], [BLOOD, "pool"]);
  assert.ok(coin.price > 0 && coin.cap > coin.price * 1_000_000);
});

test("a token has the price that the engine knows, ours that of its pool, and a coin that nobody follows has none", async () => {
  const priced = async (mint: string, page: unknown[]) => {
    const { get } = asOf({ "/market/new": rows(), [`/market/of/${mint}`]: rows(page) });
    const { status, body } = await get("tokens/[mint]", { mint });
    return [status, (body.token as { price: number | null }).price] as const;
  };
  assert.deepEqual(await priced(STRANGER, row(STRANGER, [0.25, 0.004, 9_000])), [200, 0.25]);
  assert.deepEqual(await priced(STRANGER, row(STRANGER)), [200, null]);
  const [status, price] = await priced(BLOOD, row(BLOOD));
  assert.ok(status === 200 && price! > 0);
});

// ---------------------------------------------------------------------------
// The list of tokens and the search in it
// ---------------------------------------------------------------------------

test("the tokens that everybody knows are listed even if our node is down", async () => {
  const { status, body } = await site({}).get("tokens", {});
  const symbols = (body.tokens as { symbol: string }[]).map(({ symbol }) => symbol);
  assert.equal(status, 200);
  assert.deepEqual(symbols.slice(0, 3), ["SOL", "USDC", "USDT"]);
  assert.ok(symbols.includes("$BLOOD") && symbols.length >= 10);
});

test("a search that nobody can answer does not say that there is no such token", async () => {
  const search = (pages: Record<string, Page>, q: string) => site(pages).get("tokens/search", {}, `?q=${q}`);
  const lost = await search({}, "nothing");
  assert.deepEqual([lost.status, lost.body], [502, { error: "The search does not answer right now." }]);
  const none = await search({ "/market/find/*": () => ({ at: 1, since: 1, sol: 60, rows: [] }) }, "nothing");
  assert.deepEqual([none.status, none.body], [200, { tokens: [], source: "blood-svm" }]);
  // An address, which is read from the chain.
  const mint = Keypair.generate().publicKey.toBase58();
  assert.equal((await search({}, mint)).status, 502);
  const no = await search({ "/state/accounts": state(chain) }, mint);
  assert.deepEqual([no.status, no.body.tokens], [200, []]);
  assert.deepEqual(((await search({ "/state/accounts": state(chain) }, BLOOD)).body.tokens as { mint: string }[]).map((token) => token.mint), [BLOOD]);
});
