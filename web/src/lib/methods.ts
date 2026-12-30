// Every method that our RPC answers, in groups of what it is about, with what it wants to know.

/** What the field before a method asks for. */
export type Want = "Wallet" | "Coin" | "Program" | "Block" | "Signature" | "Blockhash" | "Transaction" | "Signed transaction" | "Bundle" | "Account hash" | "Bytes" | "Message" | "Stake account" | "Token account" | "Validator" | "Proof";
export type Method = { name: string; want?: Want; params: (value: string) => unknown };

export const BLOOD = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
const TOKENS = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

const bare = (name: string): Method => ({ name, params: () => [] });
const one = (name: string, want: Want, params: (value: string) => unknown = (value) => [value]): Method => ({ name, want, params });
const block = (name: string, more: (slot: number) => unknown[] = () => []) => one(name, "Block", (value) => [Number(value), ...more(Number(value))]);

export const GROUPS: readonly [name: string, methods: Method[]][] = [
  ["Blocks", [
    bare("getSlot"),
    bare("getBlockHeight"),
    bare("getLatestBlockhash"),
    one("isBlockhashValid", "Blockhash"),
    block("getBlock", () => [{ maxSupportedTransactionVersion: 1, transactionDetails: "signatures", rewards: false }]),
    block("getBlocks", (slot) => [slot + 9]),
    block("getBlocksWithLimit", () => [10]),
    block("getBlockTime"),
    block("getBlockCommitment"),
    bare("getBlockProduction"),
    bare("getFirstAvailableBlock"),
    bare("minimumLedgerSlot"),
    bare("getHighestSnapshotSlot"),
    bare("getMaxRetransmitSlot"),
    bare("getMaxShredInsertSlot"),
  ]],
  ["Accounts", [
    one("getBalance", "Wallet"),
    one("getAccountInfo", "Coin", (value) => [value, { encoding: "jsonParsed" }]),
    one("getMultipleAccounts", "Coin", (value) => [value.split(/[\s,]+/), { encoding: "base64" }]),
    one("getProgramAccounts", "Program", (value) => [value, { dataSlice: { offset: 0, length: 0 } }]),
    one("getProgramAccountsV2", "Program", (value) => [value, { limit: 5, encoding: "base64" }]),
    one("getMinimumBalanceForRentExemption", "Bytes", (value) => [Number(value)]),
  ]],
  ["Tokens", [
    one("getTokenSupply", "Coin"),
    one("getTokenLargestAccounts", "Coin"),
    one("getTokenAccountsByOwner", "Wallet", (value) => [value, { programId: TOKENS }, { encoding: "jsonParsed" }]),
    one("getTokenAccountBalance", "Token account"),
    one("getAsset", "Coin", (value) => ({ id: value })),
    one("getAssetsByOwner", "Wallet", (value) => ({ ownerAddress: value, limit: 5 })),
    one("getCompressedAccount", "Account hash", (value) => [{ hash: value }]),
    one("getCompressedAccountProof", "Account hash", (value) => [{ hash: value }]),
  ]],
  ["Transactions", [
    one("getTransaction", "Signature", (value) => [value, { maxSupportedTransactionVersion: 1 }]),
    one("getSignaturesForAddress", "Coin", (value) => [value, { limit: 5 }]),
    one("getSignatureStatuses", "Signature", (value) => [[value], { searchTransactionHistory: true }]),
    bare("getTransactionCount"),
    one("simulateTransaction", "Transaction", (value) => [value, { encoding: "base64", replaceRecentBlockhash: true }]),
    one("sendTransaction", "Signed transaction", (value) => [value, { encoding: "base64" }]),
  ]],
  ["Fees", [
    one("getFeeForMessage", "Message"),
    bare("getPriorityFeeEstimate"),
    bare("getRecentPrioritizationFees"),
  ]],
  ["Jito", [
    bare("getTipFloor"),
    bare("getTipAccounts"),
    one("simulateBundle", "Transaction", (value) => [{ encodedTransactions: value.split(/[\s,]+/) }, { skipSigVerify: true }]),
    one("sendBundle", "Signed transaction", (value) => [value.split(/[\s,]+/), { encoding: "base64" }]),
    one("sendJitoTransaction", "Signed transaction", (value) => [value, { encoding: "base64" }]),
    one("getBundleStatuses", "Bundle", (value) => [[value]]),
    one("getInflightBundleStatuses", "Bundle", (value) => [[value]]),
  ]],
  ["Chain", [
    bare("getSlotLeader"),
    block("getSlotLeaders", () => [8]),
    one("getLeaderSchedule", "Validator", (value) => [null, { identity: value }]),
    bare("getVoteAccounts"),
    bare("getClusterNodes"),
    bare("getEpochInfo"),
    bare("getEpochSchedule"),
    bare("getRecentPerformanceSamples"),
    bare("getSupply"),
    bare("getInflationRate"),
    bare("getInflationGovernor"),
    bare("getStakeMinimumDelegation"),
    one("getStakeActivation", "Stake account"),
    bare("getHealth"),
    bare("getVersion"),
    bare("getIdentity"),
    bare("getGenesisHash"),
  ]],
  ["Blood's own", [
    bare("blood_getLive"),
    one("blood_getProof", "Coin"),
    bare("blood_getPriorityFees"),
    one("blood_getFundingAncestry", "Wallet"),
    one("blood_getTerminalSpoofs", "Wallet"),
    bare("blood_getSchedule"),
    bare("blood_getEpochValidators"),
    bare("blood_getExplorerOverview"),
    one("blood_verifyGroth16", "Proof", (value) => JSON.parse(value)),
  ]],
];

export const METHODS = GROUPS.flatMap(([, methods]) => methods);

/** What sends something for good is asked by nobody but the visitor, with a transaction of their own. */
export const sends = ({ want }: Method) => want === "Signed transaction";

const letters = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

/** The places in `METHODS` of those that somebody may mean: what begins like it first, with or without its "get". */
export function findMethods(text: string): number[] {
  const wanted = letters(text);
  if (!wanted) return [];
  return METHODS.map(({ name }, i) => {
    const plain = letters(name);
    return { i, at: Math.min(...[plain, plain.replace(/^(get|blood)/, "")].map((one) => one.indexOf(wanted)).filter((at) => at >= 0)), over: plain.length - wanted.length };
  })
    .filter(({ at }) => at !== Infinity)
    .sort((a, b) => a.at - b.at || a.over - b.over || a.i - b.i)
    .map(({ i }) => i);
}
