"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Figures } from "@/components/Figures";
import { Panorama } from "@/components/Panorama";
import { Pixels } from "@/components/Pixels";
import { BlockLink, Proof } from "@/components/Proof";
import { Check } from "@/components/zk/Check";
import { Climb, Owner } from "@/components/zk/Climb";
import { askRpc } from "@/lib/ask-rpc";
import { type Accounts, askStatus, readAccounts } from "@/lib/compressed";
import { creature } from "@/lib/creature";
import { Forest, STANDS } from "@/lib/forest";
import { count, short, span } from "@/lib/format";

// --- PURE_TESTABLE_BEGIN ---

/** Light's program that writes the trees. */
export const TREE_PROGRAM = "compr6CUsB5m2jS4Y3831ztGSTnDpnKJTKS95d64XVq";

/** A Merkle tree of Light as it lies on the chain. `leaves` are all that were ever made, and `filled` those of them that
 *  nobody has emptied since, where the tree tells it. `slot` is the block it was last written in. */
export interface Tree {
  address: string;
  kind: string;
  leaves: number;
  filled: number | null;
  height: number;
  root: string;
  slot: number;
}

const KINDS: Record<string, string> = { state: "Accounts", address: "Addresses" };

/** The trees that our node has read out of Light's own accounts, the largest first. One that it could not read is left out,
 *  and without an answer there are none. */
export function readTrees(status: unknown): Tree[] {
  const list = (status as { trees?: unknown } | null)?.trees;
  if (!Array.isArray(list)) return [];
  return list
    .flatMap((tree): Tree[] => {
      const { tree: address, root, rootSource, kind, leafCount, seq, height, slot } = (tree ?? {}) as Record<string, unknown>;
      if (typeof address !== "string" || typeof root !== "string" || !String(rootSource).startsWith("onchain_")) return [];
      const [what, version] = String(kind).split("_");
      // In a V1 tree of accounts every change fills a new leaf or empties one, so the two counts tell how many are full.
      const filled = kind === "state_v1" ? 2 * Number(leafCount) - Number(seq) : null;
      return [{ address, root, kind: [KINDS[what] ?? what, version?.toUpperCase()].filter(Boolean).join(" "), leaves: Number(leafCount) || 0, filled, height: Number(height) || 0, slot: Number(slot) || 0 }];
    })
    .sort((a, b) => b.leaves - a.leaves);
}

// --- PURE_TESTABLE_END ---

type Change = { signature: string; slot: number; blockTime: number | null };

const POLL_MS = 5_000;
const ROWS = 7;
/** Trees that are listed before somebody asks for the others. */
const FIRST = 6;
const compact = (digits: number) => new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: digits });
const [COMPACT, SHORTER] = [compact(3), compact(2)];

/** Both ends of a name, longer ones where there is room. */
const Ends = ({ of }: { of: string }) => <><span className="lg:hidden">{short(of, 4)}</span><span className="max-lg:hidden">{short(of, 8)}</span></>;

