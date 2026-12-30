import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { ExplorerTxDetailData } from "../src/lib/explorer-read.ts";

type Next = (what: string, context: object) => unknown;
type Hook = (what: string, context: object, next: Next) => unknown;
/** The files of the site leave out the endings of what they need, and some have code that Node alone cannot read. */
const { registerHooks } = nodeModule as unknown as { registerHooks: (hooks: { resolve: Hook; load: Hook }) => void };
registerHooks({
  resolve: (specifier, context, next) => next(specifier.startsWith("@/lib/") ? new URL(`../src/${specifier.slice(2)}.ts`, import.meta.url).href : /^\.\/[\w-]+$/.test(specifier) ? `${specifier}.ts` : specifier, context),
  load: (url, context, next) => {
    if (!url.includes("/src/") || !url.endsWith(".ts")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});
const { callsFromLogs, callsOf, chambers, deed, own, same, together, traced } = await import("../src/lib/calls.ts");
const { Catacombs } = await import("../src/lib/catacombs.ts");
const { Field } = await import("../src/lib/pixels.ts");
const { seek } = await import("../src/components/trace/seek.ts");

const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const SYSTEM = "11111111111111111111111111111111";
const POOL = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
const FEES = "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ";
const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const SIG = "5XPDUbz5SGnjXTEnZuspnLdAkvTxmbozLBt7cTdkTvZiVn7TnPw7AMcnAhYxz7VpAP2fS12LKn1zwnFWATUUX5pe";

type Node = { program: string; cu_consumed: number; err: unknown; logs: string[]; children: Node[] };
const node = (program: string, cu_consumed: number, says: string | null = null, children: Node[] = [], err: unknown = null): Node => ({ program, cu_consumed, err, logs: says ? [`Program log: ${says}`] : [], children });
/** A sale on PumpSwap of 2026-12-30, as our node ran it again. */
const SALE = [
  node(ATA, 20_913, "CreateIdempotent", [node(TOKEN, 179), node(SYSTEM, 150), node(TOKEN, 37), node(TOKEN, 229)]),
  node(POOL, 84_069, "Instruction: Sell", [node(FEES, 5_691, "Instruction: GetFees"), node(TOKEN, 112), ...Array.from({ length: 3 }, () => node(TOKEN_2022, 2_977, "Instruction: TransferChecked")), node(POOL, 2_140)]),
  node(TOKEN, 118),
];
const top = (program: string, type: string | null = null) => ({ program, programName: null, type, accounts: [] });
const KEPT = { ok: true, err: null, units: 105_099, fee: 5_000, logs: [], instructions: [top(ATA, "createIdempotent"), top(POOL), top(TOKEN, "closeAccount")] } as unknown as ExplorerTxDetailData;
const RUN = { ok: true, err: null, units_consumed: 105_100, stateMode: "tip_replay", cpi_tree: SALE, logs: ["Program log: Instruction: Sell"] };

test("the calls stand in the order in which they ran, each with its caller, its name and what it did", () => {
  const calls = callsOf(SALE, KEPT.instructions);
  assert.deepEqual(calls.map(({ name, deep, parent }) => [name, deep, parent]).slice(0, 7), [["Associated Token", 0, null], ["SPL Token", 1, 0], ["System Program", 1, 0], ["SPL Token", 1, 0], ["SPL Token", 1, 0], ["PumpSwap", 0, null], ["pump.fun Fees", 1, 5]]);
  // The token program writes no log here. What the transaction asked it for is known from its instruction.
  assert.deepEqual(calls.filter(({ deep }) => !deep).map(({ did }) => did), ["Opened a coin account", "Sold", "Closed an account"]);
  assert.equal(calls[1].did, null, "nobody says what an inner call did that wrote nothing");
  assert.equal(own(calls, 5), 84_069 - 5_691 - 112 - 3 * 2_977 - 2_140);
});

test("what an instruction did is said in plain words", () => {
  assert.equal(deed("SPL Token", "TransferChecked"), "Sent coins");
  assert.equal(deed("System Program", "transfer"), "Sent SOL");
  assert.equal(deed("PumpSwap", "BuyExactQuoteIn"), "Bought");
  assert.equal(deed("Compute Budget", null), "Set the budget");
  assert.equal(deed("Some program", "ClaimSocialFee"), "Claim social fee");
  assert.equal(deed("PumpSwap", null), null);
});

test("the lines of a transaction give the same calls, with a failure where it was", () => {
  const calls = callsFromLogs([
    `Program ${ATA} invoke [1]`, "Program log: CreateIdempotent", `Program ${TOKEN} invoke [2]`, `Program ${TOKEN} consumed 179 of 90000 compute units`, `Program ${TOKEN} success`, `Program ${ATA} consumed 5000 of 100000 compute units`, `Program ${ATA} success`,
    `Program ${PUMP} invoke [1]`, "Program log: Instruction: Buy", `Program ${SYSTEM} invoke [2]`, `Program ${SYSTEM} success`, `Program ${PUMP} consumed 66225 of 95000 compute units`, `Program ${PUMP} failed: custom program error: 0x179a`,
  ]);
  assert.deepEqual(calls.map(({ name, did, units, deep, parent, failed }) => [name, did, units, deep, parent, failed]), [
    ["Associated Token", "Opened a coin account", 5_000, 0, null, false],
    ["SPL Token", null, 179, 1, 0, false],
    ["pump.fun", "Bought", 66_225, 0, null, true],
    ["System Program", null, null, 1, 2, false],
  ]);
});

test("a run with the accounts of now only counts if it went as the transaction did", () => {
  assert.ok(same({ ok: true, units_consumed: 105_100 }, KEPT));
  assert.ok(!same({ ok: true, units_consumed: 98_000 }, KEPT), "it took another way");
  assert.ok(!same({ ok: false, units_consumed: 105_099 }, KEPT), "it ended otherwise");
  assert.ok(!same({ ok: true, units_consumed: 105_099 }, { ...KEPT, units: null }), "nobody can compare it");
  const err = { InstructionError: [2, { Custom: 6042 }] };
  const failed = { ok: false, units: null, err: JSON.stringify(err) };
  assert.ok(same({ ok: false, err, units_consumed: 66_225 }, failed));
  assert.ok(!same({ ok: false, err: { InstructionError: [0, { Custom: 7 }] }, units_consumed: 150 }, failed), "it failed elsewhere");

  assert.deepEqual([traced(SIG, RUN, KEPT)?.again, traced(SIG, RUN, KEPT)?.calls.length], [true, 13]);
  const moved = traced(SIG, { ...RUN, units_consumed: 1_141, ok: false }, KEPT);
  assert.deepEqual([moved?.again, moved?.ok, moved?.units, moved?.calls.map(({ name, units }) => [name, units])], [false, true, 105_099, [["Associated Token", null], ["PumpSwap", null], ["SPL Token", null]]]);
  assert.equal(traced(SIG, RUN, null), null, "without the chain's word nothing is claimed");
  assert.equal(traced(SIG, { ...RUN, stateMode: "pre_state", units_consumed: 9 }, KEPT)?.again, true, "with the accounts as they were it is the same run");
});

test("a failed transaction says why, if that is known, and which call it was", () => {
  const known = traced(SIG, null, { ...KEPT, ok: false, units: null, err: '{"InstructionError":[1,{"Custom":6004}]}' });
  assert.deepEqual([known?.reason, known?.calls.map(({ failed }) => failed)], ["The price moved. Try again or allow more slippage.", [false, true, false]]);
  assert.equal(traced(SIG, null, { ...KEPT, ok: false, units: null, err: '{"InstructionError":[0,{"Custom":49678}]}' })?.reason, null);
});

test("what did the same one after the other stands together, but no failure and no call with calls of its own", () => {
  const calls = callsOf(SALE, KEPT.instructions);
  const rows = together(calls);
  assert.deepEqual(rows.filter(({ times }) => times > 1).map(({ name, times, units }) => [name, times, units]), [["SPL Token", 2, 266], ["Token-2022", 3, 8_931]]);
  assert.equal(rows.reduce((sum, { times }) => sum + times, 0), calls.length);
  assert.equal(together(callsOf([node(TOKEN, 100), node(TOKEN, 90, null, [], { Custom: 1 })])).length, 2);
});

test("the chambers never get too narrow or too deep, and no work is lost", () => {
  const calls = callsOf(SALE, KEPT.instructions);
  const all = (list: ReturnType<typeof chambers>): ReturnType<typeof chambers> => list.flatMap((one) => [one, ...all(one.inner)]);
  const work = calls.filter(({ deep }) => !deep).reduce((sum, { units }) => sum + units!, 0);
  for (const [most, levels] of [[17, 4], [9, 2], [4, 2], [12, 1]]) {
    const rooms = all(chambers(calls, most, levels));
    assert.ok(rooms.filter(({ inner }) => !inner.length).length <= most, `at most ${most} side by side`);
    assert.equal(rooms.reduce((sum, one) => sum + one.own, 0), work);
    assert.deepEqual(rooms.flatMap((one) => one.calls).sort((a, b) => a - b), calls.map((_, i) => i));
  }
  const failing = callsOf([node(TOKEN, 5), node(TOKEN, 6), node(TOKEN, 7, null, [], { Custom: 1 })]);
  assert.deepEqual(chambers(failing, 1, 4).map(({ failed, calls: inside }) => [failed, inside.length]), [[false, 2], [true, 1]]);
});

test("the drop comes to the chambers in order, and to none behind the one where a call failed", () => {
  const place = { words: { left: 13, top: 13, right: 117, bottom: 80 }, room: { left: 125, top: 13, right: 283, bottom: 167 }, phone: false };
  const signs = (tree: Node[], ok: boolean) => {
    const cellar = new Catacombs();
    let told: { name: string; at: number; failed: boolean }[] = [];
    cellar.signs = (all) => (told = all);
    cellar.dig(callsOf(tree), ok);
    cellar.build(new Field(296, 180, 0), place);
    for (let k = 0; k < 400; k++) cellar.paint(new Field(296, 180, 0), k / 30);
    return told;
  };
  const sale = signs(SALE, true);
  assert.deepEqual(sale.filter(({ name }) => ["Associated Token", "pump.fun Fees", "Token-2022"].includes(name)).map(({ name }) => name), ["Associated Token", "pump.fun Fees", "Token-2022"]);
  assert.ok(sale.every(({ at }, i) => at >= 0 && (!i || at > sale[i - 1].at)), "each one later than the one before it");
  const broken = signs([node(ATA, 5_000), node(PUMP, 66_225, "Instruction: Buy", [node(SYSTEM, 150)], { Custom: 6042 }), node(TOKEN, 118)], false);
  assert.deepEqual(broken.map(({ name, at, failed }) => [name, at >= 0, failed]), [["Associated Token", true, false], ["pump.fun", true, true], ["System Program", true, false], ["SPL Token", false, false]]);
});

const { fetch } = globalThis;
afterEach(() => {
  globalThis.fetch = fetch;
});

test("a transaction is looked up with its old accounts, with those of now and in the explorer at once", async () => {
  const answers = (status: { kept: number; again: number; chain: number }) => {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const [code, body] = init?.method === "POST" ? [status.again, RUN] : String(url).includes("/v1/trace/") ? [status.kept, { ...RUN, stateMode: "pre_state" }] : [status.chain, KEPT];
      if (!code) throw new Error("away");
      return new Response(JSON.stringify(code === 200 ? body : { error: "no" }), { status: code });
    }) as typeof fetch;
    return seek(SIG, new AbortController().signal);
  };
  const again = async (status: Parameters<typeof answers>[0]) => {
    const found = await answers(status);
    return typeof found === "string" ? found : found.again;
  };
  assert.equal(await again({ kept: 422, again: 200, chain: 200 }), true);
  assert.equal(await again({ kept: 200, again: 0, chain: 200 }), true);
  assert.equal(await again({ kept: 422, again: 503, chain: 200 }), false);
  assert.equal(await again({ kept: 404, again: 404, chain: 404 }), "missing");
  assert.equal(await again({ kept: 0, again: 0, chain: 0 }), "away");
});
