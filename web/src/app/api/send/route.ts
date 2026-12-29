import { VersionedTransaction } from "@solana/web3.js";
import { base58 } from "@/lib/base58";
import { giveToNode } from "@/lib/courier";
import type { Given } from "@/lib/journey";
import { isTooMuch } from "@/lib/pace";
import { refuse, rpc, RpcError } from "@/lib/rpc";
import { isAllowedSendPrograms } from "@/lib/send-policy";
import { why } from "@/lib/why";

/** The most bytes a transaction may have. */
const MOST = 1_232;
/** What one visitor may send in a minute through our node, and in all. Our node tries nothing out, so junk would take places. */
const NODE_MOST = 10;
const ALL_MOST = 60;

const given = (answer: Given, source: "blood-quic" | "rpc-fallback", rpcCalls: 0 | 1) =>
  Response.json(answer, {
    headers: {
      "cache-control": "no-store",
      "X-Blood-Source": source,
      "X-Blood-Rpc-Calls": String(rpcCalls),
    },
  });

const refuseFallback = (error: string, status: number) =>
  Response.json(
    { error },
    {
      status,
      headers: {
        "cache-control": "no-store",
        "X-Blood-Source": "rpc-fallback",
        "X-Blood-Rpc-Calls": "1",
      },
    },
  );

/**
 * Sends a signed transaction: through our own node, or through the RPC server if the node does not take it. A browser
 * that waited for too long asks `again`, and then the RPC server sends it as well. Only allowed swap and transfer
 * transactions are passed on, and only so much of it from one visitor.
 */
export async function POST(request: Request) {
  if (isTooMuch(request, "send", ALL_MOST)) return refuse("Too much at once. Wait a minute.", 429);
  const body = (await request.json().catch(() => null)) as { transaction?: unknown; again?: unknown } | null;
  const text = typeof body?.transaction === "string" && body.transaction.length <= MOST * 1.4 ? body.transaction : "";
  const again = body?.again === true;
  const bytes = Buffer.from(text, "base64");
  if (!bytes.length || bytes.length > MOST) return refuse("This transaction is too large.", 400);
  let programs: string[];
  let signature: string;
  try {
    const { message, signatures } = VersionedTransaction.deserialize(bytes);
    programs = message.compiledInstructions.map((one) => message.staticAccountKeys[one.programIdIndex]?.toBase58() ?? "");
    signature = base58(signatures[0]);
  } catch {
    return refuse("This is no transaction.", 400);
  }
  if (!isAllowedSendPrograms(programs)) return refuse("This transaction is not allowed.", 400);

  if (!again && !isTooMuch(request, "node", NODE_MOST) && (await giveToNode(bytes))) {
    return given({ signature, by: "node" }, "blood-quic", 0);
  }
  try {
    await rpc<string>("sendTransaction", text, { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 5 });
    return given({ signature, by: "rpc" }, "rpc-fallback", 1);
  } catch (error) {
    if (!(error instanceof RpcError)) return refuseFallback("The chain does not answer right now.", 502);
    const data = error.data ?? { message: error.message };
    // It is in a block already. Nobody but our node had it, so our node brought it there.
    if (/AlreadyProcessed|already been processed/i.test(JSON.stringify([data, error.message]))) {
      return given({ signature, by: "node" }, "rpc-fallback", 1);
    }
    const doubt = why(data, programs);
    // Our node still has it, so it may land yet: this is no refusal.
    return again ? given({ signature, by: "node", doubt }, "rpc-fallback", 1) : refuseFallback(doubt, 422);
  }
}
