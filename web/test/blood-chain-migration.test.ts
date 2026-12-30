import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  calcSolanaRentExemption,
  decodeMintSupplyBytes,
  SOLANA_ACCOUNT_STORAGE_OVERHEAD,
  SOLANA_LAMPORTS_PER_BYTE_YEAR,
  SOLANA_RENT_EXEMPTION_THRESHOLD,
} from "../src/lib/blood-chain-pure.ts";
import {
  parseStateBlockDetail,
  parseStateTxDetail,
} from "../src/lib/explorer-read.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, "..");

const SPL_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";

const SIG_A = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
const SIG_B = "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAnRqrDCn4ZGs1oCAktWBgee5Z1z7Q2t7M6tE5wG4qT9n1a";
const SIG_C = "3mX9pL2vQ8rN5tY7wB4cK6jH1fD8sA2gP9eU3zM5xC7vN2bR4kW6qT8yF1hJ3dG5sL9pV2mN4cX6zB8rK1wQ7eA2";

const BINANCE_HOT = "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9";
const WALLET_A = "PLaT9j1G4fh8iKeeevYCtmSy6yt1ZTdRCmDgjd9QAeE";
const WALLET_B = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const MINT_A = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
const LEADER_KEY = "7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2";
const BLOCK_HASH = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N";
const ALT_TABLE = "8uKzq9nHjHtuvGxMTRybhtrx9pqs4nXxpFyLhwDhduuK";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Map<string, bigint>([...BASE58_ALPHABET].map((ch, idx) => [ch, BigInt(idx)]));

function decodePubkey32(address: string): Uint8Array {
  let value = 0n;
  for (let i = 0; i < address.length; i++) {
    const digit = BASE58_MAP.get(address[i]);
    if (digit === undefined) throw new Error(`Invalid base58 char in ${address}`);
    value = value * 58n + digit;
  }
  const bytes: number[] = [];
  while (value > 0n) {
    bytes.push(Number(value & 0xffn));
    value >>= 8n;
  }
  bytes.reverse();
  let leadingZeros = 0;
  while (leadingZeros < address.length && address[leadingZeros] === "1") leadingZeros++;
  const out = new Uint8Array(leadingZeros + bytes.length);
  out.set(bytes, leadingZeros);
  assert.equal(out.length, 32, `Expected 32-byte pubkey for ${address}`);
  return out;
}

