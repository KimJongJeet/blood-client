// What a transaction did: the programs it called, one within the other, in the order in which they ran.

import { type ExplorerTxDetailData, programLabel } from "./explorer-read";
import { short } from "./format";
import { type Run, runOf } from "./machine";
import { why } from "./why";

/** `asked` is the name of the instruction as the program has it, `did` the same in words. `units` is all that the call used, the
 *  calls it made itself included; null when nobody knows. */
export type Call = { program: string; name: string; asked: string | null; did: string | null; units: number | null; deep: number; parent: number | null; failed: boolean };
/** `run` is there when it ran again on our VM, just as it did on Solana. If not, `calls` is what the chain itself keeps of it.
 *  `reason` is why it failed, if anybody knows. */
export type Trace = { sig: string; run: Run | null; ok: boolean | null; reason: string | null; units: number | null; fee: number | null; calls: Call[]; logs: string[] };

type Raw = Record<string, unknown>;
const record = (value: unknown): Raw => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Raw) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const whole = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null);

const TOKEN = /^(SPL Token|Token-2022)$/;
/** The instructions that everybody meets, in the words of the explorer. */
const DEEDS: Record<string, string> = {
  createidempotent: "Opened a coin account",
  initializetheassociatedtokenaccount: "Opened a coin account",
  initializeaccount: "Opened an account",
  initializeaccount2: "Opened an account",
  initializeaccount3: "Opened an account",
  initializeimmutableowner: "Fixed its owner",
  getaccountdatasize: "Asked for its size",
  createaccount: "Opened an account",
  createaccountwithseed: "Opened an account",
  closeaccount: "Closed an account",
  syncnative: "Wrapped SOL",
  mintto: "Made coins",
  minttochecked: "Made coins",
  burn: "Burned coins",
  burnchecked: "Burned coins",
  getfees: "Looked up the fees",
  getfeeswithquotemint: "Looked up the fees",
};
const TRADES = { buy: "Bought", sell: "Sold", swap: "Swapped" };

/** What a call did, in words that everybody knows. */
export function deed(program: string, instruction: string | null): string | null {
  if (program === "Compute Budget") return "Set the budget";
  if (!instruction) return null;
  const key = instruction.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (/^transfer(checked)?(withfee)?$/.test(key)) return TOKEN.test(program) ? "Sent coins" : "Sent SOL";
  if (key === "create" && program === "Associated Token") return "Opened a coin account";
  if (DEEDS[key]) return DEEDS[key];
  const trade = /^(buy|sell|swap)/.exec(key)?.[1] as keyof typeof TRADES | undefined;
  if (trade) return TRADES[trade];
  const words = instruction.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replaceAll("_", " ").toLowerCase();
  return words[0].toUpperCase() + words.slice(1);
}

/** The instruction that a program says it runs, if it says so. */
function said(logs: string[]): string | null {
  for (const line of logs) {
    const found = /^Program log: (?:Instruction: ?(\w+)|(Create(?:Idempotent)?)$)/.exec(line);
    if (found) return found[1] ?? found[2];
  }
  return null;
}

const named = (program: string) => programLabel(program) ?? short(program, 4);

/** The calls of a run on our VM. `types` are the instructions of the transaction itself, for programs that write no log. */
export function callsOf(tree: unknown, types: ExplorerTxDetailData["instructions"] = []): Call[] {
  const calls: Call[] = [];
  const walk = (nodes: unknown[], deep: number, parent: number | null) => {
    nodes.forEach((node, i) => {
      const { program, cu_consumed, err, logs, children } = record(node);
      if (typeof program !== "string") return;
      const name = named(program);
      const asked = said(list(logs) as string[]) ?? (deep === 0 && types[i]?.program === program ? types[i].type : null);
      const me = calls.push({ program, name, asked, did: deed(name, asked), units: whole(cu_consumed), deep, parent, failed: Boolean(err) }) - 1;
      walk(list(children), deep + 1, me);
    });
  };
  walk(list(tree), 0, null);
  return calls;
}

