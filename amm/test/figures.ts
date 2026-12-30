// Measures the built program for the docs: a pool byte for byte, what each instruction costs, how long every step of the
// build is, and one function in every language on the way. Writes one JSON file, whose path is the only argument.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  HOUSE, PROGRAM, SOL, TOKEN, TOKEN_2022, accountOf, authorityOf, collect, deposit, makeAccount, openPool, swap, trade, withdraw, wrap,
  type Filling, type Pool, type Swapping,
} from "../../web/src/lib/amm.ts";
import { BUILD, World } from "./world.ts";

const world = new World();
const [a, b] = [world.mint(TOKEN, 9), world.namedMint()];
const user = world.user();
for (const m of [a, b]) world.give(user.publicKey, m, 10n ** 18n);

type Cost = { all: number; own: number; token: number; token2022: number };

/** The units of our program in the last transaction, and how many of them went to the token programs it called. */
function cost(): Cost {
  const ids = { [world.program.toBase58()]: "all", [TOKEN.toBase58()]: "token", [TOKEN_2022.toBase58()]: "token2022" } as const;
  const sum = { all: 0, own: 0, token: 0, token2022: 0 };
  let inside = false;
  for (const line of world.logs) {
    const [, id, does] = /^Program (\w+) (invoke \[1\]|consumed (?:\d+))/.exec(line) ?? [];
    if (!id) continue;
    if (does.startsWith("invoke")) inside = id === world.program.toBase58();
    else if (inside && id in ids) sum[ids[id as keyof typeof ids]] += Number(does.slice(9));
  }
  return { ...sum, own: sum.all - sum.token - sum.token2022 };
}

const of: Filling & { pool: Pool } = world.open(a, b);
const units: Record<string, Cost> = { open: cost() };
world.fill(of, user, 1_000_000_000_000n, 4_000_000_000n);
const mine = { ...of, user: user.publicKey };
const [x, y] = [{ ...of.a, vault: of.pool.a.vault }, { ...of.b, vault: of.pool.b.vault }];
const base = { program: of.program, user: user.publicKey, pool: of.pool.address };
world.send([deposit(mine, 7_000_000_000n, 30_000_000n, 0n)], user);
units.deposit = cost();
world.send([swap({ ...base, from: x, to: y }, 1_234_567_891n, 0n)], user);
units.swap = cost();
world.send([swap({ ...base, from: y, to: x }, 1_234_567n, 0n)], user);
units.back = cost();
world.send([withdraw(mine, 1_234_567n, 0n, 0n)], user);
units.withdraw = cost();
world.send([makeAccount(user.publicKey, HOUSE, a), makeAccount(user.publicKey, HOUSE, b)], user);
world.send([collect(world.program, of.pool, a, b)], user);
units.collect = cost();
if (world.amount(accountOf(HOUSE, a)) === 0n) throw new Error("nothing was collected");

/** The pool the docs show: SOL and USDC at their real addresses, under the program's own address, the same every time. */
function example() {
  const world = new World("plasmamm.so", PROGRAM);
  const fixed = (name: string) => Keypair.fromSeed(createHash("sha256").update(`plasmamm docs ${name}`).digest());
  const usdc = { mint: new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), program: TOKEN };
  const mint = Buffer.alloc(82);
  mint.writeUInt32LE(1, 0);
  world.bank.publicKey.toBuffer().copy(mint, 4);
  mint.set([6, 1], 44);
  world.svm.setAccount({ address: usdc.mint.toBase58(), data: new Uint8Array(mint), executable: false, lamports: 10n ** 9n, programAddress: TOKEN.toBase58(), space: 82n } as never);
  const [user, pool, shares] = [fixed("user"), fixed("pool"), fixed("shares")];
  world.fund(user.publicKey, 1_000);
  world.give(user.publicKey, usdc, 100_000_000_000n);
  world.send(
    openPool({ program: PROGRAM, payer: user.publicKey, pool: pool.publicKey, sharesMint: shares.publicKey, a: SOL, b: usdc, fee: 100, rent: { pool: world.rent(216), mint: world.rent(82) } }),
    user, pool, shares,
  );
  const of = { program: PROGRAM, user: user.publicKey, pool: world.pool(pool.publicKey), a: SOL, b: usdc };
  world.send([...wrap(user.publicKey, 600_000_000_000n)], user);
  world.fill(of, user, 500_000_000_000n, 30_000_000_000n);
  const before = world.pool(pool.publicKey);
  const amount = 10_000_000_000n;
  const done = trade(amount, before.a.has, before.b.has, before.fee)!;
  const order: Swapping = { program: PROGRAM, user: user.publicKey, pool: pool.publicKey, from: { ...SOL, vault: before.a.vault }, to: { ...usdc, vault: before.b.vault } };
  const call = swap(order, amount, (done.out * 995n) / 1_000n);
  world.send([call], user);
  const after = world.pool(pool.publicKey);
  const numbers = (from: Pool) => ({ a: String(from.a.has), b: String(from.b.has), owesA: String(from.a.owes), owesB: String(from.b.owes), shares: String(from.shares) });
  return {
    address: pool.publicKey.toBase58(),
    authority: authorityOf(pool.publicKey, PROGRAM).toBase58(),
    bytes: Buffer.from(world.data(pool.publicKey)!).toString("base64"),
    before: numbers(before),
    after: numbers(after),
    swap: { amount: String(amount), fee: String(done.fee), out: String(done.out), data: Buffer.from(call.data).toString("base64") },
    /** How long the data of every account is that the swap names, in its order. */
    accounts: call.keys.map(({ pubkey }) => world.data(pubkey)?.length ?? 0),
  };
}

