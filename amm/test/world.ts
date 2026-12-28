// A small Solana in memory with the real token programs and our program in it.
import { readFileSync } from "node:fs";
import {
  AuthorityType, ExtensionType, createInitializeAccount3Instruction, createInitializeInstruction, createInitializeMetadataPointerInstruction,
  createInitializeMint2Instruction, createMintToInstruction, createSetAuthorityInstruction, createTransferCheckedInstruction, getMintLen,
} from "@solana/spl-token";
import { pack, type TokenMetadata } from "@solana/spl-token-metadata";
import { Keypair, PublicKey, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { address, getTransactionDecoder, lamports } from "@solana/kit";
import { FailedTransactionMetadata, LiteSVM } from "litesvm";
import { TOKEN, TOKEN_2022, accountOf, deposit, makeAccount, openPool, readPool, type Filling, type MintOf, type Pool } from "../../web/src/lib/amm.ts";

export const BUILD = process.env.BUILD ?? `${process.env.HOME}/.cache/blood-client/amm/build`;

export class Refused extends Error {
  code: number | null;
  logs: string[];
  constructor(message: string, code: number | null, logs: string[]) {
    super(message);
    this.code = code;
    this.logs = logs;
  }
}

export interface TestMint extends MintOf {
  decimals: number;
}

export class World {
  svm = new LiteSVM().withNativeMints();
  program: PublicKey;
  /** Mints every token and pays for everything. */
  bank = Keypair.generate();
  /** What the last transaction that went through wrote. */
  logs: string[] = [];

  constructor(file = "plasmamm.so", program = Keypair.generate().publicKey) {
    this.program = program;
    this.svm.addProgram(address(this.program.toBase58()), readFileSync(`${BUILD}/${file}`));
    this.fund(this.bank.publicKey, 100_000);
  }

  fund(to: PublicKey, sol: number) {
    const done = this.svm.airdrop(address(to.toBase58()), lamports(BigInt(Math.round(sol * 1e9))));
    if (!done || done instanceof FailedTransactionMetadata) throw new Error("no SOL left to give");
  }

  user(sol = 100): Keypair {
    const user = Keypair.generate();
    this.fund(user.publicKey, sol);
    return user;
  }

  /** Sends one transaction. Returns the compute units it took, or throws with the number the program refused with. */
  send(instructions: TransactionInstruction[], ...signers: Keypair[]): number {
    const tx = new Transaction({ feePayer: signers[0].publicKey, recentBlockhash: this.svm.latestBlockhash() });
    tx.add(...instructions);
    tx.sign(...signers);
    const result = this.svm.sendTransaction(getTransactionDecoder().decode(tx.serialize()));
    // The same transaction may be sent twice in a test.
    this.svm.expireBlockhash();
    if (result instanceof FailedTransactionMetadata) {
      const logs = result.meta().logs();
      const code = logs.join("\n").match(/custom program error: 0x([0-9a-f]+)/)?.[1];
      throw new Refused(`${result.toString()}\n${logs.join("\n")}`, code ? parseInt(code, 16) : null, logs);
    }
    this.logs = result.logs();
    return Number(result.computeUnitsConsumed());
  }

  data(of: PublicKey): Uint8Array | null {
    const account = this.svm.getAccount(address(of.toBase58()));
    return account.exists ? new Uint8Array(account.data) : null;
  }

  amount(of: PublicKey): bigint {
    const data = this.data(of);
    return data ? Buffer.from(data).readBigUInt64LE(64) : 0n;
  }

  pool(at: PublicKey): Pool {
    const pool = readPool(at, this.data(at)!);
    if (!pool) throw new Error("not a pool");
    return pool;
  }

  rent = (len: number) => Number(this.svm.minimumBalanceForRentExemption(BigInt(len)));

  /** A mint of either program. `prepare` may add extensions, as `space` more bytes. */
  mint(program = TOKEN, decimals = 6, extensions: ExtensionType[] = [], prepare?: (mint: PublicKey) => TransactionInstruction[]): TestMint {
    const key = Keypair.generate();
    const space = getMintLen(extensions);
    this.send(
      [
        SystemProgram.createAccount({ fromPubkey: this.bank.publicKey, newAccountPubkey: key.publicKey, space, lamports: this.rent(space), programId: program }),
        ...(prepare?.(key.publicKey) ?? []),
        createInitializeMint2Instruction(key.publicKey, decimals, this.bank.publicKey, null, program),
      ],
      this.bank, key,
    );
    return { mint: key.publicKey, program, decimals };
  }

  /** A mint as pump.fun makes them: Token-2022 with its name inside. */
  namedMint(decimals = 6): TestMint {
    const key = Keypair.generate();
    const metadata: TokenMetadata = { mint: key.publicKey, name: "Test coin", symbol: "TEST", uri: "https://bloodclient.app/coin.json", additionalMetadata: [] };
    const space = getMintLen([ExtensionType.MetadataPointer]);
    const bank = this.bank.publicKey;
    this.send(
      [
        SystemProgram.createAccount({
          fromPubkey: bank, newAccountPubkey: key.publicKey, space, programId: TOKEN_2022,
          lamports: this.rent(space + 4 + pack(metadata).length),
        }),
        createInitializeMetadataPointerInstruction(key.publicKey, bank, key.publicKey, TOKEN_2022),
        createInitializeMint2Instruction(key.publicKey, decimals, bank, null, TOKEN_2022),
        createInitializeInstruction({
          programId: TOKEN_2022, metadata: key.publicKey, updateAuthority: bank, mint: key.publicKey, mintAuthority: bank,
          name: metadata.name, symbol: metadata.symbol, uri: metadata.uri,
        }),
      ],
      this.bank, key,
    );
    return { mint: key.publicKey, program: TOKEN_2022, decimals };
  }

  give(to: PublicKey, of: MintOf, amount: bigint) {
    this.send(
      [makeAccount(this.bank.publicKey, to, of), createMintToInstruction(of.mint, accountOf(to, of), this.bank.publicKey, amount, [], of.program)],
      this.bank,
    );
  }

  /** Sends tokens straight to an account, past the program. */
  drop(from: Keypair, of: TestMint, to: PublicKey, amount: bigint) {
    this.send([createTransferCheckedInstruction(accountOf(from.publicKey, of), of.mint, to, from.publicKey, amount, of.decimals, [], of.program)], from);
  }

  /** A bare token account of any owner. */
  account(of: MintOf, owner: PublicKey, space = 165): PublicKey {
    const key = Keypair.generate();
    this.send(
      [
        SystemProgram.createAccount({ fromPubkey: this.bank.publicKey, newAccountPubkey: key.publicKey, space, lamports: this.rent(space), programId: of.program }),
        createInitializeAccount3Instruction(key.publicKey, of.mint, owner, of.program),
      ],
      this.bank, key,
    );
    return key.publicKey;
  }

  open(a: MintOf, b: MintOf, fee = 100, pool = Keypair.generate()): Filling & { pool: Pool } {
    const shares = Keypair.generate();
    this.send(
      openPool({ program: this.program, payer: this.bank.publicKey, pool: pool.publicKey, sharesMint: shares.publicKey, a, b, fee, rent: { pool: this.rent(POOL_LEN), mint: this.rent(82) } }),
      this.bank, pool, shares,
    );
    return { program: this.program, user: this.bank.publicKey, pool: this.pool(pool.publicKey), a, b };
  }

  fill(of: Filling, user: Keypair, a: bigint, b: bigint, least = 0n): number {
    const mine = { ...of, user: user.publicKey };
    return this.send([makeAccount(user.publicKey, user.publicKey, { mint: of.pool.sharesMint, program: TOKEN }), deposit(mine, a, b, least)], user);
  }
}

const POOL_LEN = 216;
export { AuthorityType, createSetAuthorityInstruction };