/** The calls out of the lines that a transaction has written. */
export function callsFromLogs(logs: string[]): Call[] {
  const calls: Call[] = [];
  const open: number[] = [];
  for (const line of logs) {
    const [, program, rest] = /^Program (\w{32,44}) (.+)$/.exec(line) ?? [];
    if (program && /^invoke \[\d+\]$/.test(rest)) {
      open.length = Math.min(open.length, Number(rest.slice(8, -1)) - 1);
      open.push(calls.push({ program, name: named(program), asked: null, did: null, units: null, deep: open.length, parent: open.at(-1) ?? null, failed: false }) - 1);
      continue;
    }
    const call = calls[open.at(-1) ?? -1];
    if (!call) continue;
    if (program === call.program) {
      const used = /^consumed (\d+) of/.exec(rest);
      if (used) call.units = Number(used[1]);
      else if (rest === "success" || rest.startsWith("failed")) {
        call.failed = rest !== "success";
        open.pop();
      }
    } else {
      call.asked ??= said([line]);
      call.did ??= deed(call.name, call.asked);
    }
  }
  return calls;
}

/** Compute units that a call used itself, without the calls it made. */
export function own(calls: readonly Call[], i: number): number {
  return calls.reduce((left, call) => (call.parent === i ? left - (call.units ?? 0) : left), calls[i].units ?? 0);
}

/** Whether a run on our VM went as the transaction did on Solana. With accounts that have changed since it can end otherwise,
 *  or take another way: then it says nothing about how it was. */
export function same(run: { ok?: unknown; err?: unknown; units_consumed?: unknown }, chain: Pick<ExplorerTxDetailData, "ok" | "err" | "units">): boolean {
  const units = whole(run.units_consumed);
  if (units === null || chain.ok === null || (run.ok === true) !== chain.ok) return false;
  // One that failed has to fail at the same place for the same reason. How much it used is not known of all of them.
  if (!chain.ok && JSON.stringify(run.err) !== chain.err) return false;
  return chain.units === null ? !chain.ok : Math.abs(units - chain.units) <= Math.max(chain.units * 0.005, 5);
}

const NOBODY_KNOWS = why({});

/** Whose refusals `why` knows by their numbers. Another program may mean anything by the same number. */
const KNOWN = /^(pump\.fun|PumpSwap|Blood AMM|Raydium (AMM v4|CPMM|CLMM|LaunchLab)|Meteora (DAMM v2|DLMM|DBC))$/;

/** Why a transaction failed, in a sentence. `why` speaks to the one who traded, with what to do next. Here it may be anybody's,
 *  so it only says what happened. */
export function reasonOf(err: unknown, logs: string[] = [], programs: string[] = []): string | null {
  const at = record(err).InstructionError;
  // The first that fails is the one that refused, and those that called it fail with it.
  const who = logs.map((line) => /^Program (\w{32,44}) failed/.exec(line)?.[1]).find(Boolean) ?? (Array.isArray(at) ? programs[Number(at[0])] : undefined);
  const said = why({ err, logs }, programs);
  if (said.includes("your wallet")) return "There was not enough in the wallet.";
  const name = who === undefined ? null : named(who);
  if (said === NOBODY_KNOWS || (name && !KNOWN.test(name))) return name && `${name} refused it.`;
  return `${said.split(". ")[0].replace(/\.$/, "")}.`;
}

/** What the explorer keeps as text. */
function parsed(err: string | null): unknown {
  try {
    return JSON.parse(err ?? "null");
  } catch {
    return err;
  }
}

/** Puts together what is known about a transaction. */
export function traced(sig: string, answer: unknown, chain: ExplorerTxDetailData | null): Trace | null {
  const raw = record(answer);
  // With the accounts as they were it is the same run, whatever the chain has kept about it.
  const again = Array.isArray(raw.cpi_tree) && (raw.stateMode === "pre_state" || (chain !== null && same(raw, chain)));
  if (again) {
    const [ok, calls] = [raw.ok === true, callsOf(raw.cpi_tree, chain?.instructions)];
    const logs = list(raw.logs).filter((line) => typeof line === "string");
    return { sig, run: runOf(raw), ok, reason: ok ? null : reasonOf(raw.err, logs), units: whole(raw.units_consumed), fee: chain?.fee ?? null, calls, logs };
  }
  if (!chain) return null;
  const err = parsed(chain.err);
  const at = record(err).InstructionError;
  const read = callsFromLogs(chain.logs);
  const calls = read.length ? read : chain.instructions.map(({ program, type }, i): Call => ({ program, name: named(program), asked: type, did: deed(named(program), type), units: null, deep: 0, parent: null, failed: Array.isArray(at) && at[0] === i }));
  return { sig, run: null, ok: chain.ok, reason: chain.ok === false ? reasonOf(err, chain.logs, chain.instructions.map(({ program }) => program)) : null, units: chain.units, fee: chain.fee, calls, logs: chain.logs };
}

