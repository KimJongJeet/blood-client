import { bloodGetSignatureStatuses, type BloodSignatureStatus } from "@/lib/blood-chain";
import type { BloodSource } from "@/lib/blood-rpc";
import { seenByNode } from "@/lib/courier";
import type { Look, Sent } from "@/lib/journey";
import { readMarket } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { refuse, rpc as verifiedRpc } from "@/lib/rpc";
import { parseJsonSafe } from "@/lib/wallet-hybrid";
import { why } from "@/lib/why";

export const dynamic = "force-dynamic";

const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;

interface VerifiedLook extends Look {
  unverified?: boolean;
}

interface VerifiedResolution {
  look: VerifiedLook;
  source: BloodSource;
  rpcCalls: number;
  verified: boolean;
}

interface RpcStatusEntry {
  slot?: unknown;
  err?: unknown;
  confirmationStatus?: unknown;
  status?: unknown;
  meta?: unknown;
  bloodUnverified?: unknown;
}

interface RpcTxEntry {
  slot?: unknown;
  meta?: { err?: unknown; logMessages?: unknown } | null;
  bloodUnverified?: unknown;
}

interface SvmInspection {
  kind: "verified_done" | "failed" | "unverified" | "none";
  slot?: number;
  err?: unknown;
  logs?: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asPositiveSlot(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return undefined;
  return value;
}

function hasExplicitError(err: unknown): boolean {
  return err !== null && err !== undefined && err !== "";
}

function extractStatusError(entry: { err?: unknown; status?: unknown } | null | undefined): unknown {
  if (!entry) return null;
  if (hasExplicitError(entry.err)) return entry.err;
  if (isPlainObject(entry.status) && "Err" in entry.status && hasExplicitError(entry.status.Err)) {
    return entry.status.Err;
  }
  return null;
}

function isConfirmedLevel(value: unknown): boolean {
  return value === "confirmed" || value === "finalized";
}

function extractLogs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((line): line is string => typeof line === "string");
}

function hasUnverifiedFlag(obj: Record<string, unknown>): boolean {
  if (obj.bloodUnverified === true || obj.unverified === true) return true;
  if (obj.verified === false || obj.executed === false) return true;
  if ("meta" in obj && obj.meta === null) return true;
  return false;
}

/**
 * Strictly inspects Blood SVM `/market/explorer/tx/<sig>` JSON.
 * - Immediately classifies any `ok: false` or non-null `err` / `meta.err` as `"failed"`.
 * - Classifies `meta: null`, `bloodUnverified: true`, `verified: false`, `executed: false`, or any
 *   response lacking explicit execution confirmation as `"unverified"` (never `"verified_done"`).
 */
function inspectSvmTx(raw: unknown, expectedSignature: string): SvmInspection {
  if (!isPlainObject(raw)) return { kind: "none" };
  const inner = isPlainObject(raw.tx) ? raw.tx : raw;

  const rawSig = inner.sig ?? inner.signature ?? raw.sig;
  if (rawSig !== undefined) {
    if (typeof rawSig !== "string" || rawSig !== expectedSignature) return { kind: "none" };
  }

  const slot = asPositiveSlot(inner.slot ?? raw.slot);
  const meta = "meta" in inner ? inner.meta : "meta" in raw ? raw.meta : undefined;
  const metaObj = isPlainObject(meta) ? meta : null;
  const logs = extractLogs(metaObj?.logMessages ?? inner.logs ?? raw.logs);

  const rawErr = hasExplicitError(inner.err)
    ? inner.err
    : metaObj && hasExplicitError(metaObj.err)
      ? metaObj.err
      : hasExplicitError(raw.err)
        ? raw.err
        : null;

  if (rawErr !== null || inner.ok === false || inner.ok === 0) {
    return { kind: "failed", slot, err: rawErr ?? { Custom: 0 }, logs };
  }

  if (hasUnverifiedFlag(raw) || hasUnverifiedFlag(inner)) {
    return { kind: "unverified", slot };
  }

  const okTrue = inner.ok === true || inner.ok === 1;
  const hasVerifiedMeta = metaObj !== null && metaObj.err === null;
  const explicitlyExecuted =
    inner.executed === true ||
    raw.executed === true ||
    inner.verified === true ||
    raw.verified === true ||
    hasVerifiedMeta;

  if (okTrue && slot !== undefined && explicitlyExecuted) {
    return { kind: "verified_done", slot };
  }

  if (slot !== undefined || okTrue) {
    return { kind: "unverified", slot };
  }

  return { kind: "none" };
}

