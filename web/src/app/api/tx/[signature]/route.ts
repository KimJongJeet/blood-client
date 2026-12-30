import { bloodGetSignatureStatuses, type BloodSignatureStatus } from "@/lib/blood-chain";
import type { BloodSource } from "@/lib/blood-rpc";
import { seenByNode } from "@/lib/courier";
import type { Look } from "@/lib/journey";
import { readMarket, readState } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { refuse } from "@/lib/rpc";
import { parseJsonSafe } from "@/lib/wallet-hybrid";
import { why } from "@/lib/why";

export const dynamic = "force-dynamic";

const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;

interface VerifiedLook extends Look {
  unverified?: boolean;
}

interface TierInspection {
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
  if (obj.execVerified === false || obj.exec_verified === false) return true;
  if (obj.verified === false || obj.executed === false) return true;
  if ("meta" in obj && obj.meta === null) return true;
  if (isPlainObject(obj.error) && obj.error.code === -32016) return true;
  return false;
}

/**
 * Strictly inspects Blood SVM `/market/explorer/tx/<sig>` JSON.
 * - Immediately classifies any `ok: false` or non-null `err` / `meta.err` as `"failed"`.
 * - Classifies `execVerified: false`, `meta: null`, `bloodUnverified: true`, `verified: false`,
 *   `executed: false`, or any response lacking explicit execution confirmation as `"unverified"`.
 */
