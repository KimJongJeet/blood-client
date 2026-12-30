import { VersionedTransaction } from "@solana/web3.js";
import { base58 } from "@/lib/base58";
import {
  encodeSeedBatch,
  parseNodeLiveInfo,
  parseSvmAccount,
  parseSvmSimulate,
  type SeedAccountItem,
  toRpcAccountValue,
} from "@/lib/blood-rpc";
import { giveToNode } from "@/lib/courier";
import { JITO_ERR_INVALID_PARAMS, jitoSendTransaction } from "@/lib/jito";
import type { Given } from "@/lib/journey";
import { postMarket, postState, readNode } from "@/lib/node";
import { isLarge, V0_BYTES, V1_BYTES } from "@/lib/pad/message";
import { isTooMuch } from "@/lib/pace";
import { refuse, rpc, RpcError } from "@/lib/rpc";
import { isAllowedSendPrograms } from "@/lib/send-policy";
import { why } from "@/lib/why";

export const preferredRegion = ["fra1", "cdg1", "lhr1"];

/** What one visitor may send in a minute through our node, and in all. Our node tries nothing out, so junk would take places. */
const NODE_MOST = 10;
const ALL_MOST = 60;
/** Hard wall-clock budget for optional 0-RPC local sBPF pre-flight dry-run. */
const DRY_RUN_BUDGET_MS = 2_500;
const JITO_UUID = (process.env.JITO_UUID ?? "").trim();
const JITO_RELAY_TIMEOUT_MS = 4_000;
const JITO_REJECTED_ERROR =
  "Jito MEV Shield could not accept this bundle right now. Try again or raise the Jito tip.";

type DryRunHeader = "passed" | "skipped" | "failed";
type SendSource = "blood-quic" | "blood-jito" | "blood-svm" | "rpc-fallback";

type DryRunOutcome =
  | { status: "passed" }
  | { status: "skipped" }
  | { status: "failed"; err: unknown; logs: string[]; source: "blood-svm"; rpcCalls: 0 };

function parseJsonSafe(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUnverifiedDryRunPayload(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  if (raw.bloodUnverified === true || raw.unverified === true) return true;
  if (raw.verified === false || raw.executed === false) return true;
  if ("meta" in raw && raw.meta === null) return true;
  return false;
}

function asNonNegInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const n = Math.trunc(value);
  return n >= 0 && Number.isSafeInteger(n) ? n : null;
}

/** Routes Jito JSON-RPC calls through Amsterdam Blood State first (x-send-key attached by postState). */
async function relayStateJito(
  path: string,
  body: string,
  timeoutMs = JITO_RELAY_TIMEOUT_MS,
): Promise<unknown> {
  return parseJsonSafe(await postState(path, body, timeoutMs));
}

function isJitoRateLimit(code: number, message: string): boolean {
  if (code === -32097 || code === -32429 || code === -32005 || code === 429) return true;
  return /rate[\s_-]*limit|too many requests|congested|back[\s_-]*off|throttl/i.test(message);
}

/**
 * Runs a strictly 0-RPC local Blood SVM sBPF simulation (with optional Level 3 Blood State NVMe
 * cold-account hydration and 1 local retry) inside a strict latency budget. Never calls external RPC
 * and never rejects when the local VM is unavailable or unsure.
 */
