import { short } from "../format.ts";
import { amount, percent } from "../money.ts";
import type { Bubble, Group, Link, Picture, Tie } from "./judge.ts";
import { whoIs } from "./known.ts";
import type { Aim } from "./paint.ts";

// What the map says in words: one plain sentence for whatever the pointer is on, and the transaction that proves it.

export const sums = (n: number | null | undefined, symbol: string) => (n == null ? "-" : `${amount(n)} ${symbol}`);
/** A share of the supply. Nothing at all is 0%, and what nobody knows is a dash. */
export const part = (share: number | null | undefined) =>
  share == null ? "-" : share <= 0 ? "0%" : share < 0.01 ? "<0.01%" : share >= 10 ? `${Number(share.toFixed(1))}%` : percent(share, false);
export const wallets = (n: number) => `${n} ${n === 1 ? "wallet" : "wallets"}`;
const others = (n: number) => `${n} ${n === 1 ? "other" : "others"}`;
export const nameOf = (address: string) => whoIs(address)?.label ?? short(address, 4);
/** So little is nothing: what is left over after everything was sold. */
export const isGone = (share: number | null) => share !== null && share < 0.005;
/** What is left of a coin. */
export const rest = (share: number | null) => part(isGone(share) ? 0 : share);

export function long(s: number): string {
  if (s < 90) return `${Math.max(Math.round(s), 1)} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  return s < 172_800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86_400)} days`;
}

/** How long before or after the launch something was. Empty if nobody knows. */
export function when(at: number | null, launch: Picture["launch"]): string {
  if (at === null || !launch) return "";
  const s = at - launch.at;
  return s < 0 ? `${long(-s)} before the launch` : s <= 1 ? "at the launch" : `${long(s)} after the launch`;
}

/** What a line on the map stands for. */
export const TIES: Record<Tie, string> = { tx: "One transaction", bundle: "One bundle", coins: "Coins sent", money: "Money collected", funder: "First SOL" };

/** Why there is a line. `of` is the wallet that is spoken about already. */
export function linkSays(link: Link, picture: Picture, symbol: string, of?: string): string {
  const time = when(link.at, picture.launch);
  const end = time ? `, ${time}.` : ".";
  const [from, to] = [nameOf(link.from), nameOf(link.to)];
  const verb = (word: string) => (of === link.from ? word[0].toUpperCase() + word.slice(1) : `${from} ${word}`);
  if (link.tie === "tx" || link.tie === "bundle") {
    const rest = picture.links.filter((one) => one.tie === link.tie && one.to === link.to).length - 1;
    if (link.coins === null) return `One transaction of a bundle with ${others(rest)}${end}`;
    return `${verb("bought")} ${part(link.coins)} for ${sums(link.sol, symbol)} in one ${link.tie === "tx" ? "transaction" : "bundle"} with ${others(rest)}${end}`;
  }
  if (link.tie === "coins") return of === link.to ? `Got ${part(link.coins)} from ${from} without buying${end}` : `${verb("sent")} ${part(link.coins)} to ${to} without selling${end}`;
  if (link.tie === "money") return `${verb("sent")} ${sums(link.sol, "SOL")} to ${to} after selling${end}`;
  return of === link.to ? `Got its first ${sums(link.sol, "SOL")} from ${from}${end}` : `${verb("gave")} ${to} its first ${sums(link.sol, "SOL")}${end}`;
}

/** When a wallet sold, and for how much. */
export function soldSays(address: string, picture: Picture, symbol: string): string | null {
  const who = picture.bubbles.findIndex((one) => one.address === address);
  const sells = picture.moves.filter(([one, , share]) => one === who && share < 0);
  const { held, got } = picture.bubbles[who] ?? {};
  if (!sells.length) return got ? `sold for ${sums(got, symbol)}` : held && !isGone(held) ? "sold nothing" : null;
  const money = got ?? sells.reduce((sum, [, , , one]) => sum + (one ?? 0), 0);
  const [first, last] = [sells[0][1], sells[sells.length - 1][1]].map((at) => (picture.launch ? at - picture.launch.at : null));
  const time = first === null || last === null ? "" : first === last ? `, ${long(first)} after the launch` : `, ${long(first)} to ${long(last)} after the launch`;
  return `sold for ${sums(money, symbol)}${time}`;
}

export type Reason = { says: string; signature: string | null };
export type Told = { title: string; address: string | null; mark: string | null; group: Group | null; figures: [name: string, value: string][]; reasons: Reason[] };

const RANK: Tie[] = ["tx", "bundle", "coins", "money", "funder"];

