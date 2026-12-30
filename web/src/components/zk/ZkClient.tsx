"use client";

import { motion } from "motion/react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Figures } from "@/components/Figures";
import { Panorama } from "@/components/Panorama";
import { Pixels } from "@/components/Pixels";
import { DROP } from "@/lib/art";
import { atNode } from "@/lib/door";
import { Forest, STANDS } from "@/lib/forest";
import { count, short } from "@/lib/format";

// --- PURE_TESTABLE_BEGIN ---

export const ZK_STATUS_API_URL = "https://rpc.bloodclient.app/v1/zk/status";
export const ZK_RPC_ENDPOINT = "https://rpc.bloodclient.app";
export const ZK_LIVE_FALLBACK_URL = "https://rpc.bloodclient.app/v1/live";
export const LIGHT_SYSTEM_PROGRAM_ID = "SySTEM1eSU2p4BGQfQpimFEWWSC1XDFeun3Nqzz3rT7";
export const LIGHT_COMPRESSED_TOKEN_PROGRAM_ID = "cTokenmWW8bLPjZEBAUgYy3zKxQZW6VKi7bqNFEVv3m";
export const GROTH16_COMPRESSED_PROOF_BYTES = 128;
export const GROTH16_UNCOMPRESSED_PROOF_BYTES = 256;

export type ZkLookupMethod = "getCompressedAccount" | "getCompressedAccountProof";

export interface PoseidonTreeAudit {
  tree: string;
  label: string;
  treeVersion: "v1" | "v2" | null;
  kind: "StateV1" | "AddressV1" | "StateV2" | "AddressV2";
  height: number | null;
  canopyDepth: number | null;
  seq: number | null;
  leaves: number | null;
  presentInStateDb: boolean;
  rootSource: string | null;
  computedRoot: string | null;
  onchainRoot: string | null;
  onchainRootHex: string | null;
  rootMatch: boolean | null;
}

export interface CompressedTxItem {
  slot: number;
  signature: string;
  operation: string;
  inputs: number;
  outputs: number;
  groth16Bytes: number | null;
  verifyUs: number | null;
  tree: string;
  verified: boolean;
}

export interface ZkStatusSnapshot {
  source: "zk-status" | "live-fallback";
  slot: number;
  indexedSlot: number;
  externalPhotonCalls: number;
  externalHeliusCalls: number;
  groth16ProofBytes: number;
  groth16VerifiedTotal: number;
  groth16ValidCount: number;
  groth16MedianVerifyUs: number | null;
  totalCompressedTxs: number;
  poseidonHashesTotal: number;
  compressedAccountsIndexed: number;
  allRootsMatch: boolean;
  trees: PoseidonTreeAudit[];
  recentTxs: CompressedTxItem[];
}

export interface ZkLookupParsedResult {
  ok: boolean;
  method: ZkLookupMethod;
  latencyMs: number;
  sourceHeader: string | null;
  rpcCallsHeader: string | null;
  error: string | null;
  hash: string | null;
  address: string | null;
  owner: string | null;
  lamports: number | null;
  tree: string | null;
  leafIndex: number | null;
  rootSeq: number | null;
  root: string | null;
  proofSiblings: string[];
  rawJson: string;
}