async function runZeroRpcDryRun(bytes: Uint8Array, budgetMs = DRY_RUN_BUDGET_MS): Promise<DryRunOutcome> {
  const deadline = Date.now() + budgetMs;
  const remainingMs = () => deadline - Date.now();

  try {
    if (remainingMs() <= 50) return { status: "skipped" };

    let rawSim = parseJsonSafe(await postMarket("/market/rpc/simulate", bytes, Math.min(remainingMs(), 1_400)));
    let svmSim = parseSvmSimulate(rawSim);

    if (svmSim && !svmSim.sure) {
      const neededKeys = Array.from(new Set([...svmSim.missing, ...svmSim.stale]));
      if (neededKeys.length > 0 && neededKeys.length <= 100 && remainingMs() > 250) {
        const stateRaw = parseJsonSafe(
          await postState("/state/accounts", neededKeys.join("\n"), Math.min(remainingMs(), 900)),
        );
        if (
          isPlainObject(stateRaw) &&
          Array.isArray(stateRaw.accounts) &&
          stateRaw.accounts.length === neededKeys.length
        ) {
          const batchSlot = asNonNegInt(stateRaw.slot) ?? 0;
          const seedItems: SeedAccountItem[] = [];
          let allSure = true;
          for (let i = 0; i < neededKeys.length; i++) {
            const acc = parseSvmAccount(stateRaw.accounts[i], batchSlot);
            if (!acc || !acc.known || !acc.sure || acc.stale) {
              allSure = false;
              break;
            }
            seedItems.push({
              address: neededKeys[i],
              account: acc.account ? toRpcAccountValue(acc.account) : null,
            });
          }

          if (allSure && seedItems.length === neededKeys.length && remainingMs() > 200) {
            const seedSlot =
              batchSlot > 0
                ? batchSlot
                : svmSim.slot > 0
                  ? svmSim.slot
                  : (parseNodeLiveInfo(parseJsonSafe(await readNode("/live", 1)))?.slot ?? 0);
            const seedPayload = encodeSeedBatch(seedSlot, seedItems);
            if (seedPayload.byteLength > 10 && remainingMs() > 200) {
              const seedRes = parseJsonSafe(
                await postMarket("/market/rpc/seed", seedPayload, Math.min(remainingMs(), 700)),
              );
              if (
                seedRes !== null &&
                (!isPlainObject(seedRes) || seedRes.ok !== false) &&
                remainingMs() > 150
              ) {
                const retriedRaw = parseJsonSafe(
                  await postMarket("/market/rpc/simulate", bytes, Math.min(remainingMs(), 1_000)),
                );
                const retried = parseSvmSimulate(retriedRaw);
                if (retried) {
                  rawSim = retriedRaw;
                  svmSim = retried;
                }
              }
            }
          }
        }
      }
    }

    if (!svmSim || !svmSim.sure) return { status: "skipped" };
    if (svmSim.err !== null && svmSim.err !== undefined) {
      return {
        status: "failed",
        err: svmSim.err,
        logs: svmSim.logs,
        source: "blood-svm",
        rpcCalls: 0,
      };
    }
    if (isUnverifiedDryRunPayload(rawSim)) {
      return { status: "skipped" };
    }
    return { status: "passed" };
  } catch {
    return { status: "skipped" };
  }
}

const given = (
  answer: Given,
  source: Exclude<SendSource, "blood-svm">,
  rpcCalls: 0 | 1,
  dryRun: Exclude<DryRunHeader, "failed">,
) =>
  Response.json(answer, {
    headers: {
      "cache-control": "no-store",
      "X-Blood-Source": source,
      "X-Blood-Rpc-Calls": String(rpcCalls),
      "X-Blood-Dry-Run": dryRun,
    },
  });

const refuseWithHeaders = (
  error: string,
  status: number,
  source: SendSource,
  rpcCalls: 0 | 1,
  dryRun: DryRunHeader,
) =>
  Response.json(
    { error },
    {
      status,
      headers: {
        "cache-control": "no-store",
        "X-Blood-Source": source,
        "X-Blood-Rpc-Calls": String(rpcCalls),
        "X-Blood-Dry-Run": dryRun,
      },
    },
  );

/**
 * Sends a signed transaction: optionally pre-checked via 0-RPC local Blood SVM dry-run, then routed privately
 * through Jito MEV Shield (`jito: true`, never leaking to public mempool), or through Blood Node QUIC with
 * RPC fallback. Only allowed swap and transfer transactions are passed on, with per-visitor rate limits.
 */
