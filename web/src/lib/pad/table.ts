import { AddressLookupTableAccount, PublicKey, SystemProgram } from "@solana/web3.js";
import { accountOf, ASSOCIATED, type MintOf, SOL, TOKEN, TOKEN_2022 } from "../amm.ts";
import { callRpcOverWs } from "../blood-socket.ts";
import { at, CURVE_EVENTS, curveOf, FEES, POOL_EVENTS, poolOf, PUMP, PUMP_SWAP, SETTINGS } from "../pump-trade.ts";
import { FEE_EVENTS, MAYHEM, QUOTES } from "./pump.ts";

// Our table of addresses on the chain. What every launch names stands in it, so that a launch fits into the shorter kind of
// transaction, which every wallet signs.

/** Where it is, once `scripts/launch-table.mjs` has made it. Until then only wallets that sign the longer kind can launch. */
export const TABLE: string | null = null;

const BLOOD: MintOf = { mint: new PublicKey("SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump"), program: TOKEN_2022 };
const USDC: MintOf = { mint: new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), program: TOKEN };

/** What belongs into it: everything that is the same for all launches, or for all with the pairs that most people take. `slices`
 *  are the wallets of pump.fun that get a part of its fee, as its settings have them. */
export function inTable(slices: readonly PublicKey[]): PublicKey[] {
  const pool = poolOf(BLOOD.mint, SOL.mint);
  const agent = at(MAYHEM, "sol-vault");
  return [
    ...[SystemProgram.programId, TOKEN, TOKEN_2022, ASSOCIATED, PUMP, PUMP_SWAP, FEES, MAYHEM],
    ...Object.values(SETTINGS),
    ...[CURVE_EVENTS, POOL_EVENTS, FEE_EVENTS, QUOTES, at(PUMP, "mint-authority"), at(MAYHEM, "global-params"), agent],
    ...[SOL.mint, USDC.mint, BLOOD.mint, curveOf(BLOOD.mint), pool, accountOf(pool, BLOOD), accountOf(pool, SOL)],
    ...slices.flatMap((slice) => [slice, accountOf(slice, SOL), accountOf(slice, USDC)]),
  ];
}

/** The table as it is on the chain, or none. */
export async function readTables(): Promise<AddressLookupTableAccount[]> {
  if (!TABLE) return [];
  const { result } = await callRpcOverWs<{ value: { data: [string, string] } | null }>("getAccountInfo", [TABLE, { encoding: "base64" }]);
  const data = result?.value?.data[0];
  return data ? [new AddressLookupTableAccount({ key: new PublicKey(TABLE), state: AddressLookupTableAccount.deserialize(Buffer.from(data, "base64")) })] : [];
}
