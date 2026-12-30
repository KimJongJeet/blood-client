// What a visitor is told of everything they sign: from the function behind the button through this site's own routes to the
// pages of our node, which are made up here like the clock. That something worked or failed needs somebody who knows it.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { mock, test } from "node:test";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, VersionedTransaction } from "@solana/web3.js";
import type { Deal } from "../src/components/screener/quick-buy-notice.ts";
import type { Stage } from "../src/lib/carry.ts";
import type { Quote } from "../src/lib/quote.ts";
import { draw } from "./draw.ts";
import { mute, type Page, site } from "./site.ts";

const SLOT = 487_865_398;
const [AMM, POOL, ORCA] = ["PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm", "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc"];
/** A number of the pools of pump.fun, from the fourth of the programs that a transaction calls. */
const REFUSED = { InstructionError: [3, { Custom: 6004 }] };
const MOVED = "The price moved. Try again or allow more slippage.";

const key = () => Keypair.generate().publicKey.toBase58();
const [mine, theirs] = [Keypair.generate(), Keypair.generate()];
const [me, them] = [mine.publicKey.toBase58(), theirs.publicKey.toBase58()];

/** The bytes of a transaction whose fourth instruction calls this program. */
function calls(program: string): string {
  const nothing = SystemProgram.transfer({ fromPubkey: mine.publicKey, toPubkey: mine.publicKey, lamports: 0 });
  const transaction = new Transaction({ feePayer: mine.publicKey, blockhash: key(), lastValidBlockHeight: 1 }).add(nothing, nothing, nothing, new TransactionInstruction({ programId: new PublicKey(program), keys: [] }));
  transaction.sign(mine);
  return transaction.serialize().toString("base64");
}
/** Our own pools say no to a transaction that calls them, because the price has moved. */
function no(asked: string): Response {
  const [bytes] = JSON.parse(asked) as [string];
  const { message } = VersionedTransaction.deserialize(Buffer.from(bytes, "base64"));
  const at = message.compiledInstructions.findIndex(({ programIdIndex }) => message.staticAccountKeys[programIdIndex].toBase58() === AMM);
  return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32_002, message: "It would fail.", data: { err: { InstructionError: [at, { Custom: 11 }] }, logs: [] } } });
}

// ---------------------------------------------------------------- the node, and the browser

/** What our engine and the validators' own word say about a transaction, so long after it was handed in. */
interface Script {
  engine?(ms: number): object | null;
  state?(ms: number): object | null;
  /** What our node says when it is handed in, and what reaches the page of that. */
  send?: Page;
  answer?(): Response | Promise<Response>;
}
let script: Script = {};
let since = 0;
const taken: string[] = [];
const NONE = () => new Response(null, { status: 404 });
const at = () => Date.now() - since;
const take = (): void => {
  since = Date.now();
  taken.push("one");
};

const { load, open } = site({
  "/send": (body) => script.send?.(body) ?? (take(), {}),
  "rpc sendTransaction": no,
  "/state/jito/transactions": () => (take(), { ok: true, signature: "of-jito", bundleId: "b".repeat(64) }),
  "/sent/*": () => (script.send ? NONE() : at() < 600 ? { leaders: 1, state: "waiting" } : { leaders: 1, state: "read", slot: SLOT, ms: 612 }),
  "/market/explorer/tx/*": () => script.engine?.(at()) ?? NONE(),
  "/state/tx/*": () => script.state?.(at()) ?? NONE(),
  "/state/v1/blockhash": () => ({ blockhash: key() }),
} satisfies Record<string, Page>);
process.env.SEND_KEY = "made up";

const stored = new Map<string, string>();
const localStorage = {
  getItem: (name: string) => stored.get(name) ?? null,
  setItem: (name: string, value: string) => void stored.set(name, value),
  removeItem: (name: string) => void stored.delete(name),
};
const signTransaction = async (transaction: Transaction) => (transaction.partialSign(theirs), transaction);
const phantom = { solana: { publicKey: theirs.publicKey, connect: async () => ({ publicKey: theirs.publicKey }), signTransaction } };
Object.assign(globalThis, {
  localStorage,
  WebSocket: undefined,
  window: { localStorage, phantom, location: { origin: "https://bloodclient.app", host: "bloodclient.app" }, addEventListener() {} },
});