function asObj(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asFiniteNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function asPosInt(v: unknown): number | null {
  const n = asFiniteNum(v);
  return n !== null && n > 0 ? Math.floor(n) : null;
}

function asNonNegInt(v: unknown): number | null {
  const n = asFiniteNum(v);
  return n !== null && n >= 0 ? Math.floor(n) : null;
}

function asStr(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function formatTreeLabel(
  explicitLabel: string | null,
  rawName: string | null,
  kind: PoseidonTreeAudit["kind"],
  idx: number,
): string {
  if (explicitLabel) return explicitLabel;
  if (rawName) {
    const key = rawName.toLowerCase();
    if (key === "v1_state_tree_1") return "Light V1 State Tree #1";
    if (key === "v1_state_tree_2") return "Light V1 State Tree #2";
    if (key === "v1_address_tree_1") return "Light V1 Address Tree #1";
    if (key === "v2_address_tree_1") return "Light V2 Batched Address Tree";
    if (key === "v2_state_tree_1") return "Light V2 Batched State Tree";
    return rawName;
  }
  return `Light ${kind} #${idx + 1}`;
}

/**
 * Evaluates independent Poseidon tree parity (`computed_root == onchain_root`).
 * Never reports a match unless `computedRoot` is genuinely non-null and independently computed.
 */
export function evaluateTreeRootParity(trees: readonly PoseidonTreeAudit[]): {
  matchedCount: number;
  auditedCount: number;
  onchainCount: number;
  totalCount: number;
  allMatch: boolean;
} {
  const totalCount = trees.length;
  let matchedCount = 0;
  let auditedCount = 0;
  let onchainCount = 0;
  for (const t of trees) {
    const hasOnchain = t.onchainRoot !== null && t.onchainRoot !== "—";
    const hasComputed = t.computedRoot !== null && t.computedRoot !== "—";
    if (hasOnchain) {
      onchainCount += 1;
    }
    if (hasComputed) {
      auditedCount += 1;
      if (hasOnchain && t.rootMatch === true && t.computedRoot === t.onchainRoot) {
        matchedCount += 1;
      }
    }
  }
  return {
    matchedCount,
    auditedCount,
    onchainCount,
    totalCount,
    allMatch: totalCount > 0 && auditedCount === totalCount && matchedCount === totalCount,
  };
}

/**
 * Normalizes `/v1/zk/status` JSON payloads strictly from live API data.
 * Never copies `onchainRoot` into `computedRoot` and never fabricates matches,
 * tree counters, or synthetic Groth16 timings.
 */
export function normalizeZkStatus(zkRaw: unknown, liveRaw: unknown): ZkStatusSnapshot {
  const zk = asObj(zkRaw);
  const cryptoObj = asObj(zk?.crypto);
  const metricsObj = asObj(zk?.metrics);
  const live = asObj(liveRaw);

  const liveSlot = asPosInt(live?.slot) ?? 0;
  const isNative =
    zk !== null &&
    (zk.ok === true ||
      asPosInt(zk.slot ?? zk.indexed_slot ?? zk.indexedSlot) !== null ||
      Array.isArray(zk.trees ?? zk.state_trees ?? zk.stateTrees) ||
      Array.isArray(zk.recentTransactions ?? zk.recent_txs ?? zk.recentTxs ?? zk.transactions));

  const slot = asPosInt(zk?.slot) ?? liveSlot;
  const indexedSlot =
    asPosInt(metricsObj?.lastCompressedSlot ?? zk?.indexed_slot ?? zk?.indexedSlot) ??
    (isNative ? slot : 0);

  const rawTrees =
    (Array.isArray(zk?.trees) && zk.trees) ||
    (Array.isArray(zk?.state_trees) && zk.state_trees) ||
    (Array.isArray(zk?.stateTrees) && zk.stateTrees) ||
    null;

  const trees: PoseidonTreeAudit[] = rawTrees
    ? rawTrees
        .map((item, idx) => {
          const rec = asObj(item);
          if (!rec) return null;
          const tree = asStr(rec.tree ?? rec.pubkey ?? rec.address);
          if (!tree) return null;

          const onchainRoot = asStr(rec.onchainRoot ?? rec.onchain_root ?? rec.root);
          const onchainRootHex = asStr(
            rec.onchainRootHex ?? rec.onchain_root_hex ?? rec.rootHex ?? rec.root_hex,
          );
          // Strictly read independently computed root — NEVER copy onchainRoot into computedRoot.
          const computedRoot = asStr(rec.computedRoot ?? rec.computed_root);

          const kindRaw = (asStr(rec.kind ?? rec.type) ?? "state").toLowerCase();
          const versionRaw = asStr(rec.treeVersion ?? rec.tree_version)?.toLowerCase() ?? null;
          const treeVersion: PoseidonTreeAudit["treeVersion"] =
            versionRaw === "v1" || versionRaw === "v2"
              ? versionRaw
              : kindRaw.includes("v1")
                ? "v1"
                : kindRaw.includes("v2")
                  ? "v2"
                  : null;

          const isAddress = kindRaw.includes("addr");
          const kind: PoseidonTreeAudit["kind"] = isAddress
            ? treeVersion === "v1"
              ? "AddressV1"
              : "AddressV2"
            : treeVersion === "v1"
              ? "StateV1"
              : "StateV2";

          const hasIndependentComparison = computedRoot !== null && onchainRoot !== null;
          const explicitMatch =
            typeof rec.rootMatches === "boolean"
              ? rec.rootMatches
              : typeof rec.root_matches === "boolean"
                ? rec.root_matches
                : typeof rec.rootMatch === "boolean"
                  ? rec.rootMatch
                  : typeof rec.root_match === "boolean"
                    ? rec.root_match
                    : null;
          const rootMatch: boolean | null = hasIndependentComparison
            ? (explicitMatch ?? true) && computedRoot === onchainRoot
            : null;

          const presentInStateDb =
            typeof rec.presentInStateDb === "boolean"
              ? rec.presentInStateDb
              : typeof rec.present_in_state_db === "boolean"
                ? rec.present_in_state_db
                : onchainRoot !== null;

          return {
            tree,
            label: formatTreeLabel(asStr(rec.label), asStr(rec.name), kind, idx),
            treeVersion,
            kind,
            height: asPosInt(rec.height ?? rec.depth),
            canopyDepth: asNonNegInt(rec.canopyDepth ?? rec.canopy_depth),
            seq: asNonNegInt(rec.seq ?? rec.root_seq ?? rec.rootSeq ?? rec.sequence_number),
            leaves: asNonNegInt(
              rec.leafCount ?? rec.leaf_count ?? rec.leaves ?? rec.nextIndex ?? rec.next_index,
            ),
            presentInStateDb,
            rootSource: asStr(rec.rootSource ?? rec.root_source),
            computedRoot,
            onchainRoot,
            onchainRootHex,
            rootMatch,
          };
        })
        .filter((x): x is PoseidonTreeAudit => x !== null)
    : [];

  const rawTxs =
    (Array.isArray(zk?.recentTransactions) && zk.recentTransactions) ||
    (Array.isArray(zk?.recent_txs) && zk.recent_txs) ||
    (Array.isArray(zk?.recentTxs) && zk.recentTxs) ||
    (Array.isArray(zk?.transactions) && zk.transactions) ||
    (Array.isArray(zk?.feed) && zk.feed) ||
    [];

  const recentTxs: CompressedTxItem[] = rawTxs
    .map((item) => {
      const rec = asObj(item);
      if (!rec) return null;
      const signature = asStr(rec.signature ?? rec.sig);
      if (!signature) return null;
      const treeList = Array.isArray(rec.treeAccounts) ? rec.treeAccounts : [];
      const firstTree = treeList.length > 0 ? asStr(treeList[0]) : null;
      const rawVerifyUs = asFiniteNum(rec.verify_us ?? rec.verifyUs);
      return {
        slot: asPosInt(rec.slot) ?? indexedSlot,
        signature,
        operation: asStr(rec.operation ?? rec.kind ?? rec.instruction) ?? "CompressedInvoke",
        inputs:
          asNonNegInt(rec.inputs ?? rec.input_count ?? rec.inputCount ?? rec.instructionCount) ?? 0,
        outputs:
          asNonNegInt(rec.outputs ?? rec.output_count ?? rec.outputCount ?? rec.accountsCount) ?? 0,
        groth16Bytes: asPosInt(rec.groth16_bytes ?? rec.groth16Bytes),
        verifyUs: rawVerifyUs !== null && rawVerifyUs > 0 ? Math.round(rawVerifyUs) : null,
        tree: firstTree ?? asStr(rec.tree ?? rec.state_tree ?? rec.stateTree) ?? "—",
        verified: rec.verified !== false,
      };
    })
    .filter((x): x is CompressedTxItem => x !== null)
    .slice(0, 20);

  const parity = evaluateTreeRootParity(trees);
  const rawMedianVerifyUs = asFiniteNum(zk?.groth16_median_verify_us ?? zk?.groth16MedianVerifyUs);

  return {
    source: isNative ? "zk-status" : "live-fallback",
    slot,
    indexedSlot,
    externalPhotonCalls: asNonNegInt(zk?.external_photon_calls ?? zk?.externalPhotonCalls) ?? 0,
    externalHeliusCalls: asNonNegInt(zk?.external_helius_calls ?? zk?.externalHeliusCalls) ?? 0,
    groth16ProofBytes:
      asPosInt(zk?.groth16_proof_bytes ?? zk?.groth16ProofBytes) ?? GROTH16_COMPRESSED_PROOF_BYTES,
    groth16VerifiedTotal:
      asNonNegInt(
        cryptoObj?.groth16Verifications ??
          zk?.groth16_verified_total ??
          zk?.groth16VerifiedTotal ??
          zk?.proofs_verified,
      ) ?? 0,
    groth16ValidCount:
      asNonNegInt(cryptoObj?.groth16ValidCount ?? zk?.groth16_valid_count ?? zk?.groth16ValidCount) ??
      0,
    groth16MedianVerifyUs:
      rawMedianVerifyUs !== null && rawMedianVerifyUs > 0 ? Math.round(rawMedianVerifyUs) : null,
    totalCompressedTxs:
      asNonNegInt(metricsObj?.totalCompressedTxs ?? zk?.total_compressed_txs ?? zk?.totalCompressedTxs) ??
      0,
    poseidonHashesTotal: asNonNegInt(zk?.poseidon_hashes_total ?? zk?.poseidonHashesTotal) ?? 0,
    compressedAccountsIndexed:
      asNonNegInt(
        metricsObj?.indexedCompressedAccounts ??
          zk?.compressed_accounts_indexed ??
          zk?.compressedAccountsIndexed ??
          zk?.accounts_indexed,
      ) ?? 0,
    allRootsMatch: parity.allMatch,
    trees,
    recentTxs,
  };
}

/**
 * Builds the exact Light Protocol / Photon-compatible JSON-RPC 2.0 request served natively by
 * Blood RPC (`getCompressedAccount` or `getCompressedAccountProof`) with zero Photon or Helius.
 */
export function buildCompressedLookupRpcPayload(
  method: ZkLookupMethod,
  rawQuery: string,
): { ok: true; body: Record<string, unknown>; paramKey: "hash" | "address"; value: string } | { ok: false; reason: string } {
  const value = rawQuery.trim();
  if (!value) {
    return { ok: false, reason: "Enter a Base58 or 64-char hex compressed account hash or address." };
  }
  const isHex32 = /^(?:0x)?[0-9a-fA-F]{64}$/.test(value);
  const isBase58Key = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
  if (!isHex32 && !isBase58Key) {
    return {
      ok: false,
      reason: "Invalid identifier: expected a 32-byte Base58 string or 64-character hex digest.",
    };
  }
  const paramKey: "hash" | "address" =
    method === "getCompressedAccountProof" || isHex32 ? "hash" : "address";

  return {
    ok: true,
    paramKey,
    value,
    body: {
      jsonrpc: "2.0",
      id: 1,
      method,
      params: [{ [paramKey]: value }],
    },
  };
}

/**
 * Parses a JSON-RPC 2.0 response from `getCompressedAccount` or `getCompressedAccountProof`.
 */
export function parseCompressedLookupResponse(
  raw: unknown,
  method: ZkLookupMethod,
  latencyMs: number,
  sourceHeader: string | null,
  rpcCallsHeader: string | null,
): ZkLookupParsedResult {
  const obj = asObj(raw);
  const rawJson = JSON.stringify(raw ?? {}, null, 2);

  if (!obj) {
    return {
      ok: false,
      method,
      latencyMs,
      sourceHeader,
      rpcCallsHeader,
      error: "Non-JSON response from RPC endpoint",
      hash: null,
      address: null,
      owner: null,
      lamports: null,
      tree: null,
      leafIndex: null,
      rootSeq: null,
      root: null,
      proofSiblings: [],
      rawJson,
    };
  }

  const rpcErr = asObj(obj.error);
  if (rpcErr) {
    return {
      ok: false,
      method,
      latencyMs,
      sourceHeader,
      rpcCallsHeader,
      error: asStr(rpcErr.message) ?? "JSON-RPC error",
      hash: null,
      address: null,
      owner: null,
      lamports: null,
      tree: null,
      leafIndex: null,
      rootSeq: null,
      root: null,
      proofSiblings: [],
      rawJson,
    };
  }

  const result = asObj(obj.result);
  const value = asObj(result?.value) ?? result;
  if (!value) {
    return {
      ok: true,
      method,
      latencyMs,
      sourceHeader,
      rpcCallsHeader,
      error: null,
      hash: null,
      address: null,
      owner: null,
      lamports: null,
      tree: null,
      leafIndex: null,
      rootSeq: null,
      root: null,
      proofSiblings: [],
      rawJson,
    };
  }

  const rawProof = Array.isArray(value.proof)
    ? value.proof
    : Array.isArray(value.siblings)
      ? value.siblings
      : [];
  const proofSiblings = rawProof
    .map((s) => asStr(s))
    .filter((s): s is string => s !== null);

  return {
    ok: true,
    method,
    latencyMs,
    sourceHeader,
    rpcCallsHeader,
    error: null,
    hash: asStr(value.hash),
    address: asStr(value.address),
    owner: asStr(value.owner),
    lamports: asNonNegInt(value.lamports),
    tree: asStr(value.tree ?? value.merkleTree ?? value.merkle_tree),
    leafIndex: asNonNegInt(value.leafIndex ?? value.leaf_index),
    rootSeq: asNonNegInt(value.rootSeq ?? value.root_seq ?? value.seq),
    root: asStr(value.root),
    proofSiblings,
    rawJson,
  };
}

export function buildZkCurlSnippet(method: ZkLookupMethod, query: string): string {
  const safeVal = query.trim() || "11111111111111111111111111111111";
  const key = method === "getCompressedAccountProof" ? "hash" : "address";
  return `curl -s ${ZK_RPC_ENDPOINT} \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"${method}","params":[{"${key}":"${safeVal}"}]}'`;
}

// --- PURE_TESTABLE_END ---

const POLL_MS = 3_000;
const COMPACT = new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 3 });

