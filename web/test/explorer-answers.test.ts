import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { after, test } from "node:test";
import { parseRpcBlock, parseSvmTx } from "../src/lib/explorer-read.ts";
import { type Page, site } from "./site.ts";

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

const SLOT = 487_700_000;
const SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
const PAYER = "83astBRguLMdt2h5U1Tpdq5tjFoJ6noeGwaY3mDLVcri";
const SYSTEM = "11111111111111111111111111111111";
const HASH = "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn";
const missing: Page = () => new Response("", { status: 404 });
const nothing: Page = () => ({ found: false });

/** A transaction of version 1 as our RPC writes it: it was seen, and nobody has run it, so there is no result. */
const seen = {
  meta: null,
  version: 1,
  transaction: {
    signatures: [SIG],
    message: {
      accountKeys: [{ pubkey: PAYER, signer: true, writable: true, source: "transaction" }],
      instructions: [{ programId: SYSTEM, accounts: [PAYER], data: "" }],
      recentBlockhash: HASH,
    },
  },
};
/** Like Solana's own RPC: whoever does not say that he can read version 1 gets none of it. */
const versioned =
  (answer: unknown): Page =>
  (body) => {
    const [, options] = JSON.parse(body) as [unknown, { maxSupportedTransactionVersion?: number } | undefined];
    if ((options?.maxSupportedTransactionVersion ?? -1) >= 1) return answer;
    return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32015, message: "Transaction version (1) is not supported by the requesting client." } });
  };

test("a transaction of version 1 is on its page, and how it ended is not said if nobody knows", async () => {
  const { get } = site({
    [`/market/explorer/tx/${SIG}`]: missing,
    [`/state/tx/${SIG}`]: nothing,
    "rpc getTransaction": versioned({ slot: SLOT, blockTime: 1_798_600_000, ...seen }),
  });
  const { status, body } = await get("explorer/tx/[sig]", { sig: SIG });
  assert.equal(status, 200);
  assert.deepEqual([body.slot, body.signer], [SLOT, PAYER]);
  assert.deepEqual([body.ok, body.status, body.execVerified, body.err, body.fee, body.units], [null, "unknown", false, null, null, null]);
});

test("a block with transactions of version 1 is on its page, with a count of those that passed only if that is known", async () => {
  const block = { blockhash: HASH, previousBlockhash: HASH, parentSlot: SLOT - 1, blockTime: 1_798_600_000, blockHeight: null, transactions: [seen], rewards: [] };
  const { get } = site({
    [`/market/explorer/block/${SLOT}`]: missing,
    [`/state/block/${SLOT}`]: nothing,
    "rpc getBlock": versioned(block),
  });
  const { status, body } = await get("explorer/block/[slot]", { slot: String(SLOT) });
  assert.equal(status, 200);
  const { block: head, txs } = body as unknown as NonNullable<ReturnType<typeof parseRpcBlock>>;
  assert.deepEqual([head.txCount, head.passed], [1, null]);
  assert.deepEqual([txs[0].sig, txs[0].ok, txs[0].status], [SIG, null, "unknown"]);

  const passed = { ...seen, meta: { err: null, fee: 5_000 } };
  assert.equal(parseRpcBlock(SLOT, { ...block, transactions: [passed] })?.block.passed, 1);
  assert.equal(parseRpcBlock(SLOT, { ...block, transactions: [passed, seen] })?.block.passed, null);
});

test("a payment that the engine has only written down is not one that went well", () => {
  const payment = { sig: SIG, slot: SLOT, at: 1_798_600_000, ok: true, kind: 4, signer: PAYER, sol: 2, units: 0 };
  const written = parseSvmTx({ tx: payment });
  assert.deepEqual([written?.kind, written?.ok, written?.status, written?.execVerified], ["funding", null, "unknown", false]);
  const run = parseSvmTx({ tx: { ...payment, units: 150 } });
  assert.deepEqual([run?.ok, run?.status, run?.execVerified], [true, "ok", true]);
  const failed = parseSvmTx({ tx: { ...payment, ok: false } });
  assert.deepEqual([failed?.ok, failed?.status], [false, "failed"]);
});

test("the pages have a dash where nobody knows how it ended, and no word about it", () => {
  for (const folder of ["explorer", "trace"]) {
    const home = new URL(`../src/components/${folder}/`, import.meta.url);
    for (const file of readdirSync(home)) assert.doesNotMatch(readFileSync(new URL(file, home), "utf8"), />\s*Unverified\s*<|"Unverified"/, file);
  }
});
