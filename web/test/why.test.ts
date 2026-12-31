import assert from "node:assert/strict";
import { test } from "node:test";
import { CLOSED, reason, refuser, why } from "../src/lib/why.ts";

// What the chain says about a swap that failed, in words.

const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const PUMP_SWAP = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
const BLOOD = "PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm";
/** Phoenix, where nobody swaps from here. */
const STRANGER = "PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY";
const SYSTEM = "11111111111111111111111111111111";
const refused = (program: string, code: number) => ({
  err: { InstructionError: [3, { Custom: code }] },
  logs: [`Program ${program} invoke [1]`, `Program ${program} failed: custom program error: 0x${code.toString(16)}`],
});

const MOVED = "The price moved. Try again or allow more slippage.";
const SMALL = "The amount is too small.";
const POOR = "There is not enough in your wallet for this, fees included.";

test("the same number means something else on a curve and in a pool", () => {
  assert.equal(why(refused(PUMP, 6042)), MOVED);
  assert.equal(why(refused(PUMP_SWAP, 6040)), MOVED);
  assert.notEqual(why(refused(PUMP, 6040)), MOVED);
  assert.equal(why(refused(PUMP, 6005)), "The curve is sold out, and the coin moves to its pool. Try again in a moment.");
  assert.equal(why(refused(PUMP_SWAP, 6020)), "Pump.fun has stopped its trades for now. Try again later.");
});

test("our own pools keep their words", () => {
  assert.equal(why(refused(BLOOD, 11)), MOVED);
  assert.equal(why(refused(BLOOD, 10)), SMALL);
});

test("without the logs the list of programs says whose number it is", () => {
  const { err } = refused("", 6040);
  assert.notEqual(why({ err }, [BLOOD, BLOOD, BLOOD, PUMP]), MOVED);
  assert.equal(why({ err }, [BLOOD, BLOOD, BLOOD, PUMP_SWAP]), MOVED);
});

test("a number is told only in the words of the program that gave it", () => {
  const { err } = refused("", 6004);
  assert.equal(why({ err }, [SYSTEM, SYSTEM, SYSTEM, PUMP_SWAP]), MOVED);
  const plain = "The chain refused it with the number 6004. Try again.";
  assert.equal(why({ err }), plain, "nobody says whose number it is");
  assert.equal(why({ err }, [PUMP_SWAP]), plain, "nobody knows what is called at that place");
  assert.equal(why({ err }, [PUMP_SWAP, PUMP_SWAP, PUMP_SWAP, STRANGER]), plain);
  assert.equal(why(refused(STRANGER, 6004), [PUMP_SWAP, PUMP_SWAP, PUMP_SWAP, PUMP_SWAP]), plain);
  assert.deepEqual([reason({ err }, [STRANGER, STRANGER, STRANGER, STRANGER]), refuser({ err }, [SYSTEM, SYSTEM, SYSTEM, STRANGER]), refuser({ err })], [null, STRANGER, undefined]);
  // One within the other: the inner one has refused, and the outer one only hands its number on.
  const { logs } = refused(STRANGER, 6004);
  assert.equal(why({ err, logs: [`Program ${PUMP_SWAP} invoke [1]`, ...logs, `Program ${PUMP_SWAP} failed: custom program error: 0x1774`] }), plain);
  assert.equal(why({ err: { InstructionError: [0, { Custom: 11 }] } }, [BLOOD]), MOVED);
});

test("too little in the wallet, however it is said", () => {
  assert.equal(why({ err: { InstructionError: [2, { Custom: 1 }] }, logs: ["Transfer: insufficient lamports 5000, need 500000000"] }), POOR);
  assert.equal(why({ message: "Attempt to debit an account but found no record of a prior credit." }), POOR);
  assert.equal(why({ err: { InsufficientFundsForRent: { account_index: 0 } } }), POOR);
  // The number of SOL and of the tokens, alone or handed on by who called them.
  const err = { InstructionError: [0, { Custom: 1 }] };
  for (const program of [SYSTEM, PUMP, PUMP_SWAP]) assert.equal(why({ err }, [program]), POOR);
  assert.notEqual(why({ err }, [BLOOD]), POOR, "our pools mean something else by it");
  assert.notEqual(why({ err }, [STRANGER]), POOR);
});

test("everything else", () => {
  assert.equal(why({ message: "Blockhash not found" }), "It took too long to sign. Try again.");
  assert.equal(why({ err: "ProgramAccountNotFound" }), CLOSED);
  assert.equal(why(refused(PUMP, 6999)), "The chain refused it with the number 6999. Try again.");
  for (const nothing of [null, {}, { err: "Unknown", logs: null }]) assert.equal(why(nothing), "The chain refused it. Try again.");
});

test("nobody is sent to a name that the page does not use", () => {
  for (const program of [PUMP, PUMP_SWAP, BLOOD]) for (let code = 6000; code < 6100; code++) assert.doesNotMatch(why(refused(program, code)), /jup|slippage exceeded|0x|error/i);
});

test("the pools of Raydium and Meteora have numbers of their own", () => {
  const [RAYDIUM, CPMM, DAMM] = ["675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG"];
  assert.deepEqual([why(refused(RAYDIUM, 30)), why(refused(CPMM, 6005)), why(refused(DAMM, 6002))], [MOVED, MOVED, MOVED]);
  assert.deepEqual([why(refused(RAYDIUM, 40)), why(refused(CPMM, 3012)), why(refused(DAMM, 3012))], [POOR, POOR, POOR]);
  assert.equal(why(refused(CPMM, 6000)), "This pool does not trade right now. Try again later.");
});

test("and so have those whose price goes in steps", () => {
  const [CLMM, DLMM, ORCA] = ["CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK", "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc"];
  assert.deepEqual([why(refused(CLMM, 6018)), why(refused(CLMM, 6023)), why(refused(DLMM, 6003)), why(refused(DLMM, 3005))], [MOVED, MOVED, MOVED, MOVED]);
  assert.deepEqual([why(refused(CLMM, 6022)), why(refused(DLMM, 6039))], [SMALL, SMALL]);
  assert.deepEqual([why(refused(CLMM, 3012)), why(refused(DLMM, 3012))], [POOR, POOR]);
  assert.deepEqual([why(refused(ORCA, 6036)), why(refused(ORCA, 6023)), why(refused(ORCA, 6035)), why(refused(ORCA, 1))], [MOVED, MOVED, SMALL, POOR]);
  assert.equal(why(refused(ORCA, 6064)), "This pool does not trade right now. Try again later.");
});
