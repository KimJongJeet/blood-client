import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyLeaderFallbacks,
  classifyExplorerQuery,
  explorerKindName,
  mergeTxDetail,
  parseRpcBlock,
  parseRpcTx,
  parseSlotLeadersRange,
  parseStateBlockDetail,
  parseSvmAddress,
  parseSvmBlock,
  parseSvmOverview,
  parseSvmTx,
  programLabel,
} from "../src/lib/explorer-read.ts";
import { MASK_KIND, ORIGIN } from "../src/lib/trade-origin.ts";

const SIG_A = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
const SIG_B = "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAnRqrDCn4ZGs1oCAktWBgee5Z1z7Q2t7M6tE5wG4qT9n1a";
const SIG_C = "3mX9pL2vQ8rN5tY7wB4cK6jH1fD8sA2gP9eU3zM5xC7vN2bR4kW6qT8yF1hJ3dG5sL9pV2mN4cX6zB8rK1wQ7eA2";
const WALLET_A = "PLaT9j1G4fh8iKeeevYCtmSy6yt1ZTdRCmDgjd9QAeE";
const WALLET_B = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const WALLET_C = "7xH9W2u7EJdvoDxmheTrCL46TMByQAVMNXrAEUy77Bbi";
const BINANCE_HOT = "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9";
const CHANGENOW = "G2YxRa6wt1qePMwfJzdXZG62ej4qaTC7YURzuh2Lwd3t";
const PRIVACY_CASH = "4AV2Qzp3N4c9RfzyEbNZs2wqWfW4EwKnnxFAZCndvfGh";
const MINT_A = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
const MINT_B = "BjdvnudrRnjvpiBEoG3uevey841WArmYy35rry3opump";
const ATA_A = "8uKzq9nHjHtuvGxMTRybhtrx9pqs4nXxpFyLhwDhduuK";
const LEADER_KEY = "7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2";
const BLOCK_HASH = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N";
const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const VOTE_PROGRAM = "Vote111111111111111111111111111111111111111";
const JUP6 = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const BLOOD_AMM = "PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm";

test("classifyExplorerQuery classifies slots, signatures, addresses, search terms, and rejects invalid input", () => {
  assert.deepEqual(classifyExplorerQuery("  345678901  "), { kind: "slot", value: "345678901" });
  assert.deepEqual(classifyExplorerQuery("1"), { kind: "slot", value: "1" });
  assert.deepEqual(classifyExplorerQuery("999999999999"), { kind: "slot", value: "999999999999" });

  // Zero and 13+ digits are not valid slots
  assert.deepEqual(classifyExplorerQuery("0"), { kind: "search", value: "0" });
  assert.deepEqual(classifyExplorerQuery("1234567890123"), { kind: "search", value: "1234567890123" });

  // Transaction signatures (80..90 base58)
  assert.deepEqual(classifyExplorerQuery(` ${SIG_A} `), { kind: "tx", value: SIG_A });
  assert.equal(classifyExplorerQuery("0".repeat(88)), null); // '0' is not base58 and > 64 chars

  // Solana addresses (32..44 base58)
  assert.deepEqual(classifyExplorerQuery(WALLET_A), { kind: "address", value: WALLET_A });
  assert.deepEqual(classifyExplorerQuery(SYSTEM_PROGRAM), { kind: "address", value: SYSTEM_PROGRAM });
  assert.deepEqual(classifyExplorerQuery(MINT_A), { kind: "address", value: MINT_A });

  // General token / ticker search (1..64 chars)
  assert.deepEqual(classifyExplorerQuery("BONK"), { kind: "search", value: "BONK" });
  assert.deepEqual(classifyExplorerQuery("blood coin"), { kind: "search", value: "blood coin" });
  assert.deepEqual(classifyExplorerQuery("a".repeat(64)), { kind: "search", value: "a".repeat(64) });

  // Empty / whitespace / >64 non-signature
  assert.equal(classifyExplorerQuery(""), null);
  assert.equal(classifyExplorerQuery("   \t\n  "), null);
  assert.equal(classifyExplorerQuery("a".repeat(65)), null);
});