/** A line of the list: a call, or so many `times` the same. `at` is the first of them. */
export type Line = Call & { at: number; times: number };

/** The calls with those that did the same one after the other, and called nothing, as one of them. */
export function together(calls: readonly Call[]): Line[] {
  const rows: Line[] = [];
  const alone = (i: number) => (calls[i + 1]?.deep ?? 0) <= calls[i].deep && !calls[i].failed;
  calls.forEach((call, i) => {
    const last = rows.at(-1);
    if (last && i && alone(i) && alone(i - 1) && last.deep === call.deep && last.program === call.program && last.asked === call.asked) {
      last.times++;
      if (last.units !== null) last.units += call.units ?? 0;
    } else rows.push({ ...call, at: i, times: 1 });
  });
  return rows;
}

/** A chamber of the picture: one call, or several that would be too narrow alone. `of` is the call that gives it its name. */
export type Chamber = { of: number; calls: number[]; own: number; failed: boolean; inner: Chamber[] };

const leaves = (chambers: Chamber[]): number => chambers.reduce((n, { inner }) => n + Math.max(leaves(inner), 1), 0);

/** The calls as chambers, at most so many side by side and so many below one another. A failed one never goes into another. */
export function chambers(calls: readonly Call[], most: number, levels: number): Chamber[] {
  const top: Chamber[] = [];
  const way: Chamber[] = [];
  const unite = (into: Chamber, other: Chamber) => {
    if (other.own > into.own) into.of = other.of;
    into.calls.push(...other.calls);
    into.own += other.own;
    into.failed ||= other.failed;
  };
  calls.forEach((call, i) => {
    const one: Chamber = { of: i, calls: [i], own: own(calls, i), failed: call.failed, inner: [] };
    if (call.deep >= levels) {
      const host = way[levels - 1];
      const { of } = host;
      unite(host, one);
      host.of = of;
      return;
    }
    (call.deep ? way[call.deep - 1].inner : top).push(one);
    way[call.deep] = one;
  });
  const rows = (row: Chamber[]): Chamber[][] => [row, ...row.flatMap(({ inner }) => (inner.length ? rows(inner) : []))];
  const small = (chamber: Chamber) => !chamber.inner.length && !chamber.failed;
  for (const row of rows(top)) {
    for (let i = row.length - 1; i > 0; i--) {
      if (small(row[i]) && small(row[i - 1]) && calls[row[i].of].program === calls[row[i - 1].of].program) unite(row[i - 1], row.splice(i, 1)[0]);
    }
  }
  while (leaves(top) > most) {
    // The two smallest neighbours move together, and when there are none left the smallest one takes in its own calls.
    let best: { own: number; go: () => void } | null = null;
    for (const row of rows(top)) {
      row.forEach((one, i) => {
        const next = row[i + 1];
        const both = one.own + (next?.own ?? 0);
        if (next && small(one) && small(next) && (!best || both < best.own)) best = { own: both, go: () => unite(one, row.splice(i + 1, 1)[0]) };
      });
    }
    if (!best) {
      for (const row of rows(top)) {
        for (const one of row) {
          const all = one.inner.reduce((sum, call) => sum + call.own, one.own);
          if (one.inner.length > 1 && one.inner.every(({ inner }) => !inner.length) && (!best || all < (best as { own: number }).own)) best = { own: all, go: () => { const { of } = one; for (const call of one.inner) unite(one, call); one.of = of; one.inner = []; } };
        }
      }
    }
    if (!best) break;
    (best as { go: () => void }).go();
  }
  return top;
}