function makeMintBytes(options: {
  length?: number;
  supply: bigint;
  decimals: number;
  isInitialized?: number;
  accountTypeByte?: number;
}): Uint8Array {
  const len = options.length ?? 82;
  const buf = new Uint8Array(len);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (len >= 44) view.setBigUint64(36, options.supply, true);
  if (len >= 45) buf[44] = options.decimals;
  if (len >= 46) buf[45] = options.isInitialized ?? 1;
  if (len > 165 && options.accountTypeByte !== undefined) {
    buf[165] = options.accountTypeByte;
  }
  return buf;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function buildLegacySolTransferTxBase64(from: string, to: string, lamports: bigint): string {
  const ixData = new Uint8Array(12);
  const view = new DataView(ixData.buffer);
  view.setUint32(0, 2, true); // SystemProgram::Transfer
  view.setBigUint64(4, lamports, true);

  const wire = concatBytes(
    new Uint8Array([1]), // 1 signature
    new Uint8Array(64).fill(7), // signature placeholder
    new Uint8Array([1, 0, 1]), // header: 1 required signer, 0 readonly signed, 1 readonly unsigned
    new Uint8Array([3]), // 3 static account keys
    decodePubkey32(from),
    decodePubkey32(to),
    decodePubkey32(SYSTEM_PROGRAM),
    new Uint8Array(32).fill(9), // recent blockhash
    new Uint8Array([1]), // 1 instruction
    new Uint8Array([2, 2, 0, 1, ixData.length]), // programIdIndex=2, 2 accounts [0,1], dataLen=12
    ixData,
  );
  return Buffer.from(wire).toString("base64");
}

function buildV0InitMintTxBase64(payer: string, mint: string): string {
  const ixData = new Uint8Array([20]); // SPL Token initializeMint2
  const wire = concatBytes(
    new Uint8Array([1]), // 1 signature
    new Uint8Array(64).fill(5),
    new Uint8Array([0x80]), // versioned v0 prefix
    new Uint8Array([1, 0, 1]), // header
    new Uint8Array([3]), // 3 static keys
    decodePubkey32(payer),
    decodePubkey32(mint),
    decodePubkey32(SPL_TOKEN_PROGRAM),
    new Uint8Array(32).fill(3), // recent blockhash
    new Uint8Array([1]), // 1 instruction
    new Uint8Array([2, 1, 1, ixData.length]), // programIdIndex=2, 1 account [1], dataLen=1
    ixData,
    new Uint8Array([1]), // 1 address lookup table
    decodePubkey32(ALT_TABLE),
    new Uint8Array([1, 3]), // 1 writable index
    new Uint8Array([1, 4]), // 1 readonly index
  );
  return Buffer.from(wire).toString("base64");
}

function makeValidSig(index: number): string {
  const prefix = BASE58_ALPHABET[(index % 50) + 1] + BASE58_ALPHABET[(Math.floor(index / 50) % 50) + 1];
  return prefix + SIG_A.slice(2);
}

/**
 * Strips JavaScript/TypeScript `//` and `/* ... *\/` comments while preserving string and template literals
 * so static regression checks never false-positive on comments or break on `"https://..."` URLs.
 */
function stripCommentsPreserveStrings(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    // Single-line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      continue;
    }

    // Multi-line block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }

    // String or template literal
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = source[i];
        out += c;
        if (c === "\\" && i + 1 < len) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * Finds direct legacy `rpc("method", ...)` or `rpc<T>("method", ...)` calls in comment-stripped TypeScript source,
 * handling arbitrarily nested generic type arguments and multi-line formatting.
 */
function findDirectRpcCalls(source: string): string[] {
  const code = stripCommentsPreserveStrings(source);
  const found: string[] = [];
  const identRe = /\brpc\b/g;

  let match: RegExpExecArray | null;
  while ((match = identRe.exec(code)) !== null) {
    // Ignore property accesses like `client.rpc(...)`
    let prev = match.index - 1;
    while (prev >= 0 && /\s/.test(code[prev])) prev--;
    if (prev >= 0 && code[prev] === ".") continue;

    let pos = match.index + 3;
    while (pos < code.length && /\s/.test(code[pos])) pos++;

    // Optional generic type parameter list `<...>` with balanced angle brackets
    if (code[pos] === "<") {
      let depth = 0;
      while (pos < code.length) {
        const ch = code[pos];
        if (ch === '"' || ch === "'" || ch === "`") {
          const quote = ch;
          pos++;
          while (pos < code.length) {
            if (code[pos] === "\\") {
              pos += 2;
              continue;
            }
            if (code[pos++] === quote) break;
          }
          continue;
        }
        if (ch === "=" && code[pos + 1] === ">") {
          pos += 2;
          continue;
        }
        if (ch === "<") depth++;
        else if (ch === ">") {
          depth--;
          if (depth === 0) {
            pos++;
            break;
          }
        }
        pos++;
      }
      while (pos < code.length && /\s/.test(code[pos])) pos++;
    }

    if (code[pos] !== "(") continue;
    pos++;
    while (pos < code.length && /\s/.test(code[pos])) pos++;

    const quote = code[pos];
    if (quote !== '"' && quote !== "'" && quote !== "`") continue;
    pos++;
    const start = pos;
    while (pos < code.length && code[pos] !== quote) {
      if (code[pos] === "\\") pos++;
      pos++;
    }
    if (pos < code.length && code[pos] === quote) {
      found.push(code.slice(start, pos));
    }
  }

  return found;
}

// ---------------------------------------------------------------------------
// 1. Pure Solana Rent-Exemption Math (`blood-chain-pure.ts`)
// ---------------------------------------------------------------------------

test("calcSolanaRentExemption matches exact mainnet lamport rent formula and clamps invalid lengths", () => {
  assert.equal(SOLANA_ACCOUNT_STORAGE_OVERHEAD, 128);
  assert.equal(SOLANA_LAMPORTS_PER_BYTE_YEAR, 3480);
  assert.equal(SOLANA_RENT_EXEMPTION_THRESHOLD, 2);

  // Exact locked mainnet values
  assert.equal(calcSolanaRentExemption(0), 890_880);
  assert.equal(calcSolanaRentExemption(82), 1_461_600);
  assert.equal(calcSolanaRentExemption(165), 2_039_280);
  assert.equal(calcSolanaRentExemption(216), 2_394_240);

  // Negative, fractional, and non-finite inputs clamp cleanly
  assert.equal(calcSolanaRentExemption(-5), 890_880);
  assert.equal(calcSolanaRentExemption(-1_000), 890_880);
  assert.equal(calcSolanaRentExemption(Number.NaN), 890_880);
  assert.equal(calcSolanaRentExemption(Number.POSITIVE_INFINITY), 890_880);
  assert.equal(calcSolanaRentExemption(Number.NEGATIVE_INFINITY), 890_880);
  assert.equal(calcSolanaRentExemption(82.9), 1_461_600);
});

// ---------------------------------------------------------------------------
// 2. Binary SPL Token & Token-2022 Mint Supply Decoder (`blood-chain-pure.ts`)
// ---------------------------------------------------------------------------

test("decodeMintSupplyBytes decodes valid 82-byte SPL and extended Token-2022 mints accurately", () => {
  // Standard 82-byte SPL Token mint (1B tokens with 6 decimals)
  const splMint = makeMintBytes({ supply: 1_000_000_000_000_000n, decimals: 6, isInitialized: 1 });
  assert.deepEqual(decodeMintSupplyBytes(SPL_TOKEN_PROGRAM, splMint), {
    amount: "1000000000000000",
    decimals: 6,
  });

  // Maximum u64 supply (verifies exact decimal string precision beyond Number.MAX_SAFE_INTEGER)
  const maxU64Mint = makeMintBytes({ supply: 18_446_744_073_709_551_615n, decimals: 18, isInitialized: 1 });
  assert.deepEqual(decodeMintSupplyBytes(SPL_TOKEN_PROGRAM, maxU64Mint), {
    amount: "18446744073709551615",
    decimals: 18,
  });

  // Zero supply with 0 decimals on plain 82-byte Token-2022 mint
  const zeroMint = makeMintBytes({ supply: 0n, decimals: 0, isInitialized: 1 });
  assert.deepEqual(decodeMintSupplyBytes(TOKEN_2022_PROGRAM, zeroMint), {
    amount: "0",
    decimals: 0,
  });

  // Valid Token-2022 extended mint (>165 bytes with AccountType::Mint === 1 at byte 165)
  const extMint = makeMintBytes({
    length: 234,
    supply: 42_000_000_000_000n,
    decimals: 9,
    isInitialized: 1,
    accountTypeByte: 1,
  });
  assert.deepEqual(decodeMintSupplyBytes(TOKEN_2022_PROGRAM, extMint), {
    amount: "42000000000000",
    decimals: 9,
  });

  // Subarray view with non-zero byteOffset must read from relative offset 36
  const backing = new Uint8Array(120);
  backing.set(splMint, 16);
  const sliced = backing.subarray(16, 16 + 82);
  assert.deepEqual(decodeMintSupplyBytes(SPL_TOKEN_PROGRAM, sliced), {
    amount: "1000000000000000",
    decimals: 6,
  });
});

test("decodeMintSupplyBytes rejects wrong owner, uninitialized mints, wrong lengths, and invalid decimals", () => {
  const validSpl = makeMintBytes({ supply: 1_000_000n, decimals: 6, isInitialized: 1 });

  // Wrong owner
  assert.equal(decodeMintSupplyBytes(SYSTEM_PROGRAM, validSpl), null);
  assert.equal(decodeMintSupplyBytes(PUMP_PROGRAM, validSpl), null);
  assert.equal(decodeMintSupplyBytes("", validSpl), null);

  // Uninitialized mint (byte 45 !== 1)
  assert.equal(
    decodeMintSupplyBytes(SPL_TOKEN_PROGRAM, makeMintBytes({ supply: 1_000_000n, decimals: 6, isInitialized: 0 })),
    null,
  );
  assert.equal(
    decodeMintSupplyBytes(SPL_TOKEN_PROGRAM, makeMintBytes({ supply: 1_000_000n, decimals: 6, isInitialized: 2 })),
    null,
  );

  // Wrong lengths: short buffers, 83 bytes, 165-byte token account, or >165 bytes with AccountType !== 1
  assert.equal(decodeMintSupplyBytes(SPL_TOKEN_PROGRAM, new Uint8Array(0)), null);
  assert.equal(decodeMintSupplyBytes(SPL_TOKEN_PROGRAM, new Uint8Array(81)), null);
  assert.equal(
    decodeMintSupplyBytes(SPL_TOKEN_PROGRAM, makeMintBytes({ length: 83, supply: 100n, decimals: 6 })),
    null,
  );
  assert.equal(
    decodeMintSupplyBytes(SPL_TOKEN_PROGRAM, makeMintBytes({ length: 165, supply: 100n, decimals: 6 })),
    null,
  );
  assert.equal(
    decodeMintSupplyBytes(
      TOKEN_2022_PROGRAM,
      makeMintBytes({ length: 170, supply: 100n, decimals: 6, accountTypeByte: 2 }),
    ),
    null,
  );
  assert.equal(
    decodeMintSupplyBytes(
      TOKEN_2022_PROGRAM,
      makeMintBytes({ length: 170, supply: 100n, decimals: 6, accountTypeByte: 0 }),
    ),
    null,
  );

  // Invalid decimals (> 18)
  assert.equal(
    decodeMintSupplyBytes(SPL_TOKEN_PROGRAM, makeMintBytes({ supply: 100n, decimals: 19 })),
    null,
  );
  assert.equal(
    decodeMintSupplyBytes(TOKEN_2022_PROGRAM, makeMintBytes({ supply: 100n, decimals: 255 })),
    null,
  );
});

// ---------------------------------------------------------------------------
// 3. Level 3 Blood State NVMe Block & Tx Parsers (`explorer-read.ts`)
// ---------------------------------------------------------------------------

test("parseStateBlockDetail parses Blood State NVMe blocks, enriches with /live metadata, and rejects bad payloads", () => {
  const slot = 345_678_901;
  const statePayload = {
    found: true,
    slot,
    blockhash: BLOCK_HASH,
    parentSlot: slot - 1,
    blockTime: 1_750_000_000,
    txCount: 42,
    signatures: [
      SIG_A,
      { signature: SIG_B, err: null, execVerified: true },
      SIG_A, // duplicate ignored
      "not-a-valid-sig",
      {
        signature: SIG_C,
        err: "CustomError",
        execVerified: true,
        signer: WALLET_A,
        fee: 5_000,
        blockTime: 1_750_000_001,
      },
    ],
  };

  const livePayload = {
    blocks: [
      [slot, BLOCK_HASH, [0, LEADER_KEY, 1], 128, 42, 3, 1_750_000_000, 14, slot - 1],
    ],
  };

  const parsed = parseStateBlockDetail(slot, statePayload, livePayload);
  assert.ok(parsed);
  assert.equal(parsed.block.source, "blood");
  assert.equal(parsed.block.slot, slot);
  assert.equal(parsed.block.parent, slot - 1);
  assert.equal(parsed.block.hash, BLOCK_HASH);
  assert.equal(parsed.block.at, 1_750_000_000_000);
  assert.equal(parsed.block.txCount, 42);
  assert.equal(parsed.block.leader, LEADER_KEY);
  assert.equal(parsed.block.lateMs, 14);
  assert.equal(parsed.block.shreds, 128);
  assert.equal(parsed.block.signatures, 3);
  assert.equal(parsed.txs.length, 3);
  assert.equal(parsed.txs[0].sig, SIG_A);
  // Bare signature string without execution verification must be unknown (ok: null)
  assert.equal(parsed.txs[0].ok, null);
  assert.equal(parsed.txs[0].status, "unknown");
  assert.equal(parsed.txs[1].sig, SIG_B);
  assert.equal(parsed.txs[1].ok, true);
  assert.equal(parsed.txs[1].status, "ok");
  assert.equal(parsed.txs[2].sig, SIG_C);
  assert.equal(parsed.txs[2].ok, false);
  assert.equal(parsed.txs[2].status, "failed");
  assert.equal(parsed.txs[2].signer, WALLET_A);
  assert.equal(parsed.txs[2].fee, 5_000);
  assert.equal(parsed.txs[2].at, 1_750_000_001_000);

  // Caps rendered txs at 160 while preserving total valid signature count
  const manySigs = Array.from({ length: 200 }, (_, idx) => makeValidSig(idx));
  const capped = parseStateBlockDetail(slot, {
    found: true,
    slot,
    blockhash: SYSTEM_PROGRAM, // placeholder hash normalized to null
    parentSlot: slot - 1,
    blockTime: 1_750_000_000,
    txCount: 200,
    signatures: manySigs,
  });
  assert.ok(capped);
  assert.equal(capped.block.hash, null);
  assert.equal(capped.txs.length, 160);
  assert.equal(capped.block.signatures, 200);

  // Rejection cases
  assert.equal(parseStateBlockDetail(slot, { found: false, slot }), null);
  assert.equal(parseStateBlockDetail(slot, { found: true, slot: slot + 1 }), null);
  assert.equal(parseStateBlockDetail(0, statePayload), null);
  assert.equal(parseStateBlockDetail(-1, statePayload), null);
  assert.equal(parseStateBlockDetail(slot, null), null);
  assert.equal(parseStateBlockDetail(slot, []), null);
});

test("parseStateTxDetail parses Blood State NVMe transactions with raw wire decoding and graceful fallback", () => {
  // 1. Legacy wire transaction with SystemProgram SOL transfer (funding from Binance hot wallet)
  const legacyWire = buildLegacySolTransferTxBase64(BINANCE_HOT, WALLET_A, 1_500_000_000n);
  const fundingTx = parseStateTxDetail(SIG_A, {
    found: true,
    slot: 345_678_910,
    blockTime: 1_750_000_100,
    fee: 5_000,
    err: null,
    execVerified: true,
    rawBase64: legacyWire,
    signers: [BINANCE_HOT],
    programs: [SYSTEM_PROGRAM],
  });
  assert.ok(fundingTx);
  assert.equal(fundingTx.sig, SIG_A);
  assert.equal(fundingTx.source, "blood");
  assert.equal(fundingTx.slot, 345_678_910);
  assert.equal(fundingTx.at, 1_750_000_100_000);
  assert.equal(fundingTx.ok, true);
  assert.equal(fundingTx.status, "ok");
  assert.equal(fundingTx.err, null);
  assert.equal(fundingTx.fee, 5_000);
  assert.equal(fundingTx.kind, "funding");
  assert.equal(fundingTx.signer, BINANCE_HOT);
  assert.equal(fundingTx.sol, 1.5);
  assert.equal(fundingTx.funder, BINANCE_HOT);
  assert.equal(fundingTx.funderLabel, "Binance");
  assert.equal(fundingTx.accountCount, 3);
  assert.equal(fundingTx.ixCount, 1);
  assert.equal(fundingTx.instructions.length, 1);
  assert.equal(fundingTx.instructions[0].program, SYSTEM_PROGRAM);
  assert.equal(fundingTx.instructions[0].programName, "System Program");
  assert.equal(fundingTx.instructions[0].type, "transfer");
  assert.deepEqual(fundingTx.instructions[0].accounts, [BINANCE_HOT, WALLET_A]);

  // 2. Versioned v0 wire transaction initializing a new SPL mint with ALT account counting (unverified -> ok: null)
  const v0Wire = buildV0InitMintTxBase64(WALLET_A, MINT_A);
  const createTx = parseStateTxDetail(SIG_B, {
    found: true,
    slot: 345_678_912,
    blockTime: 1_750_000_120,
    fee: 10_000,
    err: null,
    execVerified: false,
    rawBase64: v0Wire,
    signers: [],
    programs: [],
  });
  assert.ok(createTx);
  assert.equal(createTx.ok, null);
  assert.equal(createTx.status, "unknown");
  assert.equal(createTx.kind, "create");
  assert.equal(createTx.mint, MINT_A);
  assert.equal(createTx.signer, WALLET_A);
  assert.equal(createTx.program, SPL_TOKEN_PROGRAM);
  assert.equal(createTx.programName, "SPL Token");
  assert.equal(createTx.accountCount, 5); // 3 static + 2 ALT loaded
  assert.equal(createTx.ixCount, 1);
  assert.equal(createTx.instructions[0].type, "initializeMint2");

  // 3. Verified failed transaction with corrupted rawBase64 gracefully falls back to JSON metadata
  const failedTx = parseStateTxDetail(SIG_C, {
    found: true,
    slot: 345_678_915,
    blockTime: 1_750_000_150,
    fee: 25_000,
    err: { InstructionError: [0, { Custom: 6000 }] },
    execVerified: true,
    rawBase64: "!!!not-valid-base64!!!",
    signers: [WALLET_B],
    programs: [COMPUTE_BUDGET_PROGRAM, PUMP_PROGRAM],
  });
  assert.ok(failedTx);
  assert.equal(failedTx.ok, false);
  assert.equal(failedTx.status, "failed");
  assert.ok(failedTx.err && failedTx.err.includes("InstructionError"));
  assert.equal(failedTx.signer, WALLET_B);
  assert.equal(failedTx.program, PUMP_PROGRAM);
  assert.equal(failedTx.programName, "pump.fun");
  assert.equal(failedTx.instructions.length, 2);

  // 4. Rejection cases
  assert.equal(parseStateTxDetail("bad-sig", { found: true, slot: 100 }), null);
  assert.equal(parseStateTxDetail(SIG_A, { found: false, slot: 100 }), null);
  assert.equal(parseStateTxDetail(SIG_A, { found: true, slot: 0 }), null);
  assert.equal(parseStateTxDetail(SIG_A, null), null);
});

// ---------------------------------------------------------------------------
// 4. Zero Legacy Direct-RPC Regression Guard Test
// ---------------------------------------------------------------------------

const MIGRATED_ROUTE_FILES = [
  "src/app/api/curve/[mint]/route.ts",
  "src/app/api/launch-curve/[mint]/route.ts",
  "src/app/api/venues/[one]/[other]/route.ts",
  "src/app/api/wallet/[address]/route.ts",
  "src/app/api/blockhash/route.ts",
  "src/app/api/tx/[signature]/route.ts",
  "src/app/api/safety/[mint]/route.ts",
  "src/lib/about-server.ts",
  "src/lib/token-facts.ts",
  "src/lib/bank.ts",
  "src/lib/pool-list.ts",
  "src/app/api/maker/[wallet]/route.ts",
] as const;

const FORBIDDEN_DIRECT_RPC_METHODS = new Set<string>([
  "getMultipleAccounts",
  "getAccountInfo",
  "getBalance",
  "getTokenAccountsByOwner",
  "getSignatureStatuses",
  "getLatestBlockhash",
  "getMinimumBalanceForRentExemption",
  "getTokenSupply",
]);

const HEART_URL_DECL_RE = /^const HEART_URL = process\.env\.HEART_URL \?\? .+;$/m;

test("Zero Legacy Direct-RPC Regression Guard: migrated routes never call legacy rpc(...) methods directly and bank.ts preserves HEART_URL", () => {
  const violations: string[] = [];

  for (const relPath of MIGRATED_ROUTE_FILES) {
    const absPath = resolve(WEB_ROOT, relPath);
    const source = readFileSync(absPath, "utf8");
    const directCalls = findDirectRpcCalls(source);
    for (const method of directCalls) {
      if (FORBIDDEN_DIRECT_RPC_METHODS.has(method)) {
        violations.push(`${relPath} calls legacy rpc("${method}") directly`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found forbidden legacy direct rpc(...) calls:\n${violations.join("\n")}`,
  );

  // Verify web/src/lib/bank.ts preserves the HEART_URL declaration cleanly across private and public builds
  const bankSource = readFileSync(resolve(WEB_ROOT, "src/lib/bank.ts"), "utf8");
  assert.match(
    bankSource,
    HEART_URL_DECL_RE,
    "web/src/lib/bank.ts must preserve its HEART_URL declaration",
  );
});

test("Forensics server guard: strictly uses Blood SVM nodeData and /market/explorer/address fundingChain with zero Helius fallback", () => {
  const forensicsSource = readFileSync(resolve(WEB_ROOT, "src/lib/forensics-server.ts"), "utf8");
  const code = stripCommentsPreserveStrings(forensicsSource);

  assert.ok(
    code.includes("/market/forensics/${mint}"),
    "forensics-server.ts must query Blood SVM /market/forensics/<mint>",
  );
  assert.ok(
    code.includes("/market/explorer/address/${wallet}"),
    "forensics-server.ts must check Blood SVM /market/explorer/address/<wallet> fundingChain",
  );
  assert.ok(
    code.includes("parseSvmAddress"),
    "forensics-server.ts must parse Blood SVM explorer fundingChain via parseSvmAddress",
  );
  assert.equal(
    code.includes("helius-rpc.com"),
    false,
    "forensics-server.ts must NOT contain any Helius RPC fallback",
  );
  assert.equal(
    code.includes("HELIUS_API_KEY"),
    false,
    "forensics-server.ts must NOT read HELIUS_API_KEY",
  );

  // Verify no direct legacy rpc(...) calls exist in forensics-server.ts either
  const directCalls = findDirectRpcCalls(forensicsSource).filter((m) =>
    FORBIDDEN_DIRECT_RPC_METHODS.has(m),
  );
  assert.deepEqual(directCalls, []);
});
