// Something real for the field of every method, out of our own RPC: a transaction that has just happened, what is in it, a
// bundle that has just paid, and a proof that holds.

import type { Answer } from "./ask-rpc.ts";
import { askStatus, readAccounts } from "./compressed.ts";
import { GROTH16 } from "./groth.ts";
import { BLOOD, type Want } from "./methods.ts";

const FIXED: Partial<Record<Want, string>> = {
  Coin: BLOOD,
  Program: "PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm",
  Bytes: "165",
  Proof: JSON.stringify(GROTH16),
};
/** Blocks behind the newest one, so that nobody asks for one that is still on its way. */
const BEHIND = 40;
/** Of so many of Jito's tip accounts it is looked up who has paid. */
const TIPS = 4;
/** After so many milliseconds something newer is looked for. */
const FRESH = 20_000;

/** The part of a transaction that is signed. The signatures stand before it, those of version 1 behind it. */
export function messageOf(transaction: string): string {
  const bytes = Uint8Array.from(atob(transaction), (letter) => letter.charCodeAt(0));
  const message = bytes[0] > 127 ? bytes.subarray(0, bytes.length - 64 * bytes[1]) : bytes.subarray(1 + 64 * bytes[0]);
  return btoa(String.fromCharCode(...message));
}

/** The number that Jito gives a bundle of this one transaction. */
export async function bundleOf(signature: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signature));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Finds an example for a field, or nothing. What it has found it keeps for a while. */
export function findExamples(ask: (method: string, params: unknown) => Promise<Answer>): (want: Want) => Promise<string> {
  const kept = new Map<Want, { at: number; value: Promise<string> }>();
  const asked = async <T>(method: string, ...params: unknown[]) => (await ask(method, params)).result as T;

  const look = async (want: Want): Promise<string> => {
    switch (want) {
      case "Block":
        return String((await asked<number>("getSlot")) - BEHIND);
      case "Blockhash":
        return (await asked<{ value: { blockhash: string } }>("getLatestBlockhash")).value.blockhash;
      case "Signature": {
        const newest = await asked<{ signature: string; err: unknown }[]>("getSignaturesForAddress", BLOOD, { limit: 20 });
        return (newest.find(({ err }) => err === null) ?? newest[0]).signature;
      }
      case "Transaction":
        return (await asked<{ transaction: [string] }>("getTransaction", await find("Signature"), { encoding: "base64", maxSupportedTransactionVersion: 1 })).transaction[0];
      case "Wallet":
        // Who paid for it.
        return (await asked<{ transaction: { message: { accountKeys: string[] } } }>("getTransaction", await find("Signature"), { maxSupportedTransactionVersion: 1 })).transaction.message.accountKeys[0];
      case "Account hash":
        return readAccounts(await askStatus())?.newest[0].hash ?? "1".repeat(32);
      case "Validator":
        return asked<string>("getSlotLeader");
      case "Message":
        return messageOf(await find("Transaction"));
      case "Token account":
        return (await asked<{ value: { address: string }[] }>("getTokenLargestAccounts", BLOOD)).value[0].address;
      case "Stake account":
        return (await asked<{ accounts: { pubkey: string }[] }>("getProgramAccountsV2", "Stake11111111111111111111111111111111111111", { limit: 1, encoding: "base64" })).accounts[0].pubkey;
      case "Bundle": {
        // Whoever tips Jito may have sent a bundle of this one transaction.
        for (const tip of (await asked<string[]>("getTipAccounts")).slice(0, TIPS)) {
          const paid = await asked<{ signature: string }[]>("getSignaturesForAddress", tip, { limit: 15 });
          const numbers = await Promise.all(paid.map(({ signature }) => bundleOf(signature)));
          for (let i = 0; i < numbers.length; i += 5) {
            const known = (await asked<{ value: ({ bundle_id: string } | null)[] } | undefined>("getBundleStatuses", numbers.slice(i, i + 5)))?.value.find((one) => one !== null);
            if (known) return known.bundle_id;
          }
        }
        return "";
      }
      default:
        return FIXED[want] ?? "";
    }
  };
  const find = (want: Want): Promise<string> => {
    const known = kept.get(want);
    if (known && Date.now() - known.at < FRESH) return known.value;
    const value = look(want).catch(() => {
      kept.delete(want);
      return "";
    });
    kept.set(want, { at: Date.now(), value });
    return value;
  };
  return find;
}