export async function POST(request: Request) {
  if (isTooMuch(request, "send", ALL_MOST)) return refuse("Too much at once. Wait a minute.", 429);
  const body = (await request.json().catch(() => null)) as {
    transaction?: unknown;
    again?: unknown;
    jito?: unknown;
    dryRun?: unknown;
  } | null;
  const text = typeof body?.transaction === "string" && body.transaction.length <= V1_BYTES * 1.4 ? body.transaction : "";
  const again = body?.again === true;
  const useJito = body?.jito === true;
  const useDryRun = body?.dryRun === true;
  const bytes = Buffer.from(text, "base64");
  if (!bytes.length || bytes.length > (isLarge(bytes) ? V1_BYTES : V0_BYTES)) return refuse("This transaction is too large.", 400);
  let programs: string[];
  let signature: string;
  try {
    const { message, signatures } = VersionedTransaction.deserialize(bytes);
    if (!signatures.length || signatures[0].every((byte) => byte === 0)) {
      return refuse("This transaction is not signed.", 400);
    }
    programs = message.compiledInstructions.map((one) => message.staticAccountKeys[one.programIdIndex]?.toBase58() ?? "");
    signature = base58(signatures[0]);
  } catch {
    return refuse("This is no transaction.", 400);
  }
  if (!isAllowedSendPrograms(programs)) return refuse("This transaction is not allowed.", 400);

  // Step A: Optional 0-RPC local Blood SVM pre-flight dry-run (first attempt only).
  let dryRunHeader: Exclude<DryRunHeader, "failed"> = "skipped";
  if (useDryRun && !again) {
    const sim = await runZeroRpcDryRun(bytes, DRY_RUN_BUDGET_MS);
    if (sim.status === "failed") {
      return refuseWithHeaders(
        why({ err: sim.err, logs: sim.logs }, programs),
        422,
        sim.source,
        sim.rpcCalls,
        "failed",
      );
    }
    if (sim.status === "passed") dryRunHeader = "passed";
  }
  const dryRunField = again ? {} : { dryRunPassed: dryRunHeader === "passed" };

  // Step B: MEV Shield private landing via Amsterdam Native Jito Relay (`bundleOnly: true`).
  // Never fall back to Blood QUIC or public RPC when `useJito` is requested.
  if (useJito) {
    try {
      const jitoRes = await jitoSendTransaction(text, "base64", {
        bundleOnly: true,
        uuid: JITO_UUID || undefined,
        relay: relayStateJito,
        timeoutMs: JITO_RELAY_TIMEOUT_MS,
      });
      if (jitoRes.ok) {
        return given(
          {
            signature,
            by: "jito",
            ...(jitoRes.bundleId ? { bundleId: jitoRes.bundleId } : {}),
            ...dryRunField,
          },
          "blood-jito",
          0,
          dryRunHeader,
        );
      }
      // What Jito says no to, nobody has, unless it is there already. If it says nothing it may have it, and the page goes on
      // looking for it.
      const refused = jitoRes.code === JITO_ERR_INVALID_PARAMS && !/already/i.test(jitoRes.message);
      return refuseWithHeaders(
        JITO_REJECTED_ERROR,
        isJitoRateLimit(jitoRes.code, jitoRes.message) ? 429 : refused ? 422 : 502,
        "blood-jito",
        0,
        dryRunHeader,
      );
    } catch {
      return refuseWithHeaders(JITO_REJECTED_ERROR, 502, "blood-jito", 0, dryRunHeader);
    }
  }

  // Step C: Standard Blood Node QUIC courier -> RPC fallback.
  const taken = !again && !isTooMuch(request, "node", NODE_MOST) && (await giveToNode(bytes));
  if (taken) return given({ signature, by: "node", ...dryRunField }, "blood-quic", 0, dryRunHeader);
  try {
    await rpc<string>("sendTransaction", text, { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 5 });
    return given({ signature, by: "rpc", ...dryRunField }, "rpc-fallback", 1, dryRunHeader);
  } catch (error) {
    if (!(error instanceof RpcError)) {
      return refuseWithHeaders("The chain does not answer right now.", 502, "rpc-fallback", 1, dryRunHeader);
    }
    const data = error.data ?? { message: error.message };
    // It is in a block already. Nobody but our node had it, so our node brought it there.
    if (/AlreadyProcessed|already been processed/i.test(JSON.stringify([data, error.message]))) {
      return given({ signature, by: "node", ...dryRunField }, "rpc-fallback", 1, dryRunHeader);
    }
    const doubt = why(data, programs);
    // Our node still has it, or may have it, so it may land yet: this is no refusal.
    return again || taken === null
      ? given({ signature, by: "node", doubt }, "rpc-fallback", 1, dryRunHeader)
      : refuseWithHeaders(doubt, 422, "rpc-fallback", 1, dryRunHeader);
  }
}