/** One function as LLVM code and as Solana's own, without the names a compiler gives. */
function forms(name: string) {
  const own = new RegExp(`"?blood\\$plasmamm_plasmamm\\.${name}\\$\\w+"?`, "g");
  const ir = readFileSync(`${BUILD}/plasmamm.ll`, "utf8").match(/^define [^]*?^}/gm)!.find((body) => own.test(body.split("\n")[0]))!;
  own.lastIndex = 0;
  const tools = process.env.SOLANA_LLVM_BIN ?? `${process.env.HOME}/.cache/solana/v1.57/platform-tools/llvm/bin`;
  const all = execFileSync(`${tools}/llvm-objdump`, ["-d", "--no-show-raw-insn", `${BUILD}/plasmamm.o`], { encoding: "utf8" });
  const body = all.split(/^[0-9a-f]+ </m).find((part) => part.startsWith(`blood$plasmamm_plasmamm.${name}$`))!;
  const steps = [...body.matchAll(/^\s+[0-9a-f]+:\s+(.+)$/gm)].map(([, step]) => step.trim().replace(/\s+/g, " "));
  return { ir: ir.replace(own, name).replace(/ noundef| unnamed_addr| #\d+| fastcc/g, ""), sbpf: steps };
}

const size = (name: string) => statSync(`${BUILD}/${name}`).size;
const pieces = readdirSync(`${BUILD}/ir`).filter((name) => name.endsWith(".ll"));
const program = readFileSync(`${BUILD}/plasmamm.so`);
// The only code segment of the file, found through its program headers.
const at = Number(program.readBigUInt64LE(32));
const headers = Array.from({ length: program.readUInt16LE(56) }, (_, i) => program.subarray(at + i * 56, at + i * 56 + 56));
const text = headers.find((header) => header.readUInt32LE(0) === 1 && header.readUInt32LE(4) === 1);
if (!text) throw new Error("the program has no code");
const [from, long] = [Number(text.readBigUInt64LE(8)), Number(text.readBigUInt64LE(32))];
const sources = readdirSync("../src").filter((name) => name.endsWith(".blood") && !/tests|package/.test(name)).sort();

writeFileSync(
  process.argv[2],
  `${JSON.stringify({
    pool: example(),
    units,
    build: {
      pieces: pieces.length,
      ir: pieces.reduce((sum, name) => sum + size(`ir/${name}`), 0),
      linked: size("linked.ll"),
      small: size("small.ll"),
      solana: size("plasmamm.ll"),
      object: size("plasmamm.o"),
      program: program.length,
      code: long,
    },
    lines: Object.fromEntries(sources.map((name) => [name, readFileSync(`../src/${name}`, "utf8").trimEnd().split("\n").length])),
    bytes: sources.reduce((sum, name) => sum + Buffer.byteLength(readFileSync(`../src/${name}`, "utf8")), 0),
    text: program.subarray(from, from + 512).toString("base64"),
    multiply: forms("multiply"),
  })}\n`,
);
