import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { AddressLookupTableAccount, ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionInstruction, VersionedTransaction } from "@solana/web3.js";
import { TOKEN, WSOL } from "../src/lib/amm.ts";
import type { Get } from "../src/lib/book.ts";
import type { LaunchForm } from "../src/lib/launchpad-form.ts";
import { type FirstBuy, type Paper, put, writeDown } from "../src/lib/pad/build.ts";
import { close, isLarge, messageV0, messageV1, open, transactionV1, V0_BYTES, V1_BYTES } from "../src/lib/pad/message.ts";
import { bornWith } from "../src/lib/pad/pair-read.ts";
import { splitOf } from "../src/lib/pad/pump.ts";
import { inTable } from "../src/lib/pad/table.ts";
import { HOUSE } from "../src/lib/pad/terms.ts";
import { FEES, PUMP, PUMP_SWAP } from "../src/lib/pump-trade.ts";
import { buyThrough, wayTo } from "../src/lib/pump-way.ts";
import { type Phantom, withPhantom } from "./phantom.ts";
import { type Page, site } from "./site.ts";

// A launch from the form to the chain: how it is put together for a wallet, what the wallet is asked, and what is said of the end.

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

type Accounts = Record<string, [owner: string, length: number, data: string]>;
const read = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")) as { accounts: Accounts; coins: { mint: string; what: string }[] };
const { accounts: ways, coins } = read("pump-way");
const accounts: Accounts = { ...read("pump").accounts, ...ways };
const bytesOf = (key: string) => Buffer.concat([Buffer.from(accounts[key][2], "base64")], accounts[key][1]);
const chain: Get = async (keys) => keys.map(String).map((key) => (accounts[key] ? { owner: accounts[key][0], data: bytesOf(key) } : null));

const SOL = WSOL.toBase58();
const [BLOOD, USDC, ZEC] = ["SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS"];
/** Two tokens that are no coins of pump.fun. Nothing of them counts here but how many places they have. */
for (const [mint, decimals] of [[USDC, 6], [ZEC, 8]] as const) {
  const data = Buffer.alloc(82);
  data.set([decimals, 1], 44);
  accounts[mint] = [TOKEN.toBase58(), 82, data.toString("base64")];
}
const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const [user, rest] = [Keypair.generate(), Keypair.generate()];
/** The longest that a coin may be called, at an address of our own server. */
const TEXT = { name: "A name that is 32 bytes long....", symbol: "TENLETTERS", uri: "https://node.bloodclient.app/m/abcd1234" };
const table = () => {
  const addresses = inTable(Array.from({ length: 8 }, () => Keypair.generate().publicKey));
  return new AddressLookupTableAccount({ key: Keypair.generate().publicKey, state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses } });
};
const TABLE = table();
const paper = (kind: Partial<Paper>): Paper => ({ user: user.publicKey, large: true, adds: true, tables: [], price: 100_000, ...kind });

/** A launch with this pair, and with a first buy of so many lamports. */
async function plan(on: Paper, pair: string, lamports = 0n, memo: string | null = null, plus: Partial<FirstBuy> = {}) {
  const mint = Keypair.generate().publicKey;
  const born = await bornWith(new PublicKey(pair), chain);
  const way = wayTo({ ...born.coin, mint: mint.toBase58() }, SOL)!;
  const first = lamports ? { way, amount: lamports, out: buyThrough(way, lamports)!.out, slips: { beside: 500, alone: 1_500 }, swaps: [], ...plus } : null;
  return put(on, { mint, user: user.publicKey, ...TEXT, born, rest: rest.publicKey }, first, memo);
}
const programs = (steps: TransactionInstruction[]) => steps.map(({ programId }) => programId.toBase58());
const lengths = (on: Paper, steps: TransactionInstruction[][]) => steps.map((one) => writeDown(on, one)!.length);

