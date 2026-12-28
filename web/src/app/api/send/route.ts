import { VersionedTransaction } from "@solana/web3.js";
import { PROGRAM } from "@/lib/amm";
import { fresh, refuse, rpc, RpcError } from "@/lib/rpc";
import { why } from "@/lib/why";

const JUPITER = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
/** The most bytes a transaction may have. */
const MOST = 1_232;

/** Sends a signed transaction. Only swaps and what the AMM does are passed on, so this is no free door for others. */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as { transaction?: unknown } | null;
  const text = typeof body?.transaction === "string" && body.transaction.length <= MOST * 1.4 ? body.transaction : "";
  let programs: string[];
  try {
    const { message } = VersionedTransaction.deserialize(Buffer.from(text, "base64"));
    programs = message.compiledInstructions.map((one) => message.staticAccountKeys[one.programIdIndex]?.toBase58() ?? "");
  } catch {
    return refuse("This is no transaction.", 400);
  }
  if (!programs.includes(JUPITER) && !programs.includes(PROGRAM.toBase58())) return refuse("This is not a swap.", 400);
  try {
    const signature = await rpc<string>("sendTransaction", text, { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 5 });
    return fresh({ signature });
  } catch (error) {
    return refuse(error instanceof RpcError ? why(error.data ?? { message: error.message }, programs) : "The chain does not answer right now.", 422);
  }
}
