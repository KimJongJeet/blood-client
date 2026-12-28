// The same moves on a whole chain, through its RPC: opens a pool, fills it, swaps both ways, takes shares out, pays the
// house. RPC names the chain; the script asks its faucet for SOL.
import assert from "node:assert/strict";
import { createInitializeMint2Instruction, createMintToInstruction, getMintLen } from "@solana/spl-token";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js";
import {
  HOUSE, POOL_LEN, PROGRAM, SOL, TOKEN, TOKEN_2022, accountOf, collect, deposit, makeAccount, openPool, readPool, swap, trade, unwrap, withdraw, worth, wrap,
} from "../../web/src/lib/amm.ts";

const chain = new Connection(process.env.RPC ?? "http://127.0.0.1:18899", "confirmed");
const user = Keypair.generate();
await chain.confirmTransaction(await chain.requestAirdrop(user.publicKey, 100e9));

async function send(what: string, instructions: TransactionInstruction[], ...others: Keypair[]) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }), ...instructions);
  const { blockhash, lastValidBlockHeight } = await chain.getLatestBlockhash();
  Object.assign(tx, { feePayer: user.publicKey, recentBlockhash: blockhash, lastValidBlockHeight });
  tx.sign(user, ...others);
  const bytes = tx.serialize();
  const signature = await chain.sendRawTransaction(bytes);
  const { value } = await chain.confirmTransaction({ signature, blockhash, lastValidBlockHeight });
  const done = await chain.getTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
  assert.equal(value.err, null, `${what}: ${JSON.stringify(value.err)} ${done?.meta?.logMessages?.join("\n")}`);
  console.log(`${what}: ${done?.meta?.computeUnitsConsumed} compute units, ${bytes.length} bytes`);
}

const amount = async (at: PublicKey) => BigInt((await chain.getTokenAccountBalance(at)).value.amount);
const rent = (len: number) => chain.getMinimumBalanceForRentExemption(len);
const me = user.publicKey;

const mint = Keypair.generate();
const coin = { mint: mint.publicKey, program: TOKEN_2022 };
await send("coin", [
  SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: coin.mint, space: getMintLen([]), lamports: await rent(getMintLen([])), programId: TOKEN_2022 }),
  createInitializeMint2Instruction(coin.mint, 6, me, null, TOKEN_2022),
  makeAccount(me, me, coin),
  createMintToInstruction(coin.mint, accountOf(me, coin), me, 10n ** 15n, [], TOKEN_2022),
], mint);

const [pool, shares] = [Keypair.generate(), Keypair.generate()];
await send("open", openPool({
  program: PROGRAM, payer: me, pool: pool.publicKey, sharesMint: shares.publicKey, a: SOL, b: coin, fee: 100, rent: { pool: await rent(POOL_LEN), mint: await rent(82) },
}), pool, shares);
const read = async () => readPool(pool.publicKey, (await chain.getAccountInfo(pool.publicKey))!.data)!;
let now = await read();
const mine = { program: PROGRAM, user: me, pool: now, a: SOL, b: coin };
const share = { mint: now.sharesMint, program: TOKEN };

await send("deposit", [...wrap(me, 10_000_000_000n), makeAccount(me, me, share), deposit(mine, 10_000_000_000n, 10n ** 14n, 0n), unwrap(me)]);
now = await read();
assert.deepEqual([now.a.has, now.b.has], [10_000_000_000n, 10n ** 14n]);

const [a, b] = [{ ...SOL, vault: now.a.vault }, { ...coin, vault: now.b.vault }];
let want = trade(1_000_000_000n, now.a.has, now.b.has, now.fee)!;
let had = await amount(accountOf(me, coin));
await send("swap SOL in", [...wrap(me, 1_000_000_000n), swap({ program: PROGRAM, user: me, pool: now.address, from: a, to: b }, 1_000_000_000n, want.out), unwrap(me)]);
assert.equal(await amount(accountOf(me, coin)), had + want.out);

now = await read();
want = trade(10n ** 12n, now.b.has, now.a.has, now.fee)!;
await send("swap SOL out", [makeAccount(me, me, SOL), swap({ program: PROGRAM, user: me, pool: now.address, from: b, to: a }, 10n ** 12n, want.out), unwrap(me)]);

now = await read();
had = await amount(accountOf(me, coin));
const half = (await amount(accountOf(me, share))) / 2n;
const back = worth(half, now);
await send("withdraw", [makeAccount(me, me, SOL), withdraw({ ...mine, pool: now }, half, back.a, back.b), unwrap(me)]);
assert.equal(await amount(accountOf(me, coin)), had + back.b);

now = await read();
await send("collect", [makeAccount(me, HOUSE, SOL), makeAccount(me, HOUSE, coin), collect(PROGRAM, now, SOL, coin)]);
assert.deepEqual([await amount(accountOf(HOUSE, SOL)), await amount(accountOf(HOUSE, coin))], [now.a.owes, now.b.owes]);
const end = await read();
assert.deepEqual([end.a.owes, end.b.owes], [0n, 0n]);
console.log(`pool ${pool.publicKey}: all as calculated`);