test("a wallet that signs the long kind launches in one transaction: the coin, its split and the first buy, or nothing", async () => {
  for (const pair of [SOL, BLOOD, ...coins.map(({ mint }) => mint)]) {
    const on = paper({ adds: false });
    const launch = await plan(on, pair, 5_000_000n, `blood:pad burn ${BLOOD}`);
    assert.ok(launch, pair);
    const { steps, coin, split, buy } = launch;
    assert.deepEqual([steps.length, coin, split, buy], [1, 0, 0, 0], pair);
    const order = programs(steps[0]);
    assert.deepEqual(order.slice(0, 2), [PUMP.toBase58(), FEES.toBase58()]);
    assert.ok(order.indexOf(FEES.toBase58(), 2) < order.findLastIndex((one) => [PUMP, PUMP_SWAP].some((program) => program.toBase58() === one)), "nobody buys before the split stands");
    assert.ok(lengths(on, steps)[0] <= V1_BYTES);
  }
});

test("where the chain does not run that many instructions at once, the first buy comes right behind the coin and its split", async () => {
  // 64 of them, and the checks of a wallet count like any other. Every curve that a buy sells out takes two more.
  const deep = "D4fdYThQU2tn45DM9q48vdxw7jWXZskEnEV85RAcpump";
  for (const [adds, lamports, count] of [[false, 5_000_000n, 1], [true, 5_000_000n, 2], [false, 500_000_000n, 2]] as const) {
    const { steps, coin, split, buy } = (await plan(paper({ adds }), deep, lamports))!;
    assert.deepEqual([steps.length, coin, split, buy], [count, 0, 0, count - 1]);
  }
  for (const pair of [SOL, BLOOD]) for (const lamports of [500_000_000n, 200_000_000_000n]) assert.equal((await plan(paper({}), pair, lamports))!.steps.length, 1);
});

test("the split has our wallet first with a fifth, and one address with all the rest", async () => {
  const { steps } = (await plan(paper({}), BLOOD))!;
  const { data } = steps[0].filter(({ programId }) => programId.equals(FEES))[1];
  assert.equal(data.readUInt32LE(8), 2);
  const share = (i: number) => [new PublicKey(data.subarray(12 + 34 * i, 44 + 34 * i)).toBase58(), data.readUInt16LE(44 + 34 * i)];
  assert.deepEqual([share(0), share(1)], [[HOUSE, 2_000], [rest.publicKey.toBase58(), 8_000]]);
});

test("a wallet that signs only the short kind gets as few as it can, the split beside the coin", async () => {
  for (const adds of [false, true]) {
    const on = paper({ large: false, adds, tables: [TABLE] });
    for (const pair of [SOL, BLOOD, USDC, ZEC]) {
      const bare = (await plan(on, pair))!;
      assert.deepEqual([bare.steps.length, bare.coin, bare.split, bare.buy], [1, 0, 0, null], pair);
      assert.ok(lengths(on, bare.steps).every((length) => length <= V0_BYTES));
    }
    for (const pair of [SOL, BLOOD]) {
      const { steps, coin, split, buy } = (await plan(on, pair, 500_000_000n))!;
      assert.ok(steps.length <= 2 && coin === 0 && split === 0 && buy === steps.length - 1, pair);
      // The program of the checks once, and a line for the wallet and for each token account of its own that changes.
      const checks = adds ? 32 + 31 * 3 : 0;
      assert.ok(lengths(on, steps).every((length) => length + checks <= V0_BYTES), `${pair}: ${lengths(on, steps)}`);
    }
  }
  assert.equal(await plan(paper({ large: false }), BLOOD), null, "without our table it is too long");
});

test("what becomes of the fees is said beside the split where there is room, and never costs a transaction more", async () => {
  const words = `blood:pad burn ${BLOOD}`;
  for (const large of [true, false]) {
    const on = paper({ large, adds: false, tables: [TABLE] });
    for (const lamports of [0n, 500_000_000n]) {
      const [without, noted] = [(await plan(on, BLOOD, lamports))!, (await plan(on, BLOOD, lamports, words))!];
      assert.equal(noted.steps.length, without.steps.length);
      const at = noted.steps.findIndex((steps) => programs(steps).includes(MEMO));
      assert.ok(at >= noted.split);
      assert.equal(noted.steps[at].at(-1)!.data.toString(), words);
    }
  }
});

test("a swap in front of a first buy goes into the same transaction only where all of it fits", async () => {
  const swap = (bytes: number) => [new TransactionInstruction({ programId: PUMP_SWAP, keys: Array.from({ length: 20 }, () => ({ pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true })), data: Buffer.alloc(bytes) })];
  const { steps, coin, split, buy } = (await plan(paper({}), BLOOD, 500_000_000n, null, { swaps: [swap(100)] }))!;
  assert.deepEqual([steps.length, coin, split, buy], [2, 1, 1, 1]);
  assert.ok(programs(steps[0]).includes(PUMP_SWAP.toBase58()), "first the money for it, then the coin with its split and the buy");
});

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

