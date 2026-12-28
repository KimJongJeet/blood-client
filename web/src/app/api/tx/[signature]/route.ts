import { fresh, refuse, rpc } from "@/lib/rpc";
import { why } from "@/lib/why";

const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;

/** Where a transaction stands: "pending", "done", or "failed" and why. */
export async function GET(_: Request, { params }: RouteContext<"/api/tx/[signature]">) {
  const { signature } = await params;
  if (!SIGNATURE.test(signature)) return refuse("This is no signature.", 400);
  try {
    const { value } = await rpc<{ value: ({ err: unknown; confirmationStatus: string } | null)[] }>("getSignatureStatuses", [signature]);
    const status = value[0];
    if (status?.err) return fresh({ status: "failed", error: why({ err: status.err }) });
    return fresh({ status: status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized" ? "done" : "pending" });
  } catch {
    return refuse("The chain does not answer right now.", 502);
  }
}