export function ZkClient() {
  const [status, setStatus] = useState<ZkStatusSnapshot>(() => normalizeZkStatus(null, null));
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [found, setFound] = useState<ZkLookupParsedResult | null>(null);
  const [forest] = useState(() => new Forest());
  const newest = useRef("");

  const poll = useCallback(async () => {
    const ask = async (url: string): Promise<unknown | null> => {
      try {
        const response = await fetch(atNode(url), { cache: "no-store", signal: AbortSignal.timeout(3_000) });
        return response.ok ? await response.json() : null;
      } catch {
        return null;
      }
    };
    const [zkRaw, liveRaw] = await Promise.all([ask(ZK_STATUS_API_URL), ask(ZK_LIVE_FALLBACK_URL)]);
    const now = normalizeZkStatus(zkRaw, liveRaw);
    setStatus((had) => (now.source !== "zk-status" && had.source === "zk-status" ? had : now));
  }, []);

  useEffect(() => {
    void poll();
    const id = setInterval(() => void (document.hidden || poll()), POLL_MS);
    return () => clearInterval(id);
  }, [poll]);

  const trees = useMemo(() => status.trees.filter((tree) => tree.leaves).sort((a, b) => b.leaves! - a.leaves!).slice(0, STANDS.length), [status.trees]);
  useEffect(() => forest.plant(trees.map((tree) => tree.leaves!)), [forest, trees]);
  useEffect(() => {
    const signatures = status.recentTxs.map((tx) => tx.signature);
    if (newest.current && signatures[0]) {
      const at = signatures.indexOf(newest.current);
      if (at !== 0) forest.flare(at < 0 ? signatures.length : at);
    }
    newest.current = signatures[0] ?? newest.current;
  }, [forest, status.recentTxs]);

  const look = async (event: React.FormEvent) => {
    event.preventDefault();
    const asked = buildCompressedLookupRpcPayload("getCompressedAccountProof", query.trim());
    setFound(null);
    if (!asked.ok) return setProblem("That is not the hash of an account.");
    setProblem(null);
    setBusy(true);
    const started = performance.now();
    try {
      const response = await fetch(atNode(ZK_RPC_ENDPOINT), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(asked.body), signal: AbortSignal.timeout(5_000) });
      const raw = await response.json().catch(() => null);
      const answer = parseCompressedLookupResponse(raw, "getCompressedAccountProof", performance.now() - started, response.headers.get("x-blood-source"), response.headers.get("x-blood-rpc-calls"));
      if (answer.ok) setFound(answer);
      else setProblem("No tree has this account.");
    } catch {
      setProblem("There is no answer right now.");
    } finally {
      setBusy(false);
    }
  };

  const leaves = status.trees.reduce((sum, tree) => sum + (tree.leaves ?? 0), 0);
  const updates = status.trees.reduce((sum, tree) => sum + (tree.seq ?? 0), 0);

  return (
    <>
      <Panorama
        title="ZK Compression"
        lead="Millions of accounts, folded into four trees."
        show={forest}
        over={trees.map((tree, i) => (
          <p key={tree.tree} title={tree.label} className="figures absolute bottom-0 -translate-x-1/2 text-[16px] sm:text-[24px] lg:-bottom-6" style={{ left: `${STANDS[i] * 100}%` }}>
            {COMPACT.format(tree.leaves!)}
          </p>
        ))}
      >
        <form onSubmit={look}>
          <div className="flex h-[54px] items-center gap-3 rounded-[13px] border border-white/20 bg-black/75 pl-4 pr-1 focus-within:border-white/45">
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Account hash" aria-label="Hash of a compressed account" spellCheck={false} autoComplete="off" className="h-full min-w-0 flex-1 bg-transparent text-[17px] outline-none placeholder:text-white/50" />
            <button type="submit" disabled={busy || !query.trim()} className="h-11 rounded-[10px] bg-blood px-5 text-base font-[650] text-white transition-opacity disabled:opacity-50">Find it</button>
          </div>
          {problem && <p role="alert" className="mt-3 text-[17px] text-accent">{problem}</p>}
        </form>
      </Panorama>

      {found && <Path found={found} />}

      <Figures items={[[leaves ? count(leaves) : "…", "leaves"], [updates ? count(updates) : "…", "updates"], [trees.length || "…", "trees"]]} />

      {status.recentTxs.length > 0 && (
        <section className="card mt-5 p-5 sm:p-8">
          <h2 className="font-display text-[28px] leading-[1.13]">Just folded in</h2>
          <ul className="mt-4 divide-y divide-white/10">
            {status.recentTxs.slice(0, 5).map((tx) => (
              <li key={tx.signature}>
                <Link href={`/explorer/tx/${tx.signature}`} prefetch={false} className="flex h-14 items-center gap-4 text-[17px] transition-colors hover:text-accent">
                  <Pixels art={DROP} className="h-6 w-5" />
                  <span className="min-w-0 flex-1 truncate">{short(tx.signature, 8)}</span>
                  <span className="tabular-nums text-white/60">{count(tx.slot)}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

/** The way from a leaf up to the root: one drop for every hash that has to fit. */
function Path({ found }: { found: ZkLookupParsedResult }) {
  return (
    <section className="card mt-5 p-5 sm:p-8">
      <h2 className="font-display text-[28px] leading-[1.13]">Leaf {found.leafIndex === null ? "" : count(found.leafIndex)}</h2>
      <ol className="mt-6 flex flex-wrap items-center gap-1.5">
        {found.proofSiblings.map((hash, i) => (
          <motion.li key={hash + i} title={hash} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.05 }}>
            <Pixels art={DROP} className="h-9 w-[30px]" />
          </motion.li>
        ))}
      </ol>
      {found.root && <p className="mt-5 truncate text-[17px] text-white/75">Root {short(found.root, 10)}</p>}
    </section>
  );
}