const isSigned = (message: Uint8Array, signature: Uint8Array, by: PublicKey) =>
  verify(null, message, createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), by.toBuffer()]), format: "der", type: "spki" }), signature);

test("a transaction of either kind is opened, signed by several keys one after the other, and closed again", () => {
  const mint = Keypair.generate();
  const steps = [SystemProgram.createAccount({ fromPubkey: user.publicKey, newAccountPubkey: mint.publicKey, lamports: 1, space: 0, programId: PUMP })];
  const hash = rest.publicKey.toBase58();
  for (const bytes of [transactionV1(messageV1(user.publicKey, hash, steps, { units: 1, tip: 1n })), new VersionedTransaction(messageV0(user.publicKey, hash, steps, [])).serialize()]) {
    const large = isLarge(bytes);
    const first = open(bytes);
    first.sign([user]);
    const second = open(close(first));
    second.sign([mint]);
    const last = close(second);
    assert.equal(last.length, bytes.length);
    assert.equal(isLarge(last), large);
    const { message, signatures } = open(last);
    assert.ok(isSigned(message.serialize(), signatures[0], user.publicKey) && isSigned(message.serialize(), signatures[1], mint.publicKey));
    // What is signed is in front of the signatures of the long kind, and behind those of the short one.
    const signed = Buffer.from(message.serialize());
    assert.ok(large ? signed.equals(last.subarray(0, signed.length)) : signed.equals(last.subarray(last.length - signed.length)));
  }
});

// ---------------------------------------------------------------------------
// From the form to the chain
// ---------------------------------------------------------------------------

const lines = (body: string) => body.split("\n").filter(Boolean);
const state: Page = (body) => ({
  slot: 487_700_000,
  exactSlot: 487_700_000,
  accounts: lines(body).map((key) => ({
    account: accounts[key] ? { dataBase64: bytesOf(key).toString("base64"), executable: false, lamports: 1, owner: accounts[key][0], space: accounts[key][1] } : null,
    changedSlot: 487_700_000, exact: true, known: true, partial: false, slot: 487_700_000, stale: false, sure: true,
  })),
});
const engine: Page = (body) => ({ slot: 487_700_300, ready: false, accounts: lines(body).map(() => ({ account: null, known: false, sure: false, slot: 0, stale: true })) });
const rows: Page = () => ({ at: 1_798_600_000, since: 1_798_400_000, sol: 60, rows: [] });
const nobody: Page = () => new Response(JSON.stringify({ found: false }), { status: 404 });
const NODE_PAGES = { "/state/accounts": state, "/market/rpc/accounts": engine, "/market/of/*": rows, "/market/new": rows, "/market/rpc/asset/*": nobody, "/market/about/*": nobody };

type Run = { err: unknown; logs: string[]; unitsConsumed: number };
/** What the made-up world does. Each launch gets its own. */
interface World extends Omit<Phantom, "user"> {
  /** How the trial ends, once for each transaction. */
  trial?: (count: number) => Run[] | null;
  /** How the transactions end on the chain, in their order. One that is "gone" was never seen, and its time is up. */
  ends?: ("done" | "failed" | "gone")[];
  form?: Partial<LaunchForm>;
  /** Further tries on the same page, and what is different in each. */
  more?: Partial<LaunchForm>[];
}

const fine = (count: number): Run[] => Array.from({ length: count }, () => ({ err: null, logs: [], unitsConsumed: 300_000 }));
let copies = 0;