const { POST } = await load<{ POST(request: Request): Promise<Response> }>("app/api/send/route.ts");
await load("app/api/tx/[signature]/route.ts");
const node = globalThis.fetch;
/** How many questions are open. The clock stands still until they are answered. */
let asking = 0;
/** How often somebody looked how much is in the wallet. */
let counted = 0;
const page = (path: string, init?: RequestInit): Response | Promise<Response> => {
  if (path.startsWith("/api/tx/")) return open("tx/[signature]", { signature: path.slice(8) });
  if (path === "/api/send") return POST(new Request("https://bloodclient.app/api/send", init)).then((answer) => script.answer?.() ?? answer);
  if (path.startsWith("/api/blockhash")) return Response.json({ blockhash: key(), rent: { pool: 2_394_240, mint: 1_461_600 }, open: true });
  if (path.startsWith("/api/wallet/")) return (counted++, Response.json({ sol: "1000000000", tokens: [], complete: true, slot: 1 }));
  return NONE();
};
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  asking++;
  try {
    return await (String(url).startsWith("/") ? page(String(url), init) : node(url, init));
  } finally {
    asking--;
  }
}) as typeof fetch;

const carry = await load<typeof import("../src/lib/carry.ts")>("lib/carry.ts");
const { chooseWallet } = await load<typeof import("../src/lib/wallet.ts")>("lib/wallet.ts");
const { Act } = await load<typeof import("../src/components/trade/Act.tsx")>("components/trade/Act.tsx");
const { HowItWent, onItsWay } = await load<typeof import("../src/components/wallet/HowItWent.tsx")>("components/wallet/HowItWent.tsx");
const { noticeOf } = await load<typeof import("../src/components/screener/quick-buy-notice.ts")>("components/screener/quick-buy-notice.ts");
const { encodeSecretKey, importEncryptedTradeWallet } = await load<typeof import("../src/lib/trade-wallet.ts")>("lib/trade-wallet.ts");
await Promise.all(["lib/amm.ts", "lib/priority-fee.ts", "lib/holdings.ts"].map((file) => load(file)));
await importEncryptedTradeWallet(encodeSecretKey(mine.secretKey), "right-pass-1");
await chooseWallet("phantom");
mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_900_000_000_000 });

// ---------------------------------------------------------------- everything there is to sign

const SOL = { mint: "So11111111111111111111111111111111111111112", symbol: "SOL", name: "Solana", image: null, decimals: 9, newer: false, price: null };
const COIN = { ...SOL, mint: key(), symbol: "COIN", name: "Coin", decimals: 6 };
const pool = { address: key(), sharesMint: key(), shares: "1000000", fee: 100, a: { ...SOL, vault: key(), has: "1000000000" }, b: { ...COIN, vault: key(), has: "5000000" } };
const quote: Quote = { from: SOL, to: COIN, amount: 1_000_000n, pays: 1_000_000n, out: 4_950n, least: 4_900n, impact: 0, fee: 0.01, way: ["Blood"], pool: { view: pool, into: pool.a, outOf: pool.b }, pump: null, venue: null };

type Tell = (stage: Stage) => void;
const SIGNED: Record<string, (tell: Tell) => Promise<unknown>> = {
  "a swap, on a card or with one click": (tell) => carry.doSwap(me, quote, tell),
  "a swap in a private bundle": (tell) => carry.doSwap(me, quote, tell, { mevShield: true, jitoTipLamports: 10_000 }),
  "putting into a pool": (tell) => carry.addTo(me, pool, 1_000n, 1_000n, 1n, tell),
  "taking out of a pool": (tell) => carry.takeFrom(me, pool, 10n, 1n, 1n, tell),
  "opening a pool": (tell) => carry.openWith(me, SOL, COIN, 1_000_000n, 1_000_000n, 30, tell),
  "a deposit into the Instant Wallet": (tell) => carry.depositSolToInstant(them, me, 1_000n, tell),
  "taking SOL out of it": (tell) => carry.withdrawSolFromInstant(me, them, 1_000n, tell),
  "taking a token out of it": (tell) => carry.withdrawTokenFromInstant(me, them, COIN, 5n, tell),
};
const stepsOf = (what: string) => (what === "opening a pool" ? 2 : 1);