/** Everything about what is aimed at. */
export function tell(aim: NonNullable<Aim>, picture: Picture, symbol: string): Told | null {
  const groupBy = (id: string | null | undefined) => picture.groups.find((one) => one.id === id) ?? null;
  if ("link" in aim) {
    const link = picture.links[aim.link];
    if (!link) return null;
    const group = picture.bubbles.find(({ address }) => address === link.from)?.group ?? picture.knots.find(({ id }) => id === link.from)?.group;
    return { title: TIES[link.tie], address: null, mark: null, group: groupBy(group), figures: [], reasons: [{ says: linkSays(link, picture, symbol), signature: link.signature }] };
  }
  const bubble = picture.bubbles.find(({ address }) => address === aim.id);
  if (bubble) return tellWallet(bubble, picture, symbol, groupBy(bubble.group));
  const knot = picture.knots.find(({ id }) => id === aim.id);
  if (!knot) return null;
  const into = picture.links.filter(({ to }) => to === knot.id);
  const outOf = picture.links.filter(({ from }) => from === knot.id);
  const [coins, sol] = [into.reduce((sum, one) => sum + (one.coins ?? 0), 0), into.reduce((sum, one) => sum + (one.sol ?? 0), 0)];
  const time = when(into[0]?.at ?? null, picture.launch);
  const says =
    knot.tie === "tx" ? `${wallets(into.length)} bought ${part(coins)} for ${sums(sol, symbol)} in this one transaction${time ? `, ${time}` : ""}.`
    : knot.tie === "bundle" ? `${into.length} transactions that went into the block as one${time ? `, ${time}` : ""}.`
    : knot.tie === "money" ? `Got ${sums(sol, "SOL")} from ${wallets(into.length)} after they sold.`
    : `Gave ${wallets(outOf.length)} their first SOL.`;
  return { title: knot.address ? nameOf(knot.address) : TIES[knot.tie], address: knot.address, mark: null, group: groupBy(knot.group), figures: [], reasons: [{ says, signature: knot.signature }] };
}

function tellWallet(bubble: Bubble, picture: Picture, symbol: string, group: Group | null): Told {
  const links = picture.links.filter(({ from, to }) => from === bubble.address || to === bubble.address).sort((a, b) => RANK.indexOf(a.tie) - RANK.indexOf(b.tie) || (b.coins ?? 0) - (a.coins ?? 0));
  const figures: Told["figures"] = [["Holds", rest(bubble.held)]];
  const least = bubble.part ? " at least" : "";
  if (bubble.bought) figures.push([`Bought${least}`, `${part(bubble.bought)}${bubble.paid ? ` for ${sums(bubble.paid, symbol)}` : ""}`]);
  if (bubble.got) figures.push([`Sold for${least}`, sums(bubble.got, symbol)]);
  if (bubble.funder && !links.some(({ tie, to }) => tie === "funder" && to === bubble.address)) figures.push(["First SOL from", nameOf(bubble.funder.address)]);
  return {
    title: short(bubble.address, 4),
    address: bubble.address,
    mark: bubble.maker ? "Creator" : null,
    group,
    figures,
    reasons: links.map((link) => ({ says: linkSays(link, picture, symbol, bubble.address), signature: link.signature })),
  };
}

/** Why a group is one, for the line under its name. */
export function why(group: Group): string {
  const count = (tie: Tie) => group.proofs.filter((one) => one.tie === tie).length;
  const words: Record<Tie, string> = {
    bundle: "bought in one bundle",
    tx: count("tx") > 1 ? `bought in ${count("tx")} transactions together` : "bought in one transaction",
    coins: "sent each other coins",
    money: "sent their money to one wallet",
    funder: "got their first SOL from one wallet",
  };
  const said = group.ties.filter((tie) => tie !== "tx" || !group.ties.includes("bundle")).map((tie) => words[tie]);
  return said.length > 1 ? `${said.slice(0, -1).join(", ")} and ${said[said.length - 1]}` : said[0];
}

/** The first thing that a trader wants to know, and what else there is to say. */
export function verdict(picture: Picture, symbol: string): { bold: string; rest: string } {
  const { verdict: found, groups, watched } = picture;
  if (found) {
    const still = isGone(found.held) ? "They have sold all of it." : `They still hold ${part(found.held)}.`;
    const passed = found.passed >= 0.05 ? ` Another ${part(found.passed)} lies with ${wallets(found.passedTo)} they sent coins to.` : "";
    return { bold: `${wallets(found.wallets)} bundled ${part(found.took)} at launch for ${sums(found.paid, symbol)}.`, rest: still + passed };
  }
  const people = groups.reduce((sum, one) => sum + one.wallets.length, 0);
  const held = groups.reduce((sum, one) => sum + one.held, 0);
  const says = people ? `${wallets(people)} in ${groups.length} ${groups.length === 1 ? "group" : "groups"} belong together. They hold ${rest(held)}.` : "";
  return watched ? { bold: "Nobody bundled the launch.", rest: says } : { bold: says || "No holder is tied to another one.", rest: "" };
}