/** Runs a whole launch of the site as it is, in a browser, with a wallet and a node that are made up. */
async function launched({ versions, signs, trial = fine, ends = [], form, more = [] }: World) {
  const home = site(NODE_PAGES);
  const nodeFetch = globalThis.fetch;
  const [sent, posted, tried]: [VersionedTransaction[], { path: string; body: unknown }[], string[][]] = [[], [], []];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const path = url.replace("https://node.bloodclient.app", "");
    const pair = /^\/api\/launchpad\/pairs\/(.+)$/.exec(url);
    if (pair) return home.open("launchpad/pairs/[mint]", { mint: pair[1] });
    if (path === "/shelf/picture") return (posted.push({ path, body: init!.body }), Response.json({ picture: `https://node.bloodclient.app/i/${"0".repeat(40)}.png` }));
    if (path === "/shelf/coin") return (posted.push({ path, body: JSON.parse(String(init!.body)) }), Response.json({ uri: TEXT.uri }));
    if (path === "/pad/wallet") return (posted.push({ path, body: JSON.parse(String(init!.body)) }), Response.json({ address: rest.publicKey.toBase58() }));
    if (url === "/api/send") {
      const transaction = open(Buffer.from((JSON.parse(String(init!.body)) as { transaction: string }).transaction, "base64"));
      sent.push(transaction);
      return Response.json({ signature: "handed in", by: "node" });
    }
    if (url.startsWith("/api/tx/")) {
      const end = ends[sent.length - 1] ?? "done";
      if (end === "gone") return Response.json({ status: "pending", node: { leaders: 0, over: true } });
      return Response.json(end === "done" ? { status: "done", slot: 7, node: { leaders: 3, slot: 7, ms: 100, over: false } } : { status: "failed", error: "The price moved too far.", node: null });
    }
    if (url.includes("blockhash")) return Response.json({ blockhash: Keypair.generate().publicKey.toBase58(), open: true });
    const question = path === "/state/rpc" ? (JSON.parse(String(init!.body)) as { id: number; method: string; params: [string & { encodedTransactions: string[] }] }) : null;
    if (question?.method.startsWith("simulate")) tried.push(question.params[0].encodedTransactions ?? [question.params[0]]);
    if (question?.method === "simulateTransaction") {
      const [run] = trial(1) ?? [];
      return Response.json(run ? { jsonrpc: "2.0", id: question.id, result: { value: { ...run, accounts: [null] } } } : { jsonrpc: "2.0", id: question.id, error: { code: -32_000, message: "Nobody can run it." } });
    }
    if (question?.method === "simulateBundle") {
      const runs = trial(question.params[0].encodedTransactions.length);
      return Response.json(runs ? { jsonrpc: "2.0", id: question.id, result: { value: { summary: "succeeded", transactionResults: runs } } } : { jsonrpc: "2.0", id: question.id, error: { code: -32_000, message: "Nobody can run it." } });
    }
    return nodeFetch(input, init);
  }) as typeof fetch;

  const steps: string[] = [];
  const copy = `launch-${++copies}`;
  const load = <T,>(path: string) => import(`${new URL(`../src/${path}`, import.meta.url).href}?copy=${copy}`) as Promise<T>;
  return withPhantom({ user, versions, signs }, async (asked) => {
    const { chooseWallet, findWallets, wallet } = await load<typeof import("../src/lib/wallet.ts")>("lib/wallet.ts");
    findWallets();
    await chooseWallet("phantom");
    assert.equal(wallet.get().address, user.publicKey.toBase58());
    const { launch, Unsure } = await load<typeof import("../src/lib/pad/launch.ts")>("lib/pad/launch.ts");
    const picture = new File([new Uint8Array([1, 2, 3])], "coin.png", { type: "image/png" });
    const wish: LaunchForm = { name: TEXT.name, symbol: TEXT.symbol, description: "A coin.", website: "", x: "https://x.com/coin", telegram: "", picture, sol: 0.5, pair: SOL, fees: "creator", burn: null, ...form };
    const tries = [];
    for (const other of [{}, ...more]) {
      tries.push(await launch({ ...wish, ...other }, (step) => steps.push(step)).then(
        (out) => ({ out, error: null, unsure: false }),
        (error: Error) => ({ out: null, error, unsure: error instanceof Unsure }),
      ));
    }
    return { ...tries.at(-1)!, tries, steps, sent, asked, posted, tried };
  });
}

/** The new coin's address, out of the transaction that makes it. */
const mintIn = ({ message }: VersionedTransaction) => message.staticAccountKeys[1].toBase58();
const both = (transaction: VersionedTransaction) => {
  const signed = transaction.message.serialize();
  return transaction.signatures.every((signature, i) => isSigned(signed, signature, transaction.message.staticAccountKeys[i]));
};