function isUnverifiedBloodChainStatus(
  seen: BloodSignatureStatus | null,
  source: BloodSource,
): boolean {
  if (!seen) return true;
  // Blood Node reads shreds without execution; Blood State NVMe indexes raw blocks without execution;
  // mixed and hybrid-cache sources can originate from non-executing tiers.
  if (
    source === "blood-node" ||
    source === "blood-state" ||
    source === "mixed" ||
    source === "blood-hybrid-cache"
  ) {
    return true;
  }
  const rawRecord = seen as unknown as Record<string, unknown>;
  if (hasUnverifiedFlag(rawRecord)) return true;
  // Blood SVM batch status does not carry full execution meta; cross-check unless already verified by upstream RPC.
  if (source === "blood-svm") {
    const metaObj = isPlainObject(rawRecord.meta) ? rawRecord.meta : null;
    const explicitlyExecuted =
      rawRecord.executed === true ||
      rawRecord.verified === true ||
      (metaObj !== null && metaObj.err === null);
    if (!explicitlyExecuted) return true;
  }
  return false;
}

/**
 * Cross-checks the true execution verdict against verified upstream Solana RPC (`HELIUS_API_KEY` / `RPC_URL`)
 * using `getSignatureStatuses` (with full history search) and `getTransaction` when needed.
 * Never returns `"done"` unless an executing validator RPC explicitly confirms `err === null` and confirmed/finalized.
 */
