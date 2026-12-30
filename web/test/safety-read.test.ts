import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { base58 } from "../src/lib/base58.ts";
import {
  classifyLpLock,
  computeHolderConcentration,
  extractPoolLpMint,
  INCINERATOR_ADDRESS,
  isLockAccount,
  METEORA_DLMM_PROGRAM,
  ORCA_WHIRLPOOL_PROGRAM,
  parseMetaplexMutable,
  parseMintSafety,
  parsePoolLpState,
  parsePumpCurve,
  parseTokenAccount,
  PUMP_PROGRAM,
  PUMP_SWAP_PROGRAM,
  RAYDIUM_AMM_PROGRAM,
  RAYDIUM_CLMM_PROGRAM,
  RAYDIUM_CPMM_PROGRAM,
  SYSTEM_PROGRAM,
  TOKEN_2022_PROGRAM,
  TOKEN_PROGRAM,
  vaultsOf,
} from "../src/lib/safety-read.ts";

function filledKey(seed: number): Uint8Array {
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = (seed + i * 7) & 0xff || 1;
  return bytes;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function encodeBorshString(value: string): Uint8Array {
  const utf8 = new TextEncoder().encode(value);
  const out = new Uint8Array(4 + utf8.length);
  new DataView(out.buffer).setUint32(0, utf8.length, true);
  out.set(utf8, 4);
  return out;
}

function buildMint(opts: {
  mintAuthority?: Uint8Array | null;
  freezeAuthority?: Uint8Array | null;
  supply?: bigint;
  decimals?: number;
  initialized?: boolean;
  extensions?: { type: number; body: Uint8Array }[];
}): Uint8Array {
  const hasExt = Boolean(opts.extensions && opts.extensions.length > 0);
  const base = new Uint8Array(hasExt ? 166 : 82);
  const view = new DataView(base.buffer);
  if (opts.mintAuthority) {
    view.setUint32(0, 1, true);
    base.set(opts.mintAuthority, 4);
  }
  view.setBigUint64(36, opts.supply ?? 1_000_000_000_000_000n, true);
  base[44] = opts.decimals ?? 6;
  base[45] = opts.initialized === false ? 0 : 1;
  if (opts.freezeAuthority) {
    view.setUint32(46, 1, true);
    base.set(opts.freezeAuthority, 50);
  }
  if (!hasExt) return base;
  base[165] = 1; // AccountType::Mint
  const chunks: Uint8Array[] = [base];
  for (const ext of opts.extensions!) {
    const hdr = new Uint8Array(4);
    const hv = new DataView(hdr.buffer);
    hv.setUint16(0, ext.type, true);
    hv.setUint16(2, ext.body.length, true);
    chunks.push(hdr, ext.body);
  }
  return concatBytes(...chunks);
}

function buildTransferFeeBody(opts: {
  configAuthority?: Uint8Array | null;
  olderEpoch?: bigint;
  olderBps: number;
  newerEpoch?: bigint;
  newerBps: number;
}): Uint8Array {
  const body = new Uint8Array(108);
  const view = new DataView(body.buffer);
  if (opts.configAuthority) body.set(opts.configAuthority, 0);
  view.setBigUint64(72, opts.olderEpoch ?? 0n, true);
  view.setUint16(88, opts.olderBps, true);
  view.setBigUint64(90, opts.newerEpoch ?? 0n, true);
  view.setUint16(106, opts.newerBps, true);
  return body;
}

function buildMetaplex(opts: {
  name: string;
  symbol: string;
  uri: string;
  creators?: number;
  primarySale?: boolean;
  isMutable: boolean;
}): Uint8Array {
  const header = new Uint8Array(65);
  header[0] = 4; // MetadataV1
  const bps = new Uint8Array(2);
  let creatorBlock: Uint8Array;
  if (opts.creators && opts.creators > 0) {
    const countBuf = new Uint8Array(4);
    new DataView(countBuf.buffer).setUint32(0, opts.creators, true);
    const items = new Uint8Array(opts.creators * 34);
    for (let i = 0; i < opts.creators; i++) {
      items.set(filledKey(20 + i), i * 34);
      items[i * 34 + 32] = 1; // verified
      items[i * 34 + 33] = Math.floor(100 / opts.creators); // share
    }
    creatorBlock = concatBytes(Uint8Array.from([1]), countBuf, items);
  } else {
    creatorBlock = Uint8Array.from([0]);
  }
  const flags = Uint8Array.from([opts.primarySale ? 1 : 0, opts.isMutable ? 1 : 0]);
  return concatBytes(
    header,
    encodeBorshString(opts.name),
    encodeBorshString(opts.symbol),
    encodeBorshString(opts.uri),
    bps,
    creatorBlock,
    flags,
  );
}

test("parseMintSafety decodes standard SPL Token mints, subarrays, and rejects invalid accounts", () => {
  const mintAuth = filledKey(11);
  const freezeAuth = filledKey(22);
  const raw = buildMint({
    mintAuthority: mintAuth,
    freezeAuthority: freezeAuth,
    supply: 8_799_416_470_496_112_046n,
    decimals: 5,
  });

  // Verify non-zero byteOffset subarray decoding works identically.
  const padded = concatBytes(new Uint8Array(13), raw, new Uint8Array(7));
  const slice = padded.subarray(13, 13 + raw.length);
  const parsed = parseMintSafety(slice, TOKEN_PROGRAM);
  assert.ok(parsed);
  assert.equal(parsed.isToken2022, false);
  assert.equal(parsed.mintable, true);
  assert.equal(parsed.freezable, true);
  assert.equal(parsed.mintAuthority, base58(mintAuth));
  assert.equal(parsed.freezeAuthority, base58(freezeAuth));
  assert.equal(parsed.supply, 8_799_416_470_496_112_046n);
  assert.equal(parsed.decimals, 5);
  assert.equal(parsed.transferFeePct, null);
  assert.equal(parsed.permanentDelegate, false);
  assert.equal(parsed.transferHook, false);
  assert.equal(parsed.metadataMutable, null);

  // Clean revoked SPL mint
  const clean = parseMintSafety(buildMint({ supply: 1_000_000n, decimals: 6 }), TOKEN_PROGRAM);
  assert.ok(clean);
  assert.equal(clean.mintable, false);
  assert.equal(clean.freezable, false);
  assert.equal(clean.mintAuthority, null);
  assert.equal(clean.freezeAuthority, null);

  // Reject wrong program, truncated buffer, uninitialized mint, and 165-byte SPL token account.
  assert.equal(parseMintSafety(raw, SYSTEM_PROGRAM), null);
  assert.equal(parseMintSafety(raw.subarray(0, 81), TOKEN_PROGRAM), null);
  assert.equal(parseMintSafety(buildMint({ initialized: false }), TOKEN_PROGRAM), null);
  assert.equal(parseMintSafety(new Uint8Array(165), TOKEN_PROGRAM), null);
});

test("parseMintSafety decodes every Token-2022 safety TLV extension accurately", () => {
  const auth = filledKey(33);
  const hookProgram = filledKey(44);
  const metaBody = concatBytes(auth, filledKey(55), encodeBorshString("Risky"), encodeBorshString("RSK"), encodeBorshString(""));

  const transferHookBody = new Uint8Array(64);
  transferHookBody.set(auth, 0);
  transferHookBody.set(hookProgram, 32);

  const mint = buildMint({
    supply: 500_000_000_000n,
    decimals: 6,
    extensions: [
      { type: 1, body: buildTransferFeeBody({ configAuthority: auth, olderEpoch: 600n, olderBps: 250, newerEpoch: 700n, newerBps: 800 }) },
      { type: 3, body: auth }, // MintCloseAuthority
      { type: 6, body: Uint8Array.from([2]) }, // DefaultAccountState::Frozen
      { type: 12, body: auth }, // PermanentDelegate
      { type: 14, body: transferHookBody }, // TransferHook with active program_id
      { type: 19, body: metaBody }, // TokenMetadata with mutable update_authority
    ],
  });

  // At epoch 750 (>= newerEpoch 700), active fee is 8% (800 bps).
  const parsed = parseMintSafety(mint, TOKEN_2022_PROGRAM, 750n);
  assert.ok(parsed);
  assert.equal(parsed.isToken2022, true);
  assert.equal(parsed.transferFeePct, 8);
  assert.equal(parsed.transferFeeAuthorityActive, true);
  assert.equal(parsed.closeAuthority, true);
  assert.equal(parsed.defaultFrozen, true);
  assert.equal(parsed.permanentDelegate, true);
  assert.equal(parsed.transferHook, true);
  assert.equal(parsed.metadataMutable, true);

  // At epoch 650 (< newerEpoch 700), scheduled hike from 2.5% -> 8% still flags 8%.
  const preHike = parseMintSafety(mint, TOKEN_2022_PROGRAM, 650n);
  assert.equal(preHike?.transferFeePct, 8);

  // Lowered transfer fee: older=500 bps (epoch 0), newer=0 bps (epoch 500); at epoch 700 -> 0%.
  const lowered = buildMint({
    extensions: [
      { type: 1, body: buildTransferFeeBody({ olderEpoch: 0n, olderBps: 500, newerEpoch: 500n, newerBps: 0 }) },
      { type: 6, body: Uint8Array.from([1]) }, // DefaultAccountState::Initialized (not frozen)
      // TransferHook with authority set at 0..32, but ZERO program_id at 32..64 (like PYUSD) -> transferHook: false
      { type: 14, body: concatBytes(auth, new Uint8Array(32)) },
      // TokenMetadata with ZERO update_authority at 0..32 (like $BLOOD) -> metadataMutable: false
      { type: 19, body: concatBytes(new Uint8Array(32), filledKey(9)) },
    ],
  });
  const parsedClean = parseMintSafety(lowered, TOKEN_2022_PROGRAM, 700n);
  assert.ok(parsedClean);
  assert.equal(parsedClean.transferFeePct, 0);
  assert.equal(parsedClean.transferFeeAuthorityActive, false);
  assert.equal(parsedClean.defaultFrozen, false);
  assert.equal(parsedClean.transferHook, false);
  assert.equal(parsedClean.metadataMutable, false);

  // Token-2022 AccountType::Account (bytes[165] === 2) must be rejected.
  const notAMint = new Uint8Array(lowered);
  notAMint[165] = 2;
  assert.equal(parseMintSafety(notAMint, TOKEN_2022_PROGRAM), null);

  // Malformed overflowing TLV length stops safely without throwing.
  const badTlv = new Uint8Array(174);
  badTlv[45] = 1;
  badTlv[165] = 1;
  new DataView(badTlv.buffer).setUint16(166, 12, true);
  new DataView(badTlv.buffer).setUint16(168, 0xffff, true);
  const safeFallback = parseMintSafety(badTlv, TOKEN_2022_PROGRAM);
  assert.ok(safeFallback);
  assert.equal(safeFallback.permanentDelegate, false);
});

test("parseMetaplexMutable handles accounts with and without creators and rejects malformed buffers", () => {
  // Without creators (e.g. BONK mutable, WIF immutable)
  const bonkLike = buildMetaplex({ name: "Bonk", symbol: "Bonk", uri: "https://arweave.net/bonk", isMutable: true, primarySale: true });
  const wifLike = buildMetaplex({ name: "dogwifhat", symbol: "$WIF", uri: "https://ipfs.io/ipfs/wif", isMutable: false });
  assert.equal(parseMetaplexMutable(bonkLike), true);
  assert.equal(parseMetaplexMutable(wifLike), false);

  // With 1 creator (e.g. TRUMP) and 3 creators, plus non-zero byteOffset slice
  const with1Creator = buildMetaplex({ name: "Token", symbol: "TKN", uri: "https://arweave.net/x", creators: 1, isMutable: false });
  const with3Creators = buildMetaplex({ name: "Multi", symbol: "MLT", uri: "https://arweave.net/y", creators: 3, isMutable: true });
  const padded = concatBytes(new Uint8Array(19), with3Creators, new Uint8Array(5));
  assert.equal(parseMetaplexMutable(with1Creator), false);
  assert.equal(parseMetaplexMutable(padded.subarray(19, 19 + with3Creators.length)), true);

  // Truncated, wrong key, overflowing string length, and overflowing creator count return null safely.
  assert.equal(parseMetaplexMutable(new Uint8Array(40)), null);
  const wrongKey = new Uint8Array(bonkLike);
  wrongKey[0] = 2;
  assert.equal(parseMetaplexMutable(wrongKey), null);
  assert.equal(parseMetaplexMutable(with1Creator.subarray(0, with1Creator.length - 1)), null);

  const overflowStr = new Uint8Array(120);
  overflowStr[0] = 4;
  new DataView(overflowStr.buffer).setUint32(65, 0xffffffff, true);
  assert.equal(parseMetaplexMutable(overflowStr), null);

  const badCreators = buildMetaplex({ name: "A", symbol: "B", uri: "C", creators: 1, isMutable: true });
  // Corrupt creator count to huge value
  const creatorCountOffset = 65 + 5 + 5 + 5 + 2 + 1;
  new DataView(badCreators.buffer).setUint32(creatorCountOffset, 99_999_999, true);
  assert.equal(parseMetaplexMutable(badCreators), null);
});

test("extractPoolLpMint, parsePoolLpState, and parsePumpCurve decode PumpSwap, Raydium AMM v4, Raydium CPMM, and Pump curves", () => {
  // 1. PumpSwap pool (301 bytes, disc f19a6d0411b16dbc, lpMint at 107..139, lpSupply at 203..211, coinCreator at 211..243)
  const psLp = filledKey(61);
  const psVaultA = filledKey(62);
  const psVaultB = filledKey(63);
  const psCreator = filledKey(64);
  const psBytes = new Uint8Array(301);
  psBytes.set([0xf1, 0x9a, 0x6d, 0x04, 0x11, 0xb1, 0x6d, 0xbc], 0);
  psBytes.set(psLp, 107);
  psBytes.set(psVaultA, 139);
  psBytes.set(psVaultB, 171);
  new DataView(psBytes.buffer).setBigUint64(203, 4_193_388_306_904n, true);
  psBytes.set(psCreator, 211);

  assert.deepEqual(extractPoolLpMint(PUMP_SWAP_PROGRAM, psBytes), { dex: "PumpSwap", lpMint: base58(psLp) });
  const psState = parsePoolLpState(PUMP_SWAP_PROGRAM, psBytes);
  assert.ok(psState);
  assert.equal(psState.poolLpSupply, 4_193_388_306_904n);
  assert.deepEqual(psState.vaults, [base58(psVaultA), base58(psVaultB)]);
  assert.equal(psState.coinCreator, base58(psCreator));

  // Wrong discriminator on PumpSwap account returns null.
  const badDisc = new Uint8Array(psBytes);
  badDisc[0] = 0x00;
  assert.equal(extractPoolLpMint(PUMP_SWAP_PROGRAM, badDisc), null);

  // 2. Raydium AMM v4 (752 bytes, vaults 336/368, lpMint 464..496, lpReserve 720..728)
  const rayLp = filledKey(71);
  const rayVaultA = filledKey(72);
  const rayVaultB = filledKey(73);
  const rayBytes = new Uint8Array(752);
  rayBytes.set(rayVaultA, 336);
  rayBytes.set(rayVaultB, 368);
  rayBytes.set(rayLp, 464);
  new DataView(rayBytes.buffer).setBigUint64(720, 3_100_435_381_484n, true);

  assert.deepEqual(extractPoolLpMint(RAYDIUM_AMM_PROGRAM, rayBytes), { dex: "Raydium", lpMint: base58(rayLp) });
  const rayState = parsePoolLpState(RAYDIUM_AMM_PROGRAM, rayBytes);
  assert.equal(rayState?.poolLpSupply, 3_100_435_381_484n);
  assert.deepEqual(rayState?.vaults, [base58(rayVaultA), base58(rayVaultB)]);

  // 3. Raydium CPMM (637 bytes, vaults 72/104, lpMint 136..168, lpSupply 333..341, protocolMinLp = 100n)
  const cpmmLp = filledKey(81);
  const cpmmV0 = filledKey(82);
  const cpmmV1 = filledKey(83);
  const cpmmBytes = new Uint8Array(637);
  cpmmBytes.set(cpmmV0, 72);
  cpmmBytes.set(cpmmV1, 104);
  cpmmBytes.set(cpmmLp, 136);
  new DataView(cpmmBytes.buffer).setBigUint64(333, 82_136_970n, true);

  assert.deepEqual(extractPoolLpMint(RAYDIUM_CPMM_PROGRAM, cpmmBytes), { dex: "Raydium CPMM", lpMint: base58(cpmmLp) });
  const cpmmState = parsePoolLpState(RAYDIUM_CPMM_PROGRAM, cpmmBytes);
  assert.equal(cpmmState?.poolLpSupply, 82_136_970n);
  assert.equal(cpmmState?.protocolMinLp, 100n);

  // Unknown owner / short buffer returns null
  assert.equal(extractPoolLpMint(RAYDIUM_CLMM_PROGRAM, rayBytes), null);
  assert.equal(extractPoolLpMint(RAYDIUM_AMM_PROGRAM, new Uint8Array(100)), null);

  // 4. Pump bonding curve (active vs complete)
  const curveBytes = new Uint8Array(206);
  curveBytes.set([0x17, 0xb7, 0xf8, 0x37, 0x60, 0xd8, 0xac, 0x60], 0);
  new DataView(curveBytes.buffer).setBigUint64(8, 1_073_000_000_000_000n, true);
  new DataView(curveBytes.buffer).setBigUint64(24, 793_100_000_000_000n, true);
  curveBytes[48] = 0; // active
  curveBytes.set(psCreator, 49);
  const activeCurve = parsePumpCurve(PUMP_PROGRAM, curveBytes);
  assert.equal(activeCurve?.active, true);
  assert.equal(activeCurve?.complete, false);
  assert.equal(activeCurve?.creator, base58(psCreator));

  curveBytes[48] = 1; // graduated
  const doneCurve = parsePumpCurve(PUMP_PROGRAM, curveBytes);
  assert.equal(doneCurve?.active, false);
  assert.equal(doneCurve?.complete, true);

  // 5. Token account decoding
  const ta = new Uint8Array(165);
  ta.set(psLp, 0);
  ta.set(psCreator, 32);
  new DataView(ta.buffer).setBigUint64(64, 987_654_321n, true);
  const decodedTa = parseTokenAccount(ta, TOKEN_2022_PROGRAM);
  assert.deepEqual(decodedTa, { mint: base58(psLp), owner: base58(psCreator), amount: 987_654_321n });
});

test("classifyLpLock handles bonding curves, zero-supply PumpSwap burn, Raydium burn, incinerator, lockers, and unlocked pools", () => {
  const walletA = base58(filledKey(101));
  const walletB = base58(filledKey(102));

  // Active bonding curve
  assert.deepEqual(
    classifyLpLock({ onBondingCurve: true, lpMintSupply: null, holders: [] }),
    { locked: 100, lockKind: "curve" },
  );

  // $BLOOD mainnet case: PumpSwap burned all LP tokens -> lpMintSupply = 0, poolLpSupply = 4_193_388_306_904n
  assert.deepEqual(
    classifyLpLock({ lpMintSupply: 0n, poolLpSupply: 4_193_388_306_904n, holders: [] }),
    { locked: 100, lockKind: "burned" },
  );

  // Zero LP supply with confirmed live pool liquidity (even without poolLpSupply)
  assert.deepEqual(
    classifyLpLock({ lpMintSupply: 0n, poolHasLiquidity: true, holders: [] }),
    { locked: 100, lockKind: "burned" },
  );

  // Empty drained Raydium CPMM pool (only 100 protocolMinLp remains, no live liquidity) -> unknown/null, not falsely burned!
  assert.deepEqual(
    classifyLpLock({ lpMintSupply: 0n, poolLpSupply: 100n, protocolMinLp: 100n, poolHasLiquidity: false, holders: [] }),
    { locked: null, lockKind: null },
  );

  // WIF/SOL mainnet case: Raydium AMM v4 lpReserve = 3_100_435_381_484n, lpMintSupply = 8_083_115_322n -> 99.73% burned
  assert.deepEqual(
    classifyLpLock({
      lpMintSupply: 8_083_115_322n,
      poolLpSupply: 3_100_435_381_484n,
      holders: [{ owner: walletA, amount: 8_083_115_322n }],
    }),
    { locked: 99.73, lockKind: "burned" },
  );

  // Raydium CPMM unburned pool: poolLpSupply = 82_136_970n, protocolMinLp = 100n, lpMintSupply = 82_136_870n -> 0% unlocked
  assert.deepEqual(
    classifyLpLock({
      lpMintSupply: 82_136_870n,
      poolLpSupply: 82_136_970n,
      protocolMinLp: 100n,
      holders: [{ owner: walletA, amount: 82_136_870n }],
    }),
    { locked: 0, lockKind: "unlocked" },
  );

  // Incinerator + dead* + system program burn wallets
  assert.deepEqual(
    classifyLpLock({
      lpMintSupply: 1_000n,
      holders: [
        { owner: INCINERATOR_ADDRESS, amount: 500n },
        { owner: SYSTEM_PROGRAM, amount: 200n },
        { owner: "dead1111111111111111111111111111111111111111", amount: 250n },
        { owner: walletA, amount: 50n },
      ],
    }),
    { locked: 95, lockKind: "burned" },
  );

  // Whoever wants an address that begins with "dead" has one in seconds, and can sell from it.
  assert.deepEqual(
    classifyLpLock({ lpMintSupply: 1_000n, holders: [{ owner: "deadDpxmKjWRdtAQQqBGyTVBLw3WJXJnEbKFoXJVPpuA", amount: 950n }, { owner: walletA, amount: 50n }] }),
    { locked: 0, lockKind: "unlocked" },
  );

  // Streamflow escrow PDA (detected via ownerProgram) + Raydium Lock authority PDA
  assert.deepEqual(
    classifyLpLock({
      lpMintSupply: 1_000n,
      holders: [
        { owner: walletB, ownerProgram: "strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m", amount: 600n },
        { owner: "3f7GcQFG397GAaEnv51zR6tsTVihYRydnydDD1cXekxH", amount: 300n },
        { owner: walletA, amount: 100n },
      ],
    }),
    { locked: 90, lockKind: "locked" },
  );

  // Partial lock (< 80%) classifies as unlocked so scoreSafety flags the unlocked liquidity risk
  assert.deepEqual(
    classifyLpLock({
      lpMintSupply: 1_000n,
      holders: [
        { owner: walletB, ownerProgram: "LocpQgucEQHbqNABEYvBvwoxCPsSbG91A1QaQhQQqjn", amount: 500n },
        { owner: walletA, amount: 500n },
      ],
    }),
    { locked: 50, lockKind: "unlocked" },
  );
});

test("computeHolderConcentration excludes pool vaults, curves, burns, lockers, and DEX PDAs while aggregating wallets", () => {
  const poolVault = base58(filledKey(111));
  const curvePda = base58(filledKey(112));
  const clmmPoolPda = base58(filledKey(113));
  const whale = base58(filledKey(114));
  const creator = base58(filledKey(115));
  const holder3 = base58(filledKey(116));

  const res = computeHolderConcentration({
    supply: 1_000_000n,
    excludeAddresses: new Set([poolVault, curvePda]),
    creatorAddress: creator,
    holders: [
      { tokenAccount: poolVault, owner: base58(filledKey(120)), amount: 400_000n }, // excluded vault
      { tokenAccount: base58(filledKey(121)), owner: curvePda, amount: 100_000n }, // excluded curve
      { tokenAccount: base58(filledKey(122)), owner: clmmPoolPda, ownerProgram: RAYDIUM_CLMM_PROGRAM, amount: 150_000n }, // excluded DEX PDA
      { tokenAccount: base58(filledKey(123)), owner: INCINERATOR_ADDRESS, amount: 50_000n }, // excluded burn
      { tokenAccount: base58(filledKey(124)), owner: base58(filledKey(125)), ownerProgram: "strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m", amount: 50_000n }, // excluded lock
      { tokenAccount: base58(filledKey(131)), owner: "8uKzq9nHjHtuvGxMTRybhtrx9pqs4nXxpFyLhwDhduuK", ownerProgram: TOKEN_2022_PROGRAM, amount: 300_000n }, // excluded lock of the bank
      // Whale split across two token accounts: 8% + 7% = 15%
      { tokenAccount: base58(filledKey(126)), owner: whale, amount: 80_000n },
      { tokenAccount: base58(filledKey(127)), owner: whale, amount: 70_000n },
      // Creator holds 6%
      { tokenAccount: base58(filledKey(128)), owner: creator, amount: 60_000n },
      // Third wallet holds 4%
      { tokenAccount: base58(filledKey(129)), owner: holder3, amount: 40_000n },
    ],
  });

  assert.deepEqual(res, {
    top10Pct: 25,
    top1Pct: 15,
    devPct: 6,
  });

  // Explicit creatorBalance (e.g. from creator ATA outside top 12) overrides cleanly.
  const zeroDev = computeHolderConcentration({
    supply: 1_000_000n,
    creatorAddress: creator,
    creatorBalance: 0n,
    holders: [{ tokenAccount: base58(filledKey(130)), owner: whale, amount: 100_000n }],
  });
  assert.deepEqual(zeroDev, { top10Pct: 10, top1Pct: 10, devPct: 0 });

  // Zero supply yields nulls safely.
  assert.deepEqual(computeHolderConcentration({ supply: 0n, holders: [] }), {
    top10Pct: null,
    top1Pct: null,
    devPct: null,
  });
});

const [TRUMP, USDC] = ["6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"];
/** The first bytes of the largest pool of TRUMP on Meteora DLMM, Orca and Raydium CLMM, as our node gave them on December 31, 2026. */
const TRUMPS: [program: string, size: number, head: string][] = [
  [METEORA_DLMM_PROGRAM, 904, "IQsxYrVlsQ0QJx4AWAKIE0CcAAAwVwUAVlX//6qqAADoAwAAAAAAACBOAAAAAAAA3f7//wAAAADoczVrAAAAAAAAAAAAAAAA/goAAN/+//8KAAABECcAAFZbeLrsW9b/BmMzGOog5/Y5jS8ygOj3+MOATiiOeKeNxvp6877brTo9ZfNqq8l0MbG75MLS9uDkfKYCA0UvXWG1Gp0hHVYdRherODgpBNN1UezvGkpeaGygbfpf/BhzF/aAv1YgWYSsdHYzByzXnLXu3W8tOsXTDPFHxVg2V9Lc4QDoAAAAAAAzGckBAAAAAAAAAAAAAAAAAAAAAAA="],
  [ORCA_WHIRLPOOL_PROGRAM, 653, "P5XRDOGAYwkT5EH4ORPKaLBjT7Al/eqohzfoQRDRJV41ezN33e4czf8QAAYEQAYUBRi8OhhMAAAAAAAAAAAAAACAT+V0LwiI3QAAAAAAAAAAs/T//50oEwAAAAAAP9IIAAAAAABWW3i67FvW/wZjMxjqIOf2OY0vMoDo9/jDgE4ojninjUXLPKtZmNoa0hUALu5qDagOKqV9TabZJzScUNDwgPuoJfbRKBtpHxcAAAAAAAAAAMb6evO+2606PWXzaqvJdDGxu+TC0vbg5HymAgNFL11hINMhcp3aBYjx9EruMkk8f8bsOq1izAWRSJiCp3VJq7M="],
  [RAYDIUM_CLMM_PROGRAM, 1544, "9+3j9dfD3kb/vwMkKhXOGC0+xLadlmOwEYhmCdTRCky/7YydGycrB2nwsFQPpVGboxO9AutV20DPVDKfLKg2qvJOtdwjCT8DE1ZbeLrsW9b/BmMzGOog5/Y5jS8ygOj3+MOATiiOeKeNxvp6877brTo9ZfNqq8l0MbG75MLS9uDkfKYCA0UvXWESp5RyOf67i/6F/QQboDJJ3Yb/kALDeTDBt53OhsiR13boVOk9GYTS/2nhkGPi+W+rjXUDBSXB4jUCIRZaKxrdd42Pdk2uE/5Kk+VXz22o9Y81cYyUWTt1a8zLA5x37I8GBgoAvlVbuzwAAAA="],
];

test("the pools with their money in steps along the price say where their two coins lie", () => {
  const read = TRUMPS.map(([program, size, head]) => {
    const bytes = new Uint8Array(size);
    bytes.set(Buffer.from(head, "base64"));
    assert.equal(vaultsOf(program, bytes.subarray(1)), null);
    assert.equal(vaultsOf(RAYDIUM_CPMM_PROGRAM, bytes), null);
    return vaultsOf(program, bytes);
  });
  assert.deepEqual(read, [
    [{ mint: TRUMP, vault: "DBxLBME3MbN1oEQhah8adNxYFwuLwhkr7BM3SEJ4uoTC" }, { mint: USDC, vault: "HbFACE7GxA7XP9PrwYBiR7ZvBbQh7fmUFcRJWrPDt51M" }],
    [{ mint: TRUMP, vault: "5hSskQ2oidp518ok5ycpYZvmpsX23Qoa6bw8HFKcP1ro" }, { mint: USDC, vault: "3D8mjpfA89AQvBfj56hhDsVMoLHYLahCEWyxdX9C9zdQ" }],
    [{ mint: TRUMP, vault: "2FpYjFwLvkxQjvHCLhy6pDeESNvNzjchFz8SFt5pRUmc" }, { mint: USDC, vault: "91AarR58PaEwfuZuYcWn4jvcFiqWL7Q2e4tZ3zzaiTkY" }],
  ]);
});

test("the authorities of the lock programs are those that sign for them", () => {
  const lock = new PublicKey("LockrWmn6K5twhz3y9w1dQERbmgSaRkfnTeTKbpofwE");
  for (const seed of ["lock_cp_authority_seed", "program_authority_seed"]) assert.equal(isLockAccount(PublicKey.findProgramAddressSync([Buffer.from(seed)], lock)[0].toBase58()), true);
});