test("a launch with a wallet that signs the long kind: one question, one transaction, signed by the wallet and by the coin", async () => {
  const { out, error, steps, sent, asked, posted } = await launched({ versions: ["legacy", 0, 1] });
  assert.equal(error, null);
  assert.deepEqual([steps, asked, sent.length], [["signing", "sending"], [1], 1]);
  assert.equal(out!.mint, mintIn(sent[0]));
  assert.ok(both(sent[0]));
  assert.deepEqual(posted.map(({ path }) => path), ["/shelf/picture", "/shelf/coin"]);
  assert.deepEqual(posted[1].body, { mint: out!.mint, name: TEXT.name, symbol: TEXT.symbol, description: "A coin.", image: `https://node.bloodclient.app/i/${"0".repeat(40)}.png`, website: "", twitter: "https://x.com/coin", telegram: "" });
  // What it used in the trial, and room for the checks of the wallet.
  assert.ok(Buffer.from(sent[0].message.serialize()).includes(Buffer.from(new Uint32Array([500_000]).buffer)));
});

test("the fees of a coin that burns or pays its holders go to a wallet that our server holds, asked for with the coin's own address", async () => {
  for (const [form, burn] of [[{ fees: "holders", burn: null }, null], [{ fees: "burn", burn: BLOOD }, BLOOD], [{ fees: "burn", burn: "self" }, "own"]] as const) {
    const { out, posted, sent } = await launched({ versions: [1], form: { ...form, pair: BLOOD } });
    const { mint } = out!;
    const coin = burn === "own" ? mint : burn;
    assert.deepEqual(posted.find(({ path }) => path === "/pad/wallet")!.body, { mint, pair: BLOOD, fees: form.fees, burn: coin });
    const bytes = Buffer.from(sent[0].message.serialize());
    assert.ok(bytes.includes(rest.publicKey.toBuffer()), "it stands in the split");
    assert.ok(bytes.includes(Buffer.from(["blood:pad", form.fees, ...(coin ? [coin] : [])].join(" "))));
    assert.ok(sent[0].message.staticAccountKeys.some((key) => key.equals(splitOf(new PublicKey(mint)))));
  }
});

test("our server gets nothing before it is known that the wallet signs the launch and can pay for it", async () => {
  const poor = () => [{ err: { InstructionError: [0, { Custom: 1 }] }, logs: ["Transfer: insufficient lamports 5, need 10"], unitsConsumed: 1 }];
  for (const form of [{ fees: "creator", burn: null }, { fees: "holders", burn: null }, { fees: "burn", burn: "self" }] as const) {
    const short = await launched({ versions: ["legacy", 0], form: { ...form, pair: BLOOD } });
    assert.deepEqual([short.error!.message, short.posted], ["Phantom cannot sign this one yet. Use the Blood Instant Wallet.", []]);
    const empty = await launched({ versions: [1], trial: poor, form: { ...form, pair: BLOOD } });
    assert.deepEqual([empty.error!.message, empty.posted], ["There is not enough in your wallet for this, fees included.", []]);
  }
});

test("that is found out with a launch that is as long as the real one, and nothing of it is signed", async () => {
  for (const pair of [SOL, BLOOD]) {
    const { sent, tried, posted } = await launched({ versions: [1], form: { pair, fees: "burn", burn: BLOOD } });
    assert.deepEqual(posted.map(({ path }) => path), ["/shelf/picture", "/shelf/coin", "/pad/wallet"]);
    const [before, after] = tried.map(([text]) => Buffer.from(text, "base64"));
    assert.deepEqual([tried.length, before.length], [2, after.length]);
    // The launcher stands in for the coin's wallet, so nobody else could ever get the fees.
    const [wallet, link] = [rest.publicKey.toBuffer(), Buffer.from(TEXT.uri)];
    assert.deepEqual([before, after, Buffer.from(sent[0].message.serialize())].map((bytes) => [bytes.includes(wallet), bytes.includes(link)]), [[false, false], [true, true], [true, true]]);
  }
});