/** Signs one of them and tells every stage, as long as somebody looks. */
async function play(what: string, next: Script): Promise<{ stages: Stage[]; ways: string[]; sent: number; took: number }> {
  // Nobody asks too often.
  mock.timers.tick(61_000);
  script = next;
  taken.length = 0;
  const start = Date.now();
  const stages: Stage[] = [];
  const tell = (stage: Stage) => void stages.push(stage);
  let over = false;
  void SIGNED[what](tell).then(async () => {
    const last = stages.at(-1);
    if (last?.at === "unknown") await carry.askOn(last, tell, () => true);
    over = true;
  });
  while (!over) {
    await new Promise((resolve) => setImmediate(resolve));
    if (!asking) mock.timers.tick(100);
  }
  const ways = stages.map(({ at }) => at).filter((one, index, all) => one !== all[index - 1]);
  return { stages, ways, sent: taken.length, took: Date.now() - start };
}

const heard = { tx: { slot: SLOT, ok: true, units: 0 } };
const ranWell = { tx: { slot: SLOT, ok: true, units: 61_204 } };
const undecided = { slot: SLOT, execVerified: false, status: "unknown" };
const wentWell = { slot: SLOT, execVerified: true, status: "ok", err: null };
const failed = { slot: SLOT, execVerified: true, status: "failed", err: REFUSED, rawBase64: calls(POOL) };
const inBlock = (stages: Stage[]) => stages.filter((stage) => stage.at === "sending" && stage.journey.slot === SLOT);

for (const what of Object.keys(SIGNED)) {
  const on = Array.from({ length: stepsOf(what) }, () => ["signing", "sending"]).flat();

  test(`${what}: it is done once our engine has run it`, async () => {
    const { stages, ways, sent } = await play(what, { engine: (ms) => (ms < 600 ? null : ms < 2_000 ? heard : ranWell) });
    assert.deepEqual(ways, [...on, "done"]);
    assert.ok(inBlock(stages).length >= stepsOf(what), "it was in a block before anybody knew the result");
    assert.equal(sent, stepsOf(what));
  });

  test(`${what}: it was seen in a block, and it failed there`, async () => {
    const { stages, ways, sent } = await play(what, { engine: () => heard, state: (ms) => (ms < 45_000 ? undecided : failed) });
    assert.deepEqual(ways, ["signing", "sending", "failed"]);
    assert.ok(inBlock(stages).length > 0);
    assert.deepEqual(stages.at(-1), { at: "failed", why: MOVED });
    assert.equal(sent, 1);
  });

  test(`${what}: it is in a block, and nobody says how it ended`, async () => {
    const { stages, ways, sent, took } = await play(what, { engine: () => heard, state: () => undecided });
    assert.deepEqual(ways, ["signing", "sending", "unknown"]);
    const last = stages.at(-1);
    assert.ok(last?.at === "unknown" && last.journey.slot === SLOT && last.step === 0 && last.steps === stepsOf(what));
    // Nothing comes after one that nobody knows the end of, and it is not asked about for ever.
    assert.equal(sent, 1);
    assert.ok(took > 175_000 && took < 190_000, String(took));
  });

  test(`${what}: it was given up on, and then somebody knew`, async () => {
    const late = (word: object): Script => ({ engine: () => heard, state: (ms) => (ms < 85_000 ? undecided : word) });
    const bad = await play(what, late(failed));
    assert.deepEqual(bad.ways, ["signing", "sending", "unknown", "failed"]);
    assert.deepEqual(bad.stages.at(-1), { at: "failed", why: MOVED });
    const before = counted;
    const good = await play(what, late(wentWell));
    assert.ok(counted > before + 1, "the wallet is counted again");
    if (stepsOf(what) === 1) assert.deepEqual(good.ways, ["signing", "sending", "unknown", "done"]);
    else assert.deepEqual(good.stages.at(-1), { at: "failed", why: "Step 1 of 2 went through. The next one was not sent." });
  });
}