async function crossCheckVerifiedRpc(
  signature: string,
  node: Sent | null,
  knownSlot: number | undefined,
  baseRpcCalls: number,
): Promise<VerifiedResolution | null> {
  let rpcCalls = baseRpcCalls;
  let rpcReachable = false;

  try {
    rpcCalls += 1;
    const statusRes = await verifiedRpc<{ value?: (RpcStatusEntry | null)[] }>(
      "getSignatureStatuses",
      [signature],
      { searchTransactionHistory: true },
    );
    rpcReachable = true;
    const entry = Array.isArray(statusRes?.value) ? statusRes.value[0] : null;

    if (entry && isPlainObject(entry)) {
      const slot = asPositiveSlot(entry.slot) ?? knownSlot;
      const err = extractStatusError(entry);
      if (err !== null) {
        return {
          look: { status: "failed", error: why({ err }), slot, node },
          source: "rpc-fallback",
          rpcCalls,
          verified: true,
        };
      }

      if (hasUnverifiedFlag(entry)) {
        return {
          look: { status: "pending", unverified: true, ...(slot !== undefined ? { slot } : {}), node },
          source: "rpc-fallback",
          rpcCalls,
          verified: false,
        };
      }

      if (entry.err === null && isConfirmedLevel(entry.confirmationStatus)) {
        return {
          look: { status: "done", slot, node },
          source: "rpc-fallback",
          rpcCalls,
          verified: true,
        };
      }

      return {
        look: { status: "pending", ...(slot !== undefined ? { slot } : {}), node },
        source: "rpc-fallback",
        rpcCalls,
        verified: false,
      };
    }
  } catch {
    // Fall through to getTransaction check when getSignatureStatuses fails.
  }

  // If signature status cache missed or failed, verify directly with getTransaction when a slot/tx was seen.
  if (knownSlot !== undefined || !rpcReachable) {
    try {
      rpcCalls += 1;
      const tx = await verifiedRpc<RpcTxEntry | null>("getTransaction", signature, {
        encoding: "json",
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      rpcReachable = true;

      if (tx && isPlainObject(tx)) {
        const slot = asPositiveSlot(tx.slot) ?? knownSlot;
        if (tx.bloodUnverified === true || tx.meta === null || !isPlainObject(tx.meta)) {
          return {
            look: { status: "pending", unverified: true, ...(slot !== undefined ? { slot } : {}), node },
            source: "rpc-fallback",
            rpcCalls,
            verified: false,
          };
        }

        if (hasExplicitError(tx.meta.err)) {
          const logs = extractLogs(tx.meta.logMessages);
          return {
            look: { status: "failed", error: why({ err: tx.meta.err, logs }), slot, node },
            source: "rpc-fallback",
            rpcCalls,
            verified: true,
          };
        }

        if (tx.meta.err === null) {
          return {
            look: { status: "done", slot, node },
            source: "rpc-fallback",
            rpcCalls,
            verified: true,
          };
        }
      }
    } catch {
      // Upstream RPC unreachable.
    }
  }

  if (rpcReachable) {
    return {
      look: {
        status: "pending",
        ...(knownSlot !== undefined ? { unverified: true, slot: knownSlot } : {}),
        node,
      },
      source: "rpc-fallback",
      rpcCalls,
      verified: false,
    };
  }

  return null;
}

/**
 * Resolves a transaction's verified execution status (`"pending"`, `"done"`, or `"failed"`).
 * Strict safety invariant: NEVER returns `"done"` when `err !== null`, `meta === null`,
 * `bloodUnverified === true`, or when the status comes from a non-executing tier (`blood-node` / `blood-state`)
 * without verified execution confirmation from an executing SVM or upstream Solana RPC.
 */
export async function GET(request: Request, { params }: RouteContext<"/api/tx/[signature]">) {
  if (isTooMuch(request, "tx", 180)) return refuse("Too much at once. Wait a minute.", 429);
  const { signature } = await params;
  if (!SIGNATURE.test(signature)) return refuse("This is no signature.", 400);

  const [node, svmBody] = await Promise.all([
    seenByNode(signature),
    readMarket(`/market/explorer/tx/${signature}`, 0),
  ]);

  const svm = inspectSvmTx(parseJsonSafe(svmBody), signature);

  // 1. Blood SVM explicitly verified execution success (err === null + verified/executed/meta proof).
  if (svm.kind === "verified_done") {
    return Response.json(
      { status: "done", slot: svm.slot, node } satisfies VerifiedLook,
      {
        headers: {
          "cache-control": "no-store",
          "X-Blood-Source": "blood-svm",
          "X-Blood-Rpc-Calls": "0",
          "X-Blood-Verified": "1",
        },
      },
    );
  }

  // 2. Blood SVM explicitly reported failure: cross-check only for richer error decoding if needed, NEVER return "done".
  if (svm.kind === "failed") {
    let errorMessage = why({ err: svm.err, logs: svm.logs });
    let source: BloodSource = "blood-svm";
    let rpcCalls = 0;

    if (errorMessage === "The chain refused it. Try again.") {
      const checked = await crossCheckVerifiedRpc(signature, node, svm.slot, 0);
      if (checked && checked.look.status === "failed" && checked.look.error) {
        errorMessage = checked.look.error;
        source = checked.source;
        rpcCalls = checked.rpcCalls;
      }
    }

    return Response.json(
      { status: "failed", error: errorMessage, slot: svm.slot, node } satisfies VerifiedLook,
      {
        headers: {
          "cache-control": "no-store",
          "X-Blood-Source": source,
          "X-Blood-Rpc-Calls": String(rpcCalls),
          "X-Blood-Verified": "1",
        },
      },
    );
  }

  // 3. Query 3-tier Blood Chain status next.
  const chainRes = await bloodGetSignatureStatuses([signature]).catch(() => null);
  const seen = chainRes?.value[0] ?? null;
  const chainSource = chainRes?.source ?? null;
  const chainRpcCalls = chainRes?.rpcCalls ?? 0;

  // 3a. Any reported failure across Blood Chain tiers -> immediately return "failed".
  const chainErr = extractStatusError(seen);
  if (chainErr !== null) {
    return Response.json(
      {
        status: "failed",
        error: why({ err: chainErr }),
        slot: asPositiveSlot(seen?.slot) ?? svm.slot ?? node?.slot,
        node,
      } satisfies VerifiedLook,
      {
        headers: {
          "cache-control": "no-store",
          "X-Blood-Source": chainSource ?? "blood-svm",
          "X-Blood-Rpc-Calls": String(chainRpcCalls),
          "X-Blood-Verified": "1",
        },
      },
    );
  }

  // 3b. Already verified directly by upstream executing RPC (`source === "rpc-fallback"`).
  if (seen && chainSource === "rpc-fallback" && !hasUnverifiedFlag(seen as unknown as Record<string, unknown>)) {
    const slot = asPositiveSlot(seen.slot) ?? svm.slot ?? node?.slot;
    const confirmed = seen.err === null && isConfirmedLevel(seen.confirmationStatus);
    return Response.json(
      { status: confirmed ? "done" : "pending", slot, node } satisfies VerifiedLook,
      {
        headers: {
          "cache-control": "no-store",
          "X-Blood-Source": "rpc-fallback",
          "X-Blood-Rpc-Calls": String(chainRpcCalls),
          "X-Blood-Verified": confirmed ? "1" : "0",
        },
      },
    );
  }

  // 3c. Blood SVM explicitly verified status in batch tier.
  if (seen && chainSource && !isUnverifiedBloodChainStatus(seen, chainSource)) {
    const slot = asPositiveSlot(seen.slot) ?? svm.slot ?? node?.slot;
    const confirmed = seen.err === null && isConfirmedLevel(seen.confirmationStatus);
    return Response.json(
      { status: confirmed ? "done" : "pending", slot, node } satisfies VerifiedLook,
      {
        headers: {
          "cache-control": "no-store",
          "X-Blood-Source": chainSource,
          "X-Blood-Rpc-Calls": String(chainRpcCalls),
          "X-Blood-Verified": confirmed ? "1" : "0",
        },
      },
    );
  }

  // 4. Unverified status (Blood Node, Blood State NVMe, bloodUnverified, meta: null, or missing):
  // ALWAYS cross-check execution verdict against verified upstream RPC before ever returning "done".
  const knownSlot = asPositiveSlot(seen?.slot) ?? svm.slot ?? node?.slot;
  const crossChecked = await crossCheckVerifiedRpc(signature, node, knownSlot, chainRpcCalls);
  if (crossChecked) {
    return Response.json(crossChecked.look, {
      headers: {
        "cache-control": "no-store",
        "X-Blood-Source": crossChecked.source,
        "X-Blood-Rpc-Calls": String(crossChecked.rpcCalls),
        "X-Blood-Verified": crossChecked.verified ? "1" : "0",
      },
    });
  }

  // 5. Verified RPC unreachable: if a Blood tier or node saw it, degrade safely to unverified "pending" — NEVER "done".
  if (seen || svm.kind === "unverified" || node) {
    const fallbackSource: BloodSource = chainSource ?? (svm.kind === "unverified" ? "blood-svm" : "blood-node");
    return Response.json(
      {
        status: "pending",
        unverified: true,
        ...(knownSlot !== undefined ? { slot: knownSlot } : {}),
        node,
      } satisfies VerifiedLook,
      {
        headers: {
          "cache-control": "no-store",
          "X-Blood-Source": fallbackSource,
          "X-Blood-Rpc-Calls": String(chainRpcCalls),
          "X-Blood-Verified": "0",
        },
      },
    );
  }

  return refuse("The chain does not answer right now.", 502);
}