test("another try takes up what the last one has left with our server", async () => {
  const says = (...no: boolean[]) => (transaction: VersionedTransaction) => {
    if (no.shift()) throw new Error("User rejected the request.");
    transaction.sign([user]);
    return transaction;
  };
  const form = { pair: BLOOD, fees: "holders", burn: null } as const;
  const paths = (posted: { path: string }[]) => posted.map(({ path }) => path);
  const mints = (posted: { path: string; body: unknown }[]) => posted.filter(({ path }) => path === "/pad/wallet").map(({ body }) => (body as { mint: string }).mint);

  const same = await launched({ versions: [1], form, signs: says(true, false, false), more: [{}, {}] });
  assert.deepEqual(same.tries.map(({ error }) => error?.message), ["You said no in your wallet.", undefined, undefined]);
  assert.deepEqual(paths(same.posted), ["/shelf/picture", "/shelf/coin", "/pad/wallet", "/pad/wallet", "/shelf/coin", "/pad/wallet"]);
  const [first, second, third] = mints(same.posted);
  assert.equal(first, second, "the wallet that is there already is taken");
  assert.deepEqual(same.sent.map(mintIn), [second, third]);
  assert.notEqual(second, third, "a coin that was sent has its address for itself");

  // The text says which coin it is for, so another coin brings it again.
  assert.deepEqual(same.posted.filter(({ path }) => path === "/shelf/coin").map(({ body }) => (body as { mint: string }).mint), [first, third]);

  // Another name is another text, and another choice for the fees another wallet and another coin. The picture stays.
  const other = await launched({ versions: [1], form, signs: says(true, true, false), more: [{ name: "Another" }, { fees: "burn", burn: BLOOD }] });
  assert.deepEqual(paths(other.posted), ["/shelf/picture", "/shelf/coin", "/pad/wallet", "/shelf/coin", "/pad/wallet", "/shelf/coin", "/pad/wallet"]);
  const [one, two, three] = mints(other.posted);
  assert.deepEqual([one === two, two === three], [true, false]);
});

test("what was handed in is not sent again for ten minutes, and after that it is", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_798_700_000_000 });
  const { keepFiles } = (await import(`${new URL("../src/lib/pad/files.ts", import.meta.url).href}?copy=files`)) as typeof import("../src/lib/pad/files.ts");
  const sent: string[] = [];
  let refuses = false;
  t.mock.method(globalThis, "fetch", (async (url: string) => {
    const what = url.slice(url.lastIndexOf("/") + 1);
    sent.push(what);
    if (what === "picture") return Response.json({ picture: "https://node.bloodclient.app/i/a.png" });
    return refuses ? Response.json({ error: "The picture has to be uploaded here first." }, { status: 400 }) : Response.json({ uri: TEXT.uri });
  }) as typeof fetch);
  const form: LaunchForm = { name: "a", symbol: "b", description: "", website: "", x: "", telegram: "", picture: new File(["a"], "a.png"), sol: 0, pair: SOL, fees: "creator", burn: null };
  const now = async (mint = "one") => {
    sent.length = 0;
    const where = await keepFiles(form, mint).catch((error: Error) => error.message);
    return [where, ...sent];
  };
  assert.deepEqual(await now(), [TEXT.uri, "picture", "coin"]);
  assert.deepEqual(await now(), [TEXT.uri]);
  t.mock.timers.setTime(1_798_700_000_000 + 599_000);
  assert.deepEqual(await now(), [TEXT.uri]);
  assert.deepEqual(await now("two"), [TEXT.uri, "coin"], "another coin");
  t.mock.timers.setTime(1_798_700_000_000 + 600_000);
  assert.deepEqual(await now(), [TEXT.uri, "picture", "coin"]);
  // Our server may have lost the picture. Then the next try brings everything.
  refuses = true;
  assert.deepEqual(await now("three"), ["The picture has to be uploaded here first.", "coin"]);
  refuses = false;
  assert.deepEqual(await now("three"), [TEXT.uri, "picture", "coin"]);
});

