import assert from "node:assert/strict";
import { test } from "node:test";
import { ComputeBudgetProgram, SystemProgram } from "@solana/web3.js";
import { ASSOCIATED, TOKEN, TOKEN_2022 } from "../src/lib/amm.ts";
import { isAllowedSendPrograms, SWAPS, TRANSFER_ONLY_PROGRAMS } from "../src/lib/send-policy.ts";

const SYSTEM = SystemProgram.programId.toBase58();
const COMPUTE = ComputeBudgetProgram.programId.toBase58();
const SPL_TOKEN = TOKEN.toBase58();
const SPL_TOKEN_2022 = TOKEN_2022.toBase58();
const ATA = ASSOCIATED.toBase58();
const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const UNKNOWN = "Vote111111111111111111111111111111111111111";

test("exports expected swap and transfer-only program allowlists", () => {
  assert.equal(SWAPS.length, 10);
  assert.deepEqual(new Set(TRANSFER_ONLY_PROGRAMS), new Set([SYSTEM, SPL_TOKEN, SPL_TOKEN_2022, ATA, COMPUTE]));
});

test("allows transactions invoking any supported swap program", () => {
  for (const swapProgram of SWAPS) {
    assert.equal(isAllowedSendPrograms([swapProgram]), true);
    assert.equal(isAllowedSendPrograms([COMPUTE, COMPUTE, swapProgram]), true);
    assert.equal(isAllowedSendPrograms([COMPUTE, ATA, SYSTEM, SPL_TOKEN, swapProgram, MEMO]), true);
  }
});

test("allows pure SOL transfers with or without compute budget instructions", () => {
  assert.equal(isAllowedSendPrograms([SYSTEM]), true);
  assert.equal(isAllowedSendPrograms([COMPUTE, COMPUTE, SYSTEM]), true);
});

test("allows pure SPL Token and Token-2022 transfers with ATA creation and compute budget", () => {
  assert.equal(isAllowedSendPrograms([SPL_TOKEN]), true);
  assert.equal(isAllowedSendPrograms([SPL_TOKEN_2022]), true);
  assert.equal(isAllowedSendPrograms([COMPUTE, COMPUTE, ATA, SPL_TOKEN]), true);
  assert.equal(isAllowedSendPrograms([COMPUTE, COMPUTE, ATA, SPL_TOKEN_2022]), true);
  assert.equal(isAllowedSendPrograms([COMPUTE, SYSTEM, ATA, SPL_TOKEN]), true);
});

test("rejects empty, malformed, compute-budget-only, and ATA-only program lists", () => {
  assert.equal(isAllowedSendPrograms([]), false);
  assert.equal(isAllowedSendPrograms([""]), false);
  assert.equal(isAllowedSendPrograms([SYSTEM, ""]), false);
  assert.equal(isAllowedSendPrograms([COMPUTE]), false);
  assert.equal(isAllowedSendPrograms([COMPUTE, COMPUTE]), false);
  assert.equal(isAllowedSendPrograms([ATA]), false);
  assert.equal(isAllowedSendPrograms([COMPUTE, ATA]), false);
});

test("rejects unknown or arbitrary programs alone or mixed with pure transfers", () => {
  assert.equal(isAllowedSendPrograms([UNKNOWN]), false);
  assert.equal(isAllowedSendPrograms([MEMO]), false);
  assert.equal(isAllowedSendPrograms([COMPUTE, UNKNOWN]), false);
  assert.equal(isAllowedSendPrograms([COMPUTE, SYSTEM, UNKNOWN]), false);
  assert.equal(isAllowedSendPrograms([COMPUTE, ATA, SPL_TOKEN, UNKNOWN]), false);
  assert.equal(isAllowedSendPrograms([COMPUTE, ATA, SPL_TOKEN_2022, MEMO]), false);
});