// ---------------------------------------------------------------- and what is shown of it

/** The words of a card, of the wallet window with its button, and of a buy with one click. */
const deal: Deal = { symbol: "COIN", out: "4,950", sol: "0.001", way: "Blood", fees: "pool fee 1%", tip: null, instant: true };
const shown = (stage: Stage) => ({
  card: draw(Act, { stage, tell() {}, onClick() {}, done: "Swapped", children: "Swap" }),
  window: `${onItsWay(stage)} ${draw(HowItWent, { stage, done: "Withdrawn!", tell() {} })}`,
  click: noticeOf(stage, deal),
});

const plain = "a swap, on a card or with one click";
const signatureOf = (stage: Stage) => ("journey" in stage ? stage.journey.signature : "");
const IN_BLOCK = "In block 487,865,398";
const NOBODY = "It is in block 487,865,398, but nobody can say yet whether it went through.";

test("what is in a block is shown as going on, and once time is up as something to look up", async () => {
  const { stages } = await play(plain, { engine: () => heard, state: () => undecided });
  const [going, last] = [shown(inBlock(stages)[0]), stages.at(-1)!];
  assert.match(going.card, new RegExp(`On its way .*${IN_BLOCK}\\. Waiting for the result\\.$`));
  assert.equal(going.window, "Waiting for the result… ");
  assert.deepEqual([going.click.status, going.click.text], ["sending", `${IN_BLOCK}, waiting for the result…`]);

  const unsure = shown(last);
  const link = `${NOBODY} (/explorer/tx/${signatureOf(last)}) Look it up before you try again`;
  assert.ok(unsure.card.includes(link), unsure.card);
  assert.ok(unsure.window.includes(link), unsure.window);
  assert.deepEqual(unsure.click, { status: "unknown", text: NOBODY, signature: signatureOf(last) });
  for (const { card, window, click } of [going, unsure]) assert.doesNotMatch([card, window, click.text].join(), /Swapped|Withdrawn|Bought|landed|failed|refused/i);
});

test("a private bundle that is in a block has not landed yet, as far as anybody knows", async () => {
  const { stages } = await play("a swap in a private bundle", { engine: () => heard, state: () => undecided });
  const going = shown(inBlock(stages)[0]);
  assert.match(going.card, /Waiting for the result\. \[ShieldCheck\] Private Jito bundle · bbbbbbbb/);
  assert.equal(going.click.status, "sending");
});

test("both ends are shown as what they are", async () => {
  const good = (await play(plain, { engine: (ms) => (ms < 1_000 ? heard : ranWell) })).stages.at(-1)!;
  const done = shown(good);
  assert.match(done.card, /\[CheckCircle\] Swapped/);
  assert.match(done.window, /\[THERE\] Withdrawn!/);
  assert.equal(done.click.status, "done");
  assert.match(done.click.text, /^Bought ~4,950 COIN in 0\.6s/);
  const bad = shown((await play(plain, { engine: () => heard, state: (ms) => (ms < 85_000 ? undecided : failed) })).stages.at(-1)!);
  assert.ok(bad.card.endsWith(`[WarningCircle] ${MOVED}`) && bad.window.endsWith(`[CARE] ${MOVED}`));
  assert.deepEqual([bad.click.status, bad.click.text], ["error", MOVED]);
});

// ---------------------------------------------------------------- who knows it, and who does not

