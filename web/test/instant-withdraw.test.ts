// Taking SOL out of the Instant Wallet, from the button to the transaction that is handed in. Nothing here is sent anywhere.
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { test } from "node:test";
import { ComputeBudgetInstruction, ComputeBudgetProgram, Keypair, SystemInstruction, Transaction } from "@solana/web3.js";

type Hooks = {
  resolve(specifier: string, context: { parentURL?: string }, next: (specifier: string, context: object) => unknown): unknown;
};
// The page's code names its own files without their ending.
(nodeModule as unknown as { registerHooks(hooks: Hooks): void }).registerHooks({
  resolve: (specifier, context, next) => next(/^\.\/[\w-]+$/.test(specifier) ? `${specifier}.ts` : specifier, context),
});

const stored = new Map<string, string>();
const localStorage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => void stored.set(key, value),
  removeItem: (key: string) => void stored.delete(key),
};
Object.assign(globalThis, {
  localStorage,
  window: { localStorage, location: { origin: "https://bloodclient.app", host: "bloodclient.app" }, addEventListener() {} },
});

const handedIn: Transaction[] = [];
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const answer = (body: object) => new Response(JSON.stringify(body));
  if (url === "/api/blockhash") return answer({ blockhash: Keypair.generate().publicKey.toBase58() });
  if (url === "/api/send") {
    handedIn.push(Transaction.from(Buffer.from(JSON.parse(String(init?.body)).transaction, "base64")));
    return answer({ signature: "signature", by: "node" });
  }
  if (url.startsWith("/api/tx/")) return answer({ status: "done", slot: 1 });
  return new Response(null, { status: 404 });
}) as typeof fetch;

const { costOfSending, LEAST_LEFT, withdrawSolFromInstant } = await import("../src/lib/carry.ts");
const { encodeSecretKey, importEncryptedTradeWallet } = await import("../src/lib/trade-wallet.ts");
await import("../src/lib/wallet.ts");

/** What a transaction takes from the wallet: what it sends, and what the chain charges for its signature and its units. */
function takes(transaction: Transaction): bigint {
  let [sent, units, price] = [0n, 0n, 0n];
  for (const instruction of transaction.instructions) {
    if (!instruction.programId.equals(ComputeBudgetProgram.programId)) {
      sent += BigInt(SystemInstruction.decodeTransfer(instruction).lamports);
    } else if (ComputeBudgetInstruction.decodeInstructionType(instruction) === "SetComputeUnitLimit") {
      units = BigInt(ComputeBudgetInstruction.decodeSetComputeUnitLimit(instruction).units);
    } else {
      price = BigInt(ComputeBudgetInstruction.decodeSetComputeUnitPrice(instruction).microLamports);
    }
  }
  return sent + 5_000n * BigInt(transaction.signatures.length) + (units * price + 999_999n) / 1_000_000n;
}

test("taking everything out of the Instant Wallet leaves nothing behind: the fee comes out of the same balance", async () => {
  const mine = Keypair.generate();
  const { address } = await importEncryptedTradeWallet(encodeSecretKey(mine.secretKey), "right-pass-1");
  const balance = 100_000_000n;
  const stages: string[] = [];
  const to = Keypair.generate().publicKey.toBase58();
  await withdrawSolFromInstant(address, to, { all: balance }, (stage) => stages.push(stage.at));
  assert.equal(stages.at(-1), "done");
  assert.equal(handedIn.length, 1);
  assert.equal(takes(handedIn[0]), balance);
  assert.ok(handedIn[0].verifySignatures());
  assert.ok(handedIn[0].feePayer?.equals(mine.publicKey));

  // A part of it is sent as it was typed.
  await withdrawSolFromInstant(address, to, 40_000_000n, () => {});
  assert.ok(takes(handedIn[1]) > 40_000_000n);
  assert.ok(takes(handedIn[1]) < 40_100_000n);
});

test("what sending costs is reckoned as the chain does it, and an account keeps nothing or enough to stay", () => {
  assert.equal(costOfSending(100_000), 45_000n);
  assert.equal(costOfSending(1), 5_001n);
  assert.equal(LEAST_LEFT, 890_880n);
});