test("a wallet may add checks of its own: the coin signs what comes back", async () => {
  const check = new TransactionInstruction({ programId: new PublicKey("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95"), keys: [], data: Buffer.from([1, 2, 3]) });
  let was = "";
  const { out, error, sent } = await launched({
    versions: [1],
    signs: (transaction) => {
      was = mintIn(transaction);
      // Built anew, as a wallet does it: the same steps and one more, with nobody's signature but its own.
      const { message } = transaction;
      const steps = message.compiledInstructions.map(({ programIdIndex, accountKeyIndexes, data }) => new TransactionInstruction({
        programId: message.staticAccountKeys[programIdIndex],
        keys: [...accountKeyIndexes].map((i) => ({ pubkey: message.staticAccountKeys[i], isSigner: message.isAccountSigner(i), isWritable: message.isAccountWritable(i) })),
        data: Buffer.from(data),
      }));
      const again = open(transactionV1(messageV1(user.publicKey, message.recentBlockhash, [...steps, check], { units: 700_000, tip: 1n })));
      again.sign([user]);
      return again;
    },
  });
  assert.equal(error, null);
  assert.equal(out!.mint, was);
  assert.ok(both(sent[0]) && sent[0].message.staticAccountKeys.some((key) => key.equals(check.programId)));
});

test("what the chain would refuse is said before the wallet opens", async () => {
  const poor = () => [{ err: { InstructionError: [0, { Custom: 1 }] }, logs: ["Transfer: insufficient lamports 5, need 10"], unitsConsumed: 1 }];
  const { error, asked, steps } = await launched({ versions: [1], trial: poor });
  assert.deepEqual([asked, steps], [[], []]);
  assert.equal(error!.message, "There is not enough in your wallet for this, fees included.");
});

test("without a trial it is launched all the same, with all the room that there is", async () => {
  const { error, sent } = await launched({ versions: [1], trial: () => null });
  assert.equal(error, null);
  assert.ok(Buffer.from(sent[0].message.serialize()).includes(Buffer.from(new Uint32Array([1_400_000]).buffer)));
});

test("a no in the wallet and a wallet that cannot sign it are one sentence each, and nothing is sent", async () => {
  const no = await launched({ versions: [1], signs: () => { throw new Error("User rejected the request."); } });
  assert.deepEqual([no.error!.message, no.sent.length, no.unsure], ["You said no in your wallet.", 0, false]);
  const short = await launched({ versions: ["legacy", 0], form: { pair: BLOOD } });
  assert.deepEqual([short.error!.message, short.asked, short.sent.length], ["Phantom cannot sign this one yet. Use the Blood Instant Wallet.", [], 0]);
});

test("a coin that did not come out is told from one that nobody can say anything about", async () => {
  const failed = await launched({ versions: [1], ends: ["failed"] });
  assert.deepEqual([failed.error!.message, failed.unsure], ["Your coin did not come out. The price moved too far.", false]);
  const gone = await launched({ versions: [1], ends: ["gone"] });
  assert.deepEqual([gone.error!.message, gone.unsure], ["Nobody can say yet whether your coin is there. Look at it before you try again.", true]);
  assert.equal((gone.error as unknown as { mint: string }).mint, mintIn(gone.sent[0]));
});

test("a launch in two transactions: signed with one question, sent one after the other, and the coin is never said to be missing", async () => {
  // Four coins below this one, and a wallet that may add checks: that is too much for one.
  const form = { pair: "D4fdYThQU2tn45DM9q48vdxw7jWXZskEnEV85RAcpump" };
  const good = await launched({ versions: [1], form });
  assert.deepEqual([good.error, good.asked, good.sent.length, good.out!.mint], [null, [2], 2, mintIn(good.sent[0])]);
  const [first, second] = good.sent.map((one) => one.message);
  assert.equal(first.recentBlockhash, second.recentBlockhash);
  assert.equal(second.staticAccountKeys.length > 0 && second.header.numRequiredSignatures, 1, "the coin's own key has no part in the buy");
  for (const [ends, sentence] of [
    [["done", "failed"], "Your coin is out, but your first buy did not go through. The price moved too far."],
    [["done", "gone"], "Your coin is out. Nobody can say yet whether your first buy went through."],
  ] as const) {
    const { error, unsure } = await launched({ versions: [1], form, ends: [...ends] });
    assert.deepEqual([error!.message, unsure], [sentence, true]);
  }
  const none = await launched({ versions: [1], form, ends: ["failed"] });
  assert.deepEqual([none.sent.length, none.error!.message, none.unsure], [1, "Your coin did not come out. The price moved too far.", false]);
});

test("nothing of the budget stands in the long kind as a step of its own", async () => {
  const { steps } = (await plan(paper({}), SOL, 1_000_000n))!;
  assert.ok(!programs(steps[0]).includes(ComputeBudgetProgram.programId.toBase58()));
});
