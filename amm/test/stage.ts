// Puts a few coins and pools on a local chain, so that the site has something to show. WALLET gets SOL and coins.
import { createInitializeInstruction, createInitializeMetadataPointerInstruction, createInitializeMint2Instruction, createMintToInstruction, ExtensionType, getMintLen } from "@solana/spl-token";
import { pack } from "@solana/spl-token-metadata";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { accountOf, deposit, makeAccount, type MintOf, openPool, POOL_LEN, PROGRAM, readPool, SOL, swap, TOKEN, TOKEN_2022, unwrap, wrap } from "../../web/src/lib/amm.ts";

const chain = new Connection(process.env.RPC!, "confirmed");
const bank = Keypair.generate();
const me = bank.publicKey;
const airdrop = async (to: PublicKey, sol: number) => chain.confirmTransaction(await chain.requestAirdrop(to, sol * 1e9));
await airdrop(me, 5_000);

async function send(instructions: TransactionInstruction[], ...others: Keypair[]) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ...instructions);
  const { blockhash, lastValidBlockHeight } = await chain.getLatestBlockhash();
  Object.assign(tx, { feePayer: me, recentBlockhash: blockhash });
  tx.sign(bank, ...others);
  const signature = await chain.sendRawTransaction(tx.serialize());
  const { value } = await chain.confirmTransaction({ signature, blockhash, lastValidBlockHeight });
  if (value.err) throw new Error(JSON.stringify(value.err));
}

async function coin(name: string, symbol: string, supply: bigint): Promise<MintOf> {
  const key = Keypair.generate();
  const metadata = { mint: key.publicKey, name, symbol, uri: "", additionalMetadata: [] };
  const space = getMintLen([ExtensionType.MetadataPointer]);
  const of = { mint: key.publicKey, program: TOKEN_2022 };
  await send([
    SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: key.publicKey, space, programId: TOKEN_2022, lamports: await chain.getMinimumBalanceForRentExemption(space + 4 + pack(metadata).length) }),
    createInitializeMetadataPointerInstruction(key.publicKey, me, key.publicKey, TOKEN_2022),
    createInitializeMint2Instruction(key.publicKey, 6, me, null, TOKEN_2022),
    createInitializeInstruction({ programId: TOKEN_2022, metadata: key.publicKey, updateAuthority: me, mint: key.publicKey, mintAuthority: me, name, symbol, uri: "" }),
    makeAccount(me, me, of),
    createMintToInstruction(key.publicKey, accountOf(me, of), me, supply, [], TOKEN_2022),
  ], key);
  return of;
}

async function pool(a: MintOf, b: MintOf, amountA: bigint, amountB: bigint, fee: number) {
  const [at, shares] = [Keypair.generate(), Keypair.generate()];
  const rent = { pool: await chain.getMinimumBalanceForRentExemption(POOL_LEN), mint: await chain.getMinimumBalanceForRentExemption(82) };
  await send(openPool({ program: PROGRAM, payer: me, pool: at.publicKey, sharesMint: shares.publicKey, a, b, fee, rent }), at, shares);
  const now = readPool(at.publicKey, (await chain.getAccountInfo(at.publicKey))!.data)!;
  const sol = a === SOL;
  await send([
    ...(sol ? wrap(me, amountA) : []),
    makeAccount(me, me, { mint: now.sharesMint, program: TOKEN }),
    deposit({ program: PROGRAM, user: me, pool: now, a, b }, amountA, amountB, 0n),
    ...(sol ? [unwrap(me)] : []),
  ]);
  for (let i = 0; i < 4; i++) {
    const amount = amountA / 40n;
    await send([
      ...(sol ? wrap(me, amount) : []),
      swap({ program: PROGRAM, user: me, pool: at.publicKey, from: { ...a, vault: now.a.vault }, to: { ...b, vault: now.b.vault } }, amount, 0n),
      ...(sol ? [unwrap(me)] : []),
    ]);
  }
  console.log("pool", at.publicKey.toBase58());
}

const [plasma, vein] = [await coin("Plasma", "PLASMA", 10n ** 15n), await coin("Vein", "VEIN", 10n ** 15n)];
await pool(SOL, plasma, 800n * 10n ** 9n, 180n * 10n ** 12n, 100);
await pool(SOL, vein, 95n * 10n ** 9n, 60n * 10n ** 12n, 200);
await pool(plasma, vein, 20n * 10n ** 12n, 45n * 10n ** 12n, 30);
if (process.env.WALLET) {
  const to = new PublicKey(process.env.WALLET);
  await airdrop(to, 12);
  await send([plasma, vein].flatMap((of) => [makeAccount(me, to, of), createMintToInstruction(of.mint, accountOf(to, of), me, 2_500_000n * 10n ** 6n, [], TOKEN_2022)]));
}
console.log("coins", plasma.mint.toBase58(), vein.mint.toBase58());
