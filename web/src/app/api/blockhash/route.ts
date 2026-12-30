import { PROGRAM } from "@/lib/amm";
import {
  bloodGetAccountInfo,
  bloodGetLatestBlockhash,
  bloodGetMinRentExemption,
} from "@/lib/blood-chain";
import { type BloodSource, mergeBloodSources } from "@/lib/blood-rpc";
import { hashFromNode } from "@/lib/courier";
import { isTooMuch } from "@/lib/pace";
import { refuse } from "@/lib/rpc";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

/** What the two accounts of a new pool have to hold to stay, or null if nobody can tell. Only who opens one needs it. */
async function readRent() {
  try {
    const [pool, mint] = await Promise.all([bloodGetMinRentExemption(216), bloodGetMinRentExemption(82)]);
    return { pool, mint };
  } catch {
    return null;
  }
}

/** Once the program is there it stays. Until then it is looked for this often. */
const LOOK_MS = 15_000;
let program: { at: number; there: Promise<boolean> } | null = null;

interface ProgramCheckResult {
  open: boolean;
  source: BloodSource;
  rpcCalls: number;
}

async function programIsThere(): Promise<ProgramCheckResult> {
  const current = program;
  if (current) {
    if (Date.now() - current.at <= LOOK_MS) {
      return { open: await current.there, source: "blood-hybrid-cache", rpcCalls: 0 };
    }
    const alreadyOpen = await current.there.catch(() => false);
    if (alreadyOpen) {
      return { open: true, source: "blood-hybrid-cache", rpcCalls: 0 };
    }
  }
  const lookup = bloodGetAccountInfo(PROGRAM.toBase58(), "once");
  const there = lookup.then(({ value }) => value?.executable === true);
  const entry = { at: Date.now(), there };
  program = entry;
  there.catch(() => {
    if (program === entry) program = null;
  });
  const res = await lookup;
  return { open: res.value?.executable === true, source: res.source, rpcCalls: res.rpcCalls };
}

async function forPools() {
  // Only a clear no closes the pools. If nobody can tell, the wallet still says whether the transaction would work.
  const [rent, check] = await Promise.all([
    readRent(),
    programIsThere().catch((): ProgramCheckResult => ({ open: true, source: "blood-hybrid-cache", rpcCalls: 0 })),
  ]);
  return { rent, open: check.open, source: check.source, rpcCalls: check.rpcCalls };
}

async function readBlockhash(): Promise<{ blockhash: string; source: BloodSource; rpcCalls: number }> {
  const nodeHash = await hashFromNode();
  if (nodeHash) {
    return { blockhash: nodeHash, source: "blood-node", rpcCalls: 0 };
  }
  return bloodGetLatestBlockhash();
}

/**
 * A blockhash for the next transaction, out of a block that our node read. It is good for half a minute only, so nobody
 * keeps this answer. With `?pools` comes what a transaction for our pools has to know besides.
 */
export async function GET(request: Request) {
  if (isTooMuch(request, "blockhash", 120)) return refuse("Too much at once. Wait a minute.", 429);
  const pools = new URL(request.url).searchParams.has("pools");
  try {
    const [hashRes, poolInfo] = await Promise.all([readBlockhash(), pools ? forPools() : null]);
    const sources: BloodSource[] = [hashRes.source];
    let rpcCalls = hashRes.rpcCalls;
    if (poolInfo) {
      if (poolInfo.source !== "blood-hybrid-cache") sources.push(poolInfo.source);
      rpcCalls += poolInfo.rpcCalls;
    }
    const body = poolInfo
      ? { blockhash: hashRes.blockhash, rent: poolInfo.rent, open: poolInfo.open }
      : { blockhash: hashRes.blockhash };
    return Response.json(body, {
      headers: {
        "cache-control": "no-store",
        "X-Blood-Source": mergeBloodSources(sources),
        "X-Blood-Rpc-Calls": String(rpcCalls),
      },
    });
  } catch {
    return refuse("The chain does not answer right now.", 502);
  }
}