/** ZK compression as our node sees it: Light's trees, what changes them, and a proof that it checks. */
export function ZkClient() {
  const [trees, setTrees] = useState<Tree[]>([]);
  const [changes, setChanges] = useState<Change[]>([]);
  const [accounts, setAccounts] = useState<Accounts | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [forest] = useState(() => new Forest());
  const newest = useRef<string>(undefined);

  useEffect(() => {
    const poll = async () => {
      if (document.hidden) return;
      const [status, answer] = await Promise.all([
        askStatus(),
        askRpc("getSignaturesForAddress", [TREE_PROGRAM, { limit: 30 }]),
      ]);
      const told = readAccounts(status);
      if (told) {
        setAccounts(told);
        // The first one stays until somebody chooses another.
        setChosen((chosen) => chosen ?? told.newest[0].hash);
      }
      const now = readTrees(status);
      if (now.length) {
        setTrees(now);
        forest.plant(now.map(({ leaves }) => leaves));
      }
      const list = answer.result as Change[] | undefined;
      if (!list?.length) return;
      const known = list.findIndex(({ signature }) => signature === newest.current);
      if (newest.current) forest.flare(known < 0 ? list.length : known);
      newest.current = list[0].signature;
      setChanges(list);
    };
    void poll();
    const id = setInterval(() => void poll(), POLL_MS);
    return () => clearInterval(id);
  }, [forest]);

  const counted = trees.filter(({ filled }) => filled !== null);
  const sum = (of: "leaves" | "filled") => (trees.length ? count(counted.reduce((all, tree) => all + (tree[of] ?? 0), 0)) : "…");
  const listed = all ? trees : trees.slice(0, FIRST);

  const figures: [string | number, string][] = [
    [sum("filled"), "accounts in V1 trees"],
    accounts ? [count(accounts.made), `made since block ${count(accounts.since)}`] : [sum("leaves"), "ever made there"],
    ...(accounts ? [[count(accounts.spent), "spent since then"] satisfies [string, string]] : []),
    [trees.length || "…", accounts ? "trees" : "trees we follow"],
  ];
  const theTrees = (
    <>
      <Proof
        title="The trees"
        heads={[["Tree"], ["Holds", "max-lg:hidden"], ["Leaves made"], ["Height", "max-lg:hidden"], ["Root"], ["Last written", "text-right max-sm:hidden"]]}
        columns="grid-cols-[6.4rem_minmax(0,1fr)_6.2rem] sm:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)_minmax(0,1.2fr)_7rem] lg:grid-cols-[minmax(0,1.3fr)_minmax(0,0.9fr)_minmax(0,0.8fr)_4.5rem_minmax(0,1.3fr)_7rem]"
        rows={Math.max(listed.length, 4)}
        lines={listed.map(({ address, kind, leaves, height, root, slot }) => ({
          key: address,
          cells: [
            <Link key="tree" href={`/explorer/address/${address}`} prefetch={false} title={address} className="font-semibold transition-colors hover:text-accent"><Ends of={address} /></Link>,
            kind,
            <span key="leaves"><span className="sm:hidden">{COMPACT.format(leaves)}</span><span className="max-sm:hidden">{count(leaves)}</span></span>,
            height,
            <span key="root" title={root}><Ends of={root} /></span>,
            <BlockLink key="slot" slot={slot} />,
          ],
        }))}
      />
      {trees.length > FIRST && !all && (
        <button type="button" onClick={() => setAll(true)} className="mx-auto h-[50px] rounded-[13px] bg-white/8 px-6 text-[17px] font-semibold transition-colors hover:bg-white/14">Show {trees.length - FIRST} more</button>
      )}
    </>
  );
  const transactions = (
    <Proof
      title="Newest transactions"
      heads={[["Transaction"], ["Block"], ["Ago", "text-right"]]}
      columns="grid-cols-[minmax(0,1fr)_6.6rem_3.6rem] sm:grid-cols-[minmax(0,1fr)_7rem_6rem]"
      rows={ROWS}
      lines={changes.slice(0, ROWS + 1).map(({ signature, slot, blockTime }) => ({
        key: signature,
        cells: [
          <Link key="tx" href={`/explorer/tx/${signature}`} prefetch={false} title={signature} className="font-semibold transition-colors hover:text-accent"><Ends of={signature} /></Link>,
          <BlockLink key="slot" slot={slot} />,
          blockTime ? span(Date.now() / 1000 - blockTime) : "",
        ],
      }))}
    />
  );

  return (
    <>
      <Panorama
        title="ZK Compression"
        lead={accounts ? "Accounts that live in the leaves of a tree." : "The trees of Light that our node follows."}
        show={forest}
        over={trees.slice(0, STANDS.length).map(({ address, leaves }, i) => (
          <p key={address} title={address} className="figures absolute bottom-0 -translate-x-1/2 text-[16px] sm:text-[24px] lg:-bottom-6" style={{ left: `${STANDS[i] * 100}%` }}><span className="sm:hidden">{SHORTER.format(leaves)}</span><span className="max-sm:hidden">{COMPACT.format(leaves)}</span></p>
        ))}
      />
      <Figures items={figures} />
      <div className="mt-5 grid grid-cols-[minmax(0,1fr)] gap-5">
        {!accounts && theTrees}
        {accounts && chosen && <Climb wanted={chosen} onWant={setChosen} />}
        <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-2">
          {accounts ? (
            <Proof
              title="Newest accounts"
              heads={[["Account"], ["Owner", "max-sm:hidden"], ["Block", "text-right"]]}
              columns="grid-cols-[minmax(0,1fr)_6.6rem] sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_7rem]"
              rows={ROWS}
              lines={accounts.newest.map(({ hash, owner, slot }) => ({
                key: hash,
                cells: [
                  <button key="account" type="button" onClick={() => { setChosen(hash); document.getElementById("account")?.scrollIntoView({ behavior: "smooth" }); }} title={hash} className={`flex items-center gap-3 font-semibold transition-colors hover:text-accent ${hash === chosen ? "text-accent" : ""}`}><Pixels art={creature(hash)} className="h-8 w-7 shrink-0" />{short(hash, 5)}</button>,
                  <Owner key="owner" of={owner} />,
                  <BlockLink key="slot" slot={slot} />,
                ],
              }))}
            />
          ) : (
            <Check onHeld={() => forest.flare(24)} />
          )}
          {transactions}
        </div>
        {accounts && theTrees}
      </div>
    </>
  );
}