function inspectSvmTx(raw: unknown, expectedSignature: string): TierInspection {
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
    inner.execVerified === true ||
    raw.execVerified === true ||
    inner.exec_verified === true ||
    raw.exec_verified === true ||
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

/**
 * Strictly inspects Blood State `/state/tx/<sig>` JSON.
 * - Returns `"unverified"` whenever `execVerified === false`, `meta === null`, or error `-32016`.
 * - Only returns `"verified_done"` when `execVerified === true` (or verified non-null `meta` with `err === null`).
 */
function inspectStateTx(raw: unknown, expectedSignature: string): TierInspection {
  if (!isPlainObject(raw)) return { kind: "none" };
  if (raw.found === false) return { kind: "none" };

  if (isPlainObject(raw.error) && raw.error.code === -32016) {
    return { kind: "unverified", slot: asPositiveSlot(raw.slot) };
  }

  const rawSig = raw.signature ?? raw.sig;
  if (rawSig !== undefined) {
    if (typeof rawSig !== "string" || rawSig !== expectedSignature) return { kind: "none" };
  }

  const slot = asPositiveSlot(raw.slot);
  const metaObj = isPlainObject(raw.meta) ? raw.meta : null;
  const logs = extractLogs(metaObj?.logMessages ?? raw.logs);
  const rawErr = hasExplicitError(raw.err)
    ? raw.err
    : metaObj && hasExplicitError(metaObj.err)
      ? metaObj.err
      : null;

  if (hasUnverifiedFlag(raw)) {
    return { kind: "unverified", slot };
  }

  const explicitlyVerified =
    raw.execVerified === true ||
    raw.exec_verified === true ||
    metaObj !== null;

  if (!explicitlyVerified) {
    return slot !== undefined || raw.found === true ? { kind: "unverified", slot } : { kind: "none" };
  }

  if (rawErr !== null || raw.ok === false || raw.ok === 0) {
    return { kind: "failed", slot, err: rawErr ?? { Custom: 0 }, logs };
  }

  if (raw.ok === true || raw.ok === 1 || (metaObj !== null && metaObj.err === null)) {
    return { kind: "verified_done", slot };
  }

  return { kind: "unverified", slot };
}

function isUnverifiedBloodChainStatus(
  seen: BloodSignatureStatus | null,
  source: BloodSource,
): boolean {
  if (!seen) return true;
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
  if (source === "blood-svm") {
    const metaObj = isPlainObject(rawRecord.meta) ? rawRecord.meta : null;
    const explicitlyExecuted =
      rawRecord.execVerified === true ||
      rawRecord.exec_verified === true ||
      rawRecord.executed === true ||
      rawRecord.verified === true ||
      (metaObj !== null && metaObj.err === null);
    if (!explicitlyExecuted) return true;
  }
  return false;
}

/**
 * Resolves a transaction's verified execution status (`"done"`, `"failed"`, `"unknown"`, or `"pending"`).
 * Queries strictly our own Blood Node, Blood SVM, and Blood State — ZERO external RPC or Helius fallbacks.
 * Strict safety invariant: NEVER returns `"done"` when `execVerified === false`, `err !== null`,
 * `meta === null`, `-32016`, or when only non-executing shred/NVMe storage observed the signature.
 */
export async function GET(request: Request, { params }: RouteContext<"/api/tx/[signature]">) {
  if (isTooMuch(request, "tx", 180)) return refuse("Too much at once. Wait a minute.", 429);
  const { signature } = await params;
  if (!SIGNATURE.test(signature)) return refuse("This is no signature.", 400);

  const [node, svmBody, stateBody] = await Promise.all([
    seenByNode(signature),
    readMarket(`/market/explorer/tx/${signature}`, 0),
    readState(`/state/tx/${signature}`, 0),
  ]);

  const svm = inspectSvmTx(parseJsonSafe(svmBody), signature);
  const state = inspectStateTx(parseJsonSafe(stateBody), signature);

  // 1. Blood SVM or Blood State explicitly verified execution success.
  if (svm.kind === "verified_done") {
    return Response.json(
      { status: "done", slot: svm.slot ?? state.slot ?? node?.slot, node } satisfies VerifiedLook,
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

  if (state.kind === "verified_done") {
    return Response.json(
      { status: "done", slot: state.slot ?? svm.slot ?? node?.slot, node } satisfies VerifiedLook,
      {
        headers: {
          "cache-control": "no-store",
          "X-Blood-Source": "blood-state",
          "X-Blood-Rpc-Calls": "0",
          "X-Blood-Verified": "1",
        },
      },
    );
  }

  // 2. Blood SVM or Blood State explicitly reported execution failure.
  if (svm.kind === "failed") {
    return Response.json(
      {
        status: "failed",
        error: why({ err: svm.err, logs: svm.logs }),
        slot: svm.slot ?? state.slot ?? node?.slot,
        node,
      } satisfies VerifiedLook,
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

  if (state.kind === "failed") {
    return Response.json(
      {
        status: "failed",
        error: why({ err: state.err, logs: state.logs }),
        slot: state.slot ?? svm.slot ?? node?.slot,
        node,
      } satisfies VerifiedLook,
      {
        headers: {
          "cache-control": "no-store",
          "X-Blood-Source": "blood-state",
          "X-Blood-Rpc-Calls": "0",
          "X-Blood-Verified": "1",
        },
      },
    );
  }

  // 3. Query Blood Chain batch status (our own Blood RPC / Blood Node / Blood State only).
  const chainRes = await bloodGetSignatureStatuses([signature]).catch(() => null);
  const seen = chainRes?.value[0] ?? null;
  const chainSource = chainRes?.source ?? null;

  const chainErr = extractStatusError(seen);
  if (chainErr !== null) {
    return Response.json(
      {
        status: "failed",
        error: why({ err: chainErr }),
        slot: asPositiveSlot(seen?.slot) ?? svm.slot ?? state.slot ?? node?.slot,
        node,
      } satisfies VerifiedLook,
      {
        headers: {
          "cache-control": "no-store",
          "X-Blood-Source": chainSource ?? "blood-svm",
          "X-Blood-Rpc-Calls": "0",
          "X-Blood-Verified": "1",
        },
      },
    );
  }

  if (seen && chainSource && !isUnverifiedBloodChainStatus(seen, chainSource)) {
    const slot = asPositiveSlot(seen.slot) ?? svm.slot ?? state.slot ?? node?.slot;
    const confirmed = seen.err === null && isConfirmedLevel(seen.confirmationStatus);
    return Response.json(
      { status: confirmed ? "done" : "unknown", ...(confirmed ? {} : { unverified: true }), slot, node } satisfies VerifiedLook,
      {
        headers: {
          "cache-control": "no-store",
          "X-Blood-Source": chainSource,
          "X-Blood-Rpc-Calls": "0",
          "X-Blood-Verified": confirmed ? "1" : "0",
        },
      },
    );
  }

  // 4. Seen by Blood Node, Blood SVM, or Blood State without verified execution (e.g. execVerified: false / meta: null / -32016):
  // Return honest `"unknown"` with `unverified: true` — NEVER `"done"`, NEVER calling external RPCs.
  const knownSlot = asPositiveSlot(seen?.slot) ?? svm.slot ?? state.slot ?? node?.slot;
  if (seen || svm.kind === "unverified" || state.kind === "unverified" || node) {
    const fallbackSource: BloodSource =
      chainSource ??
      (svm.kind === "unverified"
        ? "blood-svm"
        : state.kind === "unverified"
          ? "blood-state"
          : "blood-node");
    return Response.json(
      {
        status: "unknown",
        unverified: true,
        ...(knownSlot !== undefined ? { slot: knownSlot } : {}),
        node,
      } satisfies VerifiedLook,
      {
        headers: {
          "cache-control": "no-store",
          "X-Blood-Source": fallbackSource,
          "X-Blood-Rpc-Calls": "0",
          "X-Blood-Verified": "0",
        },
      },
    );
  }

  // 5. Blood services answered cleanly and have not seen this signature yet.
  if (svmBody !== undefined || stateBody !== null || chainRes !== null) {
    return Response.json(
      { status: "pending", node } satisfies VerifiedLook,
      {
        headers: {
          "cache-control": "no-store",
          "X-Blood-Source": "blood-node",
          "X-Blood-Rpc-Calls": "0",
          "X-Blood-Verified": "0",
        },
      },
    );
  }

  return refuse("Blood Node does not answer right now.", 502);
}