test("programLabel maps core Solana, DEX, terminal, and neutral aggregator programs accurately", () => {
  assert.equal(programLabel(SYSTEM_PROGRAM), "System Program");
  assert.equal(programLabel(TOKEN_PROGRAM), "SPL Token");
  assert.equal(programLabel("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"), "Token-2022");
  assert.equal(programLabel("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"), "Associated Token");
  assert.equal(programLabel(COMPUTE_BUDGET), "Compute Budget");
  assert.equal(programLabel("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), "Memo v2");
  assert.equal(programLabel("Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo"), "Memo v1");
  assert.equal(programLabel("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"), "Metaplex Metadata");
  assert.equal(programLabel("AddressLookupTab1e1111111111111111111111111"), "Address Lookup Table");
  assert.equal(programLabel(VOTE_PROGRAM), "Vote Program");
  assert.equal(programLabel("Stake11111111111111111111111111111111111111"), "Stake Program");
  assert.equal(programLabel("Ed25519SigVerify111111111111111111111111111"), "Ed25519");
  assert.equal(programLabel("KeccakSecp256k11111111111111111111111111111"), "Secp256k1");
  assert.equal(programLabel(PUMP_PROGRAM), "pump.fun");
  assert.equal(programLabel("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA"), "PumpSwap");
  assert.equal(programLabel(BLOOD_AMM), "Blood AMM");
  assert.equal(programLabel("675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8"), "Raydium AMM v4");
  assert.equal(programLabel("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C"), "Raydium CPMM");
  assert.equal(programLabel("CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK"), "Raydium CLMM");
  assert.equal(programLabel("LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj"), "Raydium LaunchLab");
  assert.equal(programLabel("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG"), "Meteora DAMM v2");
  assert.equal(programLabel("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo"), "Meteora DLMM");
  assert.equal(programLabel("dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN"), "Meteora DBC");
  assert.equal(programLabel("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc"), "Orca Whirlpool");
  assert.equal(programLabel("FLASHX8DrLbgeR8FcfNV1F5krxYcYMUdBkrP1EPBtxB9"), "Axiom");
  assert.equal(programLabel("BSfD6SHZigAfDWSjzD5Q41jw8LmKwtmjskPH9XW1mrRW"), "Photon");
  assert.equal(programLabel("b1oomGGqPKGD6errbyfbVMBuzSC8WtAAYo8MwNafWW1"), "Bloom");
  assert.equal(programLabel("term9YPb9mzAsABaqN71A4xdbxHmpBNZavpBiQKZzN3"), "Padre");
  assert.equal(programLabel("MaestroAAe9ge5HTc64VbBQZ6fP77pwvrhM8i1XWSAx"), "Maestro");
  assert.equal(programLabel("NoVA1TmDUqksaj2hB1nayFkPysjJbFiU76dT4qPw2wm"), "Nova");
  assert.equal(programLabel("BANANAjs7FJiPQqJTGFzkZJndT9o7UmKiYYGaJz6frGu"), "Banana Gun");
  assert.equal(programLabel("6m2CDdhRgxpH4WjvdzxAYbGxwdGUz5MziiL5jek2kBma"), "OKX DEX");
  assert.equal(programLabel("DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH"), "DFlow");
  assert.equal(programLabel("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95"), "Lighthouse");

  // Neutral aggregator label (must not market Jupiter)
  const aggLabel = programLabel(JUP6);
  assert.equal(aggLabel, "Aggregator v6");
  assert.ok(!aggLabel!.toLowerCase().includes("jupiter"));

  assert.equal(programLabel(WALLET_A), null);
});

test("explorerKindName maps numeric codes to canonical kind strings", () => {
  assert.equal(explorerKindName(1), "buy");
  assert.equal(explorerKindName(2), "sell");
  assert.equal(explorerKindName(3), "create");
  assert.equal(explorerKindName(4), "funding");
  assert.equal(explorerKindName(5), "transfer");
  assert.equal(explorerKindName(0), "other");
  assert.equal(explorerKindName(99), "other");
  assert.equal(explorerKindName(-1), "other");
});

test("parseSvmOverview merges Blood SVM overview, /live leader badges, and /market/state with zero-RPC fallback", () => {
  const svmOverview = {
    at: 1_740_000_100,
    since: 1_739_990_000,
    sol: 152.4,
    slot: 330_000_010,
    blocks: [
      // 13-element tuple emitted by svm/explorer.blood
      [330_000_010, 330_000_009, 1_740_000_100, 140, 1420, 88, 84, 3120, 2, 41, 7, 3, BLOCK_HASH],
      // Zero/system hash should fall back to live hash
      [330_000_009, 330_000_008, 1_740_000_099, 110, 1200, 60, 58, 2200, 1, 25, 4, 0, SYSTEM_PROGRAM],
    ],
    txs: [
      // 15-element tuple emitted by svm/explorer.blood
      [SIG_A, 330_000_010, 1_740_000_100, 1, 1, WALLET_A, MINT_A, "BLOOD", 2.5, 381.0, ORIGIN.AXIOM, ORIGIN.PHOTON, MASK_KIND.DUST_FEE, 48_000, 5_000],
      // Duplicate signature should be skipped
      [SIG_A, 330_000_010, 1_740_000_100, 1, 1, WALLET_A, MINT_A, "BLOOD", 2.5, 381.0, ORIGIN.AXIOM, ORIGIN.PHOTON, MASK_KIND.DUST_FEE, 48_000, 5_000],
      [SIG_B, 330_000_010, 1_740_000_100, 1, 4, BINANCE_HOT, null, null, 5.0, 762.0, 0, 0, 0, 0, 5_000],
    ],
    fundings: [
      [WALLET_A, BINANCE_HOT, 5.0, 1_740_000_100, 330_000_010],
      [WALLET_B, CHANGENOW, 1.25, 1_740_000_095, 330_000_009],
      [WALLET_C, PRIVACY_CASH, 3.0, 1_740_000_090, 330_000_008],
    ],
  };

  const live = {
    at: 1_740_000_101_000,
    nodes: 1842,
    slot: 330_000_011,
    passed: 5120,
    missed: 19,
    blocks: [
      // Past tuple: [slot, id, [leaderId, leaderKey, client], shreds, txs, sigs, made_ms, late_ms, parent]
      [330_000_009, "HashFromLive99999999999999999999999999999999", [12, LEADER_KEY, 1], 96, 1200, 1340, 1_740_000_099_000, 110, 330_000_008],
      [330_000_010, BLOCK_HASH, [12, LEADER_KEY, 5], 128, 1420, 1590, 1_740_000_100_000, 140, 330_000_009],
      // Brand-new slot in /live not yet in SVM overview
      [330_000_011, "HashFromLive11111111111111111111111111111111", [15, WALLET_B, 3], 64, 980, 1050, 1_740_000_101_000, 95, 330_000_010],
    ],
  };

  const state = {
    slot: 330_000_010,
    at: 1_740_000_100,
    sol: 152.4,
    blocks: 4900,
    coins: 12_345,
    trades: 987_654,
    funders: 210_000,
    mean_us: 2_840,
    ready: true,
  };

  const out = parseSvmOverview(svmOverview, live, state);
  assert.equal(out.at, 1_740_000_101_000);
  assert.equal(out.solPrice, 152.4);
  assert.equal(out.slot, 330_000_011);
  assert.equal(out.passedBlocks, 5120);
  assert.equal(out.missedBlocks, 19);
  assert.equal(out.nodes, 1842);
  assert.equal(out.svmReady, true);
  assert.equal(out.svmCoins, 12_345);
  assert.equal(out.svmTrades, 987_654);
  assert.equal(out.svmFunders, 210_000);
  assert.equal(out.svmMeanUs, 2_840);

  // Blocks sorted newest-first, enriched with leader/shreds/signatures
  assert.equal(out.blocks.length, 3);
  assert.equal(out.blocks[0].slot, 330_000_011);
  assert.equal(out.blocks[0].leader, WALLET_B);
  assert.equal(out.blocks[0].leaderName, "Agave");
  assert.equal(out.blocks[0].source, "blood");

  assert.equal(out.blocks[1].slot, 330_000_010);
  assert.equal(out.blocks[1].leader, LEADER_KEY);
  assert.equal(out.blocks[1].leaderName, "Firedancer");
  assert.equal(out.blocks[1].shreds, 128);
  assert.equal(out.blocks[1].signatures, 1590);
  assert.equal(out.blocks[1].maskedCount, 3);
  assert.equal(out.blocks[1].execUs, 3120);

  // Slot 330_000_009 replaced SYSTEM_PROGRAM hash with live hash
  assert.equal(out.blocks[2].hash, "HashFromLive99999999999999999999999999999999");
  assert.equal(out.blocks[2].leaderName, "Jito");

  // Deduplicated txs
  assert.equal(out.txs.length, 2);
  assert.equal(out.txs[0].kind, "buy");
  assert.equal(out.txs[0].origin, ORIGIN.AXIOM);
  assert.equal(out.txs[0].masked, ORIGIN.PHOTON);
  assert.equal(out.txs[0].maskKind, MASK_KIND.DUST_FEE);
  assert.equal(out.txs[0].at, 1_740_000_100_000);
  assert.equal(out.txs[1].kind, "funding");

  // Funding edges labeled from KNOWN_FUNDERS
  assert.equal(out.fundings.length, 3);
  assert.equal(out.fundings[0].funderLabel, "Binance");
  assert.equal(out.fundings[0].funderKind, "cex");
  assert.equal(out.fundings[1].funderLabel, "ChangeNOW");
  assert.equal(out.fundings[1].funderKind, "bridge");
  assert.equal(out.fundings[2].funderLabel, "Privacy Cash");
  assert.equal(out.fundings[2].funderKind, "mixer");

  // Clean boot fallback when SVM overview is temporarily null
  assert.deepEqual([out.accounts, out.tokenAccounts], [null, null]);
  const counted = parseSvmOverview(svmOverview, live, state, undefined, { accountsCount: 1_253_749_312, ownerTokensCount: 771_888_804 });
  assert.deepEqual([counted.accounts, counted.tokenAccounts], [1_253_749_312, 771_888_804]);
  assert.equal(parseSvmOverview(svmOverview, live, state, undefined, { accountsCount: 0 }).accounts, null);

  const liveOnly = parseSvmOverview(null, live, state);
  assert.equal(liveOnly.blocks.length, 3);
  assert.equal(liveOnly.slot, 330_000_011);
  assert.equal(liveOnly.svmReady, true);
  assert.equal(liveOnly.txs.length, 0);
});

test("parseSvmBlock parses SVM block detail, merges /live metadata, and falls back to /live ring", () => {
  const svmBlock = {
    at: 1_740_000_200,
    sol: 150,
    block: [330_000_050, 330_000_049, 1_740_000_200, 120, 1100, 42, 40, 1950, 1, 20, 3, 2, BLOCK_HASH],
    txs: [
      [SIG_A, 330_000_050, 1_740_000_200, 1, 2, WALLET_A, MINT_A, "BLOOD", 1.2, 180.0, ORIGIN.PHOTON, 0, 0, 52_000, 5_000],
    ],
  };
  const live = {
    blocks: [
      [330_000_050, BLOCK_HASH, [7, LEADER_KEY, 5], 112, 1100, 1250, 1_740_000_200_000, 120, 330_000_049],
    ],
    block: {
      slot: 330_000_051,
      parent: 330_000_050,
      phase: "passed",
      transactions: 850,
      signatures: 920,
      made: 1_740_000_201_000,
      late: 90,
      id: "TableBlockHash111111111111111111111111111111",
      leader: [9, WALLET_B, 1],
    },
  };

  const full = parseSvmBlock(330_000_050, svmBlock, live);
  assert.ok(full);
  assert.equal(full.block.slot, 330_000_050);
  assert.equal(full.block.leader, LEADER_KEY);
  assert.equal(full.block.leaderName, "Firedancer");
  assert.equal(full.block.shreds, 112);
  assert.equal(full.block.signatures, 1250);
  assert.equal(full.block.maskedCount, 2);
  assert.equal(full.txs.length, 1);
  assert.equal(full.txs[0].kind, "sell");

  // Falls back cleanly to /live table block when SVM returns null
  const tableOnly = parseSvmBlock(330_000_051, null, live);
  assert.ok(tableOnly);
  assert.equal(tableOnly.block.slot, 330_000_051);
  assert.equal(tableOnly.block.leader, WALLET_B);
  assert.equal(tableOnly.block.leaderName, "Jito");
  assert.equal(tableOnly.block.source, "blood");
  assert.deepEqual(tableOnly.txs, []);

  // Missing slot or invalid slot returns null
  assert.equal(parseSvmBlock(999_999, null, live), null);
  assert.equal(parseSvmBlock(0, svmBlock, live), null);
  assert.equal(parseSvmBlock(-5, svmBlock, live), null);
});

test("parseRpcTx and parseRpcBlock extract balance deltas, token deltas, instructions, logs, and kinds", () => {
  const rpcSwapTx = {
    slot: 320_000_001,
    blockTime: 1_735_000_000,
    meta: {
      err: null,
      fee: 15_000,
      computeUnitsConsumed: 64_321,
      preBalances: [5_000_000_000, 10_000_000_000, 0],
      postBalances: [3_999_985_000, 11_000_000_000, 0],
      preTokenBalances: [
        {
          accountIndex: 2,
          mint: MINT_A,
          owner: WALLET_A,
          uiTokenAmount: { amount: "0", decimals: 6, uiAmount: 0, uiAmountString: "0" },
        },
      ],
      postTokenBalances: [
        {
          accountIndex: 2,
          mint: MINT_A,
          owner: WALLET_A,
          uiTokenAmount: { amount: "250000000000", decimals: 6, uiAmount: 250_000, uiAmountString: "250000" },
        },
      ],
      loadedAddresses: { writable: [ATA_A], readonly: [] },
      innerInstructions: [],
      logMessages: [
        `Program ${PUMP_PROGRAM} invoke [1]`,
        "Program log: Instruction: Buy",
        `Program ${PUMP_PROGRAM} success`,
      ],
    },
    transaction: {
      signatures: [SIG_A],
      message: {
        accountKeys: [
          { pubkey: WALLET_A, signer: true, writable: true },
          { pubkey: WALLET_C, signer: false, writable: true },
        ],
        instructions: [
          { programId: COMPUTE_BUDGET, accounts: [] },
          { programId: PUMP_PROGRAM, accounts: [WALLET_A, WALLET_C, ATA_A], data: "abc" },
        ],
      },
    },
  };

  const parsedSwap = parseRpcTx(SIG_A, rpcSwapTx);
  assert.ok(parsedSwap);
  assert.equal(parsedSwap.source, "rpc");
  assert.equal(parsedSwap.slot, 320_000_001);
  assert.equal(parsedSwap.at, 1_735_000_000_000);
  assert.equal(parsedSwap.ok, true);
  assert.equal(parsedSwap.err, null);
  assert.equal(parsedSwap.kind, "buy");
  assert.equal(parsedSwap.signer, WALLET_A);
  assert.equal(parsedSwap.mint, MINT_A);
  assert.equal(parsedSwap.tokens, 250_000);
  assert.equal(parsedSwap.sol, 1);
  assert.equal(parsedSwap.fee, 15_000);
  assert.equal(parsedSwap.units, 64_321);
  assert.equal(parsedSwap.accountCount, 3);
  assert.equal(parsedSwap.ixCount, 2);
  assert.equal(parsedSwap.program, PUMP_PROGRAM);
  assert.equal(parsedSwap.programName, "pump.fun");
  assert.equal(parsedSwap.solChanges.length, 2);
  assert.equal(parsedSwap.solChanges[0].delta, -1.000015);
  assert.equal(parsedSwap.tokenChanges.length, 1);
  assert.equal(parsedSwap.tokenChanges[0].delta, 250_000);
  assert.equal(parsedSwap.tokenChanges[0].owner, WALLET_A);
  assert.equal(parsedSwap.instructions.length, 2);
  assert.equal(parsedSwap.logs.length, 3);

  // Funding transaction with parsed.info (no explicit accounts array)
  const rpcFundingTx = {
    slot: 320_000_001,
    blockTime: 1_735_000_000,
    meta: {
      err: null,
      fee: 5_000,
      computeUnitsConsumed: 150,
      preBalances: [50_000_000_000, 0],
      postBalances: [47_999_995_000, 2_000_000_000],
      preTokenBalances: [],
      postTokenBalances: [],
      logMessages: [`Program ${SYSTEM_PROGRAM} invoke [1]`, `Program ${SYSTEM_PROGRAM} success`],
    },
    transaction: {
      signatures: [SIG_B],
      message: {
        accountKeys: [
          { pubkey: BINANCE_HOT, signer: true, writable: true },
          { pubkey: WALLET_B, signer: false, writable: true },
        ],
        instructions: [
          {
            program: "system",
            programId: SYSTEM_PROGRAM,
            parsed: {
              type: "transfer",
              info: { source: BINANCE_HOT, destination: WALLET_B, lamports: 2_000_000_000 },
            },
          },
        ],
      },
    },
  };

  const parsedFunding = parseRpcTx(SIG_B, rpcFundingTx);
  assert.ok(parsedFunding);
  assert.equal(parsedFunding.kind, "funding");
  assert.equal(parsedFunding.sol, 2);
  assert.equal(parsedFunding.funder, BINANCE_HOT);
  assert.equal(parsedFunding.funderLabel, "Binance");
  assert.deepEqual(parsedFunding.instructions[0].accounts, [BINANCE_HOT, WALLET_B]);

  // Failed vote tx inside getBlock
  const rpcFailedVoteTx = {
    meta: {
      err: { InstructionError: [0, "InvalidAccountData"] },
      fee: 5_000,
      computeUnitsConsumed: 2_100,
      preBalances: [10_000_000, 0],
      postBalances: [9_995_000, 0],
      logMessages: [],
    },
    transaction: {
      signatures: [SIG_C],
      message: {
        accountKeys: [WALLET_C, VOTE_PROGRAM],
        instructions: [{ programId: VOTE_PROGRAM, accounts: [WALLET_C] }],
      },
    },
  };

  const parsedBlock = parseRpcBlock(320_000_001, {
    parentSlot: 320_000_000,
    blockTime: 1_735_000_000,
    blockhash: BLOCK_HASH,
    transactions: [rpcSwapTx, rpcFundingTx, rpcFailedVoteTx],
  });
  assert.ok(parsedBlock);
  assert.equal(parsedBlock.block.source, "rpc");
  assert.equal(parsedBlock.block.slot, 320_000_001);
  assert.equal(parsedBlock.block.parent, 320_000_000);
  assert.equal(parsedBlock.block.hash, BLOCK_HASH);
  assert.equal(parsedBlock.block.txCount, 3);
  assert.equal(parsedBlock.block.passed, 2);
  assert.equal(parsedBlock.block.swaps, 1);
  assert.equal(parsedBlock.block.fundings, 1);
  assert.equal(parsedBlock.block.signatures, 3);
  assert.equal(parsedBlock.txs.length, 3);
  assert.equal(parsedBlock.txs[2].ok, false);

  assert.equal(parseRpcTx("bad-sig", rpcSwapTx), null);
  assert.equal(parseRpcTx(SIG_A, null), null);
  assert.equal(parseRpcBlock(0, { blockhash: BLOCK_HASH }), null);
});

test("parseSvmTx and mergeTxDetail combine Blood SVM zero-RPC verdict with RPC breakdown", () => {
  const svmPayload = {
    at: 1_740_000_500,
    sol: 160,
    tx: {
      sig: SIG_A,
      slot: 330_100_000,
      at: 1_740_000_498,
      ok: true,
      kind: 1,
      signer: WALLET_A,
      mint: MINT_A,
      symbol: "BLOOD",
      name: "Blood Coin",
      sol: 1.5,
      usd: 240.0,
      tokens: 400_000,
      priceUsd: 0.0006,
      origin: ORIGIN.AXIOM,
      masked: ORIGIN.BLOOM,
      maskKind: MASK_KIND.ROUTER_CONFLICT,
      program: PUMP_PROGRAM,
      fee: 5_000,
      units: 55_000,
      accounts: 14,
      ixCount: 4,
      funder: BINANCE_HOT,
    },
  };

  const blood = parseSvmTx(svmPayload);
  assert.ok(blood);
  assert.equal(blood.source, "blood");
  assert.equal(blood.kind, "buy");
  assert.equal(blood.origin, ORIGIN.AXIOM);
  assert.equal(blood.masked, ORIGIN.BLOOM);
  assert.equal(blood.maskKind, MASK_KIND.ROUTER_CONFLICT);
  assert.equal(blood.programName, "pump.fun");
  assert.equal(blood.funderLabel, "Binance");
  assert.equal(blood.accountCount, 14);
  assert.equal(blood.ixCount, 4);

  // Blood alone when RPC times out
  assert.deepEqual(mergeTxDetail(blood, null), blood);
  assert.equal(mergeTxDetail(null, null), null);

  // Merge Blood + RPC
  const rpcSide = parseRpcTx(SIG_A, {
    slot: 330_100_000,
    blockTime: 1_740_000_498,
    meta: {
      err: null,
      fee: 105_000,
      computeUnitsConsumed: 58_420,
      preBalances: [5_000_000_000, 1_000_000_000],
      postBalances: [3_499_895_000, 2_500_000_000],
      preTokenBalances: [],
      postTokenBalances: [],
      logMessages: [`Program ${PUMP_PROGRAM} invoke [1]`, `Program ${PUMP_PROGRAM} success`],
    },
    transaction: {
      signatures: [SIG_A],
      message: {
        accountKeys: [
          { pubkey: WALLET_A, signer: true, writable: true },
          { pubkey: WALLET_C, signer: false, writable: true },
        ],
        instructions: [{ programId: PUMP_PROGRAM, accounts: [WALLET_A, WALLET_C] }],
      },
    },
  });
  assert.ok(rpcSide);

  const merged = mergeTxDetail(blood, rpcSide);
  assert.ok(merged);
  assert.equal(merged.source, "blood+rpc");
  // Preserves Blood SVM's zero-RPC terminal/masking/valuation intelligence
  assert.equal(merged.origin, ORIGIN.AXIOM);
  assert.equal(merged.masked, ORIGIN.BLOOM);
  assert.equal(merged.maskKind, MASK_KIND.ROUTER_CONFLICT);
  assert.equal(merged.symbol, "BLOOD");
  assert.equal(merged.usd, 240.0);
  assert.equal(merged.funderLabel, "Binance");
  // Enriches with RPC's priority fee, exact CU, balance deltas, instructions, logs
  assert.equal(merged.fee, 105_000);
  assert.equal(merged.units, 58_420);
  assert.equal(merged.solChanges.length, 2);
  assert.equal(merged.instructions.length, 1);
  assert.equal(merged.logs.length, 2);
});

test("parseSvmAddress parses exact svm/explorer.blood wallet, mint, and program payloads", () => {
  // Wallet payload matching svm/explorer.blood (4-element fundedChildren, 12-element positions)
  const walletPayload = {
    at: 1_740_001_000,
    since: 1_739_990_000,
    sol: 155.0,
    address: WALLET_A,
    kind: "wallet",
    account: {
      lamports: 4_250_000_000,
      owner: SYSTEM_PROGRAM,
      executable: false,
      dataLen: 0,
      stale: false,
    },
    fundingChain: [
      [WALLET_A, WALLET_B, 3.5, 1_740_000_100, 330_000_010],
      [WALLET_B, BINANCE_HOT, 12.0, 1_739_999_000, 329_998_000],
    ],
    fundedChildren: [
      // Exact 4-element tuple from svm/explorer.blood: [wallet, sol, at, slot]
      [WALLET_C, 0.75, 1_740_000_500, 330_000_090],
    ],
    mintInfo: null,
    maker: { made: 4, bonded: 1 },
    stats: {
      coinsTraded: 2,
      holdingsCount: 1,
      buys: 5,
      sells: 2,
      boughtUsd: 500,
      soldUsd: 420,
      holdingsUsd: 300,
      pnlUsd: 220,
      earlyCount: 1,
      hiddenSplitCount: 1,
    },
    positions: [
      // The tuples of svm/explorer.blood, with the engine's gain and, from an older one, without
      [MINT_A, "BLOOD", "Blood Coin", 500_000, 300, 500, 420, 190, 5, 2, 1, 330_000_012, 7_000],
      [MINT_B, "GHOST", "Ghost Token", 100_000, 0, 0, 0, 0, 0, 0, 330_000_020, 100_000],
    ],
    terminals: [[ORIGIN.AXIOM, 4, 1], [ORIGIN.BLOOD, 3, 0]],
    maskEvents: [[ORIGIN.AXIOM, ORIGIN.PHOTON, MASK_KIND.DUST_FEE, 1]],
    trades: [
      [SIG_A, MINT_A, "BLOOD", 1_740_000_900, 1, 1.5, 232.5, 300_000, 0.000775, ORIGIN.AXIOM, ORIGIN.PHOTON, MASK_KIND.DUST_FEE],
    ],
  };

  const wallet = parseSvmAddress(WALLET_A, walletPayload);
  assert.ok(wallet);
  assert.equal(wallet.kind, "wallet");
  assert.equal(wallet.source, "blood");
  assert.equal(wallet.solPrice, 155.0);
  assert.equal(wallet.solBalance, 4.25);
  assert.equal(wallet.account?.ownerName, "System Program");
  assert.equal(wallet.fundingChain.length, 2);
  assert.equal(wallet.fundingChain[1].funderLabel, "Binance");
  assert.equal(wallet.fundingChain[1].funderKind, "cex");

  // 4-element fundedChildren correctly fills funder = WALLET_A
  assert.equal(wallet.fundedChildren.length, 1);
  assert.equal(wallet.fundedChildren[0].wallet, WALLET_C);
  assert.equal(wallet.fundedChildren[0].funder, WALLET_A);
  assert.equal(wallet.fundedChildren[0].sol, 0.75);
  assert.equal(wallet.fundedChildren[0].slot, 330_000_090);

  // Positions map buys/sells/early/firstSlot/received; a gain is the engine's own, or nobody's
  assert.equal(wallet.positions.length, 2);
  assert.equal(wallet.positions[0].mint, MINT_A);
  assert.equal(wallet.positions[0].pnlUsd, 190);
  assert.equal(wallet.positions[1].pnlUsd, null);
  assert.equal(wallet.positions[0].buys, 5);
  assert.equal(wallet.positions[0].sells, 2);
  assert.equal(wallet.positions[0].early, true);
  assert.equal(wallet.positions[0].firstSlot, 330_000_012);
  assert.equal(wallet.positions[0].received, 7_000);
  assert.equal(wallet.positions[1].buys + wallet.positions[1].sells, 0);
  assert.equal(wallet.positions[1].firstSlot, 330_000_020);
  assert.equal(wallet.positions[1].received, 100_000);

  assert.deepEqual(wallet.maker, { made: 4, bonded: 1 });
  assert.deepEqual(wallet.terminals, [
    { code: ORIGIN.AXIOM, count: 4, maskedCount: 1 },
    { code: ORIGIN.BLOOD, count: 3, maskedCount: 0 },
  ]);
  assert.deepEqual(wallet.maskEvents, [
    { real: ORIGIN.AXIOM, decoy: ORIGIN.PHOTON, maskKind: MASK_KIND.DUST_FEE, count: 1 },
  ]);
  assert.equal(wallet.trades.length, 1);
  assert.equal(wallet.trades[0].at, 1_740_000_900_000);

  // Mint payload with NodeSafety
  const mintPayload = {
    at: 1_740_001_000,
    sol: 155,
    address: MINT_A,
    kind: "mint",
    account: { lamports: 1_461_600, owner: TOKEN_PROGRAM, executable: false, dataLen: 82, stale: false },
    fundingChain: [],
    fundedChildren: [],
    mintInfo: {
      mint: MINT_A,
      name: "Blood Coin",
      symbol: "BLOOD",
      maker: WALLET_A,
      made: 1_740_000_000,
      slot: 330_000_001,
      priceUsd: 0.002,
      supply: 1_000_000_000,
      mcapUsd: 2_000_000,
      holders: 842,
      whole: 1,
      bonded: 1_740_000_300,
      pool: WALLET_C,
      safety: {
        mintable: false,
        freezable: false,
        mutable: false,
        transferFeePct: null,
        permanentDelegate: false,
        transferHook: false,
        defaultFrozen: false,
        closeAuthority: false,
        lockKind: "burned",
        locked: 100,
        lpMint: WALLET_B,
      },
    },
    maker: null,
    positions: [],
    terminals: [],
    maskEvents: [],
    trades: [],
  };

  const mint = parseSvmAddress(MINT_A, mintPayload);
  assert.ok(mint);
  assert.equal(mint.kind, "mint");
  assert.ok(mint.mintInfo);
  assert.equal(mint.mintInfo.whole, true);
  assert.equal(mint.mintInfo.made, 1_740_000_000_000);
  assert.equal(mint.mintInfo.bonded, 1_740_000_300_000);
  assert.equal(mint.mintInfo.safety?.lockKind, "burned");
  assert.equal(mint.mintInfo.safety?.locked, 100);
  assert.equal(mint.mintInfo.safety?.lpMint, WALLET_B);

  // Known CEX hot wallet auto-labels
  const cex = parseSvmAddress(BINANCE_HOT, { address: BINANCE_HOT, kind: "wallet" });
  assert.ok(cex);
  assert.equal(cex.label, "Binance");
  assert.equal(cex.labelKind, "cex");

  // Known program auto-labels
  const prog = parseSvmAddress(BLOOD_AMM, { address: BLOOD_AMM, kind: "program" });
  assert.ok(prog);
  assert.equal(prog.label, "Blood AMM");
  assert.equal(prog.labelKind, null);

  assert.equal(parseSvmAddress("not-an-address", {}), null);
  assert.equal(parseSvmAddress(WALLET_A, null), null);
});

test("Explorer leader resolution populates leader from /live (tuple, object, nested /v1/live), same-turn propagation, Prophet /v1/schedule, getSlotLeaders, and getBlock rewards", () => {
  // 1. SVM overview blocks outside /live's 32-slot ring receive leaders from /live, same-4-slot turn,
  //    Prophet /v1/schedule `upcoming`, and `getSlotLeaders` range.
  //    Turns: 330_000_000..003 = turn 82_500_000; 330_000_004..007 = turn 82_500_001; 330_000_008..011 = turn 82_500_002
  const svmOverview = {
    at: 1_740_000_500,
    sol: 155,
    slot: 330_000_010,
    blocks: [
      [330_000_010, 330_000_009, 1_740_000_500, 120, 1000, 10, 10, 1500, 0, 5, 1, 0, BLOCK_HASH],
      [330_000_009, 330_000_008, 1_740_000_499, 110, 950, 8, 8, 1400, 0, 4, 1, 0, BLOCK_HASH],
      [330_000_006, 330_000_005, 1_740_000_496, 105, 900, 7, 7, 1300, 0, 3, 1, 0, BLOCK_HASH],
      [330_000_001, 330_000_000, 1_740_000_491, 100, 880, 6, 6, 1200, 0, 2, 0, 0, BLOCK_HASH],
    ],
    txs: [],
    fundings: [],
  };

  // Nested /v1/live payload with object-form `recent` entry carrying `who` (for slot 330_000_010 only;
  // slot 330_000_009 shares turn 82_500_002 so same-turn propagation fills it too).
  const nestedLive = {
    slot: 330_000_010,
    live: {
      at: 1_740_000_500_000,
      nodes: 1900,
      passed: 100,
      missed: 1,
      recent: [
        { slot: 330_000_010, who: LEADER_KEY, leaderName: "Firedancer", txCount: 1000 },
      ],
    },
  };

  // Prophet `/v1/schedule` supplies turn 82_500_001 (slots 330_000_004..007) -> WALLET_B
  const schedule = {
    ready: true,
    epoch: 763,
    upcoming: [
      { turn: 82_500_001, slot: 330_000_004, leader: WALLET_B, stake: 1_000_000_000 },
    ],
  };

  // `blood-state` `getSlotLeaders(330_000_000, 4)` supplies slots 330_000_000..003 -> WALLET_C
  const slotLeaders = parseSlotLeadersRange(330_000_000, {
    jsonrpc: "2.0",
    id: 1,
    result: [WALLET_C, WALLET_C, WALLET_C, WALLET_C],
  });

  const overview = parseSvmOverview(svmOverview, nestedLive, null, {
    schedule,
    slotLeaders,
  });
  assert.equal(overview.blocks.length, 4);
  const bySlot = new Map(overview.blocks.map((b) => [b.slot, b]));
  assert.equal(bySlot.get(330_000_010)?.leader, LEADER_KEY);
  assert.equal(bySlot.get(330_000_010)?.leaderName, "Firedancer");
  assert.equal(bySlot.get(330_000_009)?.leader, LEADER_KEY); // same 4-slot turn propagation
  assert.equal(bySlot.get(330_000_006)?.leader, WALLET_B); // Prophet /v1/schedule lookup
  assert.equal(bySlot.get(330_000_001)?.leader, WALLET_C); // getSlotLeaders lookup

  // 2. Rejects placeholder SYSTEM_PROGRAM as leader and still fills from Prophet fallback
  const sanitized = applyLeaderFallbacks(
    [
      {
        ...overview.blocks[0],
        slot: 330_000_005,
        leader: null,
      },
    ],
    {
      schedule: {
        upcoming: [
          { turn: 82_500_001, slot: 330_000_004, leader: SYSTEM_PROGRAM },
        ],
      },
      slotLeadersRange: {
        startSlot: 330_000_004,
        leaders: [WALLET_B, WALLET_B, WALLET_B, WALLET_B],
      },
    },
  );
  assert.equal(sanitized[0].leader, WALLET_B);

  // 3. `parseStateBlockDetail` populates leader via Prophet fallback when /live doesn't cover the slot
  const stateDetail = parseStateBlockDetail(
    330_000_005,
    {
      found: true,
      slot: 330_000_005,
      blockhash: BLOCK_HASH,
      parentSlot: 330_000_004,
      blockTime: 1_740_000_495,
      txCount: 12,
      signatures: [SIG_A],
    },
    null,
    { schedule },
  );
  assert.ok(stateDetail);
  assert.equal(stateDetail.block.leader, WALLET_B);

  // 4. `parseRpcBlock` extracts leader from `rewards` (`rewardType: "Fee"`)
  const rpcWithRewards = parseRpcBlock(320_000_010, {
    parentSlot: 320_000_009,
    blockTime: 1_735_000_010,
    blockhash: BLOCK_HASH,
    rewards: [
      { pubkey: WALLET_A, lamports: 5000, postBalance: 100_000, rewardType: "Rent" },
      { pubkey: LEADER_KEY, lamports: 25_000, postBalance: 900_000, rewardType: "Fee" },
    ],
    transactions: [],
  });
  assert.ok(rpcWithRewards);
  assert.equal(rpcWithRewards.block.leader, LEADER_KEY);

  // 5. `parseSvmBlock` populates leader from Prophet schedule when /live is unavailable
  const svmBlockWithSchedule = parseSvmBlock(
    330_000_006,
    {
      block: [330_000_006, 330_000_005, 1_740_000_496, 105, 900, 7, 7, 1300, 0, 3, 1, 0, BLOCK_HASH],
      txs: [],
    },
    null,
    { schedule },
  );
  assert.ok(svmBlockWithSchedule);
  assert.equal(svmBlockWithSchedule.block.leader, WALLET_B);
});