test("/api/tx says that something went through or failed only when the engine ran it or the state has written it down", async () => {
  const ask = async (engine: object | null, state: object | null, seen = true) => {
    script = { engine: () => engine, state: () => state };
    since = Date.now() - (seen ? 1_000 : 0);
    const answer = await open("tx/[signature]", { signature: "5".repeat(88) });
    const { status, slot, error } = (await answer.json()) as { status: string; slot?: number; error?: string };
    return [status, slot, error ?? answer.headers.get("X-Blood-Source")];
  };
  assert.deepEqual(await ask(null, null, false), ["pending", undefined, "blood-node"]);
  assert.deepEqual(await ask(null, null), ["unknown", SLOT, "blood-node"]);
  assert.deepEqual(await ask(heard, null, false), ["unknown", SLOT, "blood-node"]);
  assert.deepEqual(await ask(null, undecided, false), ["unknown", SLOT, "blood-node"]);
  assert.deepEqual(await ask({ tx: { ...ranWell.tx, sure: false } }, { ...wentWell, execVerified: false }), ["unknown", SLOT, "blood-node"]);
  assert.deepEqual(await ask(ranWell, undecided), ["done", SLOT, "blood-svm"]);
  assert.deepEqual(await ask({ tx: { ...ranWell.tx, ok: false, err: REFUSED } }, { ...undecided, rawBase64: calls(POOL) }), ["failed", SLOT, MOVED]);
  assert.deepEqual(await ask(null, wentWell), ["done", SLOT, "blood-state"]);
  // What the validators recorded counts before what we have reckoned.
  assert.deepEqual(await ask(ranWell, failed), ["failed", SLOT, MOVED]);
  // The number of another program is not told in the words of pump.fun, nor one that nobody says the program of.
  const number = "The chain refused it with the number 6004. Try again.";
  for (const rawBase64 of [calls(ORCA), "bm8=", undefined]) assert.deepEqual(await ask(null, { ...failed, rawBase64 }), ["failed", SLOT, number]);
  assert.deepEqual(await ask(null, { ...failed, rawBase64: calls(AMM), err: { InstructionError: [3, { Custom: 11 }] } }), ["failed", SLOT, MOVED]);
});

test("a transaction that somebody may have is looked for, whatever became of the answer", async () => {
  const lost = await play(plain, { engine: (ms) => (ms < 1_000 ? null : ranWell), answer: () => Promise.reject(new TypeError("Failed to fetch")) });
  assert.deepEqual(lost.ways, ["signing", "sending", "done"]);
  const never = await play(plain, { send: NONE, answer: () => new Response(null, { status: 504 }) });
  assert.deepEqual(never.ways, ["signing", "sending", "unknown"]);
  assert.match(shown(never.stages.at(-1)!).card, /There is no answer right now\. Nobody has seen it in a block\./);
  // Our node takes it and says nothing, and an RPC server is against it.
  const silent = await play(plain, { send: mute, engine: (ms) => (ms < 1_000 ? null : ranWell) });
  assert.deepEqual(silent.ways, ["signing", "sending", "done"]);
  assert.match(shown(silent.stages[1]).card, /It may not go through\. The price moved\.$/);
  // These two certainly nobody has.
  const refused = await play(plain, { send: NONE });
  assert.deepEqual(refused.stages.at(-1), { at: "failed", why: MOVED });
  const away = await play(plain, { answer: () => Response.json({ error: "Too much at once. Wait a minute." }, { status: 429 }) });
  assert.deepEqual(away.stages.at(-1), { at: "failed", why: "Too much at once. Wait a minute." });
});

test("no loop awaits an imported function in its own head: the bundler leaves the name unbound there", () => {
  const src = new URL("../src/", import.meta.url);
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file));
  const lost = files.flatMap((file) => {
    const code = readFileSync(new URL(file.replaceAll("\\", "/"), src), "utf8");
    const imported = [...code.matchAll(/^import (?!type )[^;]*?\{([^}]*)\}/gm)].flatMap(([, names]) => names.split(",").map((name) => name.trim().split(/ as /).at(-1)));
    return [...code.matchAll(/\bfor \([^;{}]*;[^;{}]*;\s*await (\w+)/g)].filter(([, name]) => imported.includes(name)).map(([, name]) => `${file}: ${name}`);
  });
  assert.deepEqual(lost, []);
});
