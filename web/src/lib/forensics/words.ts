import { short } from "../format.ts";
import { amount, percent } from "../money.ts";
import { type Bubble, type Group, isAlike, type Link, type Picture, type Tie, TIES_BY_WEIGHT } from "./judge.ts";
import { whoIs } from "./known.ts";
import type { Aim } from "./paint.ts";

// What the map says in words: one plain sentence for whatever the pointer is on, and the transaction that proves it.

/** A number and its unit stay on one line. */
const TIGHT = "\u00a0";
export const sums = (n: number | null | undefined, symbol: string) => (n == null ? "-" : `${amount(n)}${TIGHT}${symbol}`);
/** A share of the supply. Nothing at all is 0%, and what nobody knows is a dash. */
export const part = (share: number | null | undefined) =>
  share == null ? "-" : share <= 0 ? "0%" : share < 0.01 ? "<0.01%" : share >= 10 ? `${Number(share.toFixed(1))}%` : percent(share, false);
export const wallets = (n: number) => `${n} ${n === 1 ? "wallet" : "wallets"}`;
const others = (n: number) => `${n} ${n === 1 ? "other" : "others"}`;
export const nameOf = (address: string) => whoIs(address)?.label ?? short(address, 4);
/** So little is nothing: what is left over after everything was sold. */
export const isGone = (share: number | null) => share !== null && share < 0.005;
/** Pools, locks and pump.fun's agent have all of the coin. */
export const isEmpty = ({ bubbles, places }: Picture) => !bubbles.length && places.reduce((sum, { share }) => sum + share, 0) > 99.9;
export const EMPTY = "Nobody holds it right now";
/** Why a figure about the launch is missing. */
export const UNSEEN = "Our engine was not there when this coin launched";
/** What is left of a coin. */
export const rest = (share: number | null) => part(isGone(share) ? 0 : share);

export function long(s: number): string {
  if (s < 90) return `${Math.max(Math.round(s), 1)}${TIGHT}s`;
  if (s < 5400) return `${Math.round(s / 60)}${TIGHT}min`;
  return s < 172_800 ? `${Math.round(s / 3600)}${TIGHT}h` : `${Math.round(s / 86_400)}${TIGHT}days`;
}

/** How long before or after the launch something was. Empty if nobody knows. */
export function when(at: number | null, launch: Picture["launch"]): string {
  if (at === null || !launch) return "";
  const s = at - launch.at;
  return s < 0 ? `${long(-s)} before the launch` : s <= 1 ? "at the launch" : `${long(s)} after the launch`;
}

/** What a line on the map stands for. */
export const TIES: Record<Tie, string> = { tx: "One transaction", bundle: "One bundle", side: "Side by side", coins: "Coins sent", spread: "Handed on", money: "Money collected", funder: "First SOL", size: "One size" };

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
  if (link.tie === "side") return `${verb("bought")} ${part(link.coins)} for ${sums(link.sol, symbol)} right beside ${others(picture.links.filter((one) => one.to === link.to).length - 1)} in the block${end}`;
  if (link.tie === "coins") return of === link.to ? `Got ${part(link.coins)} from ${from} without buying${end}` : `${verb("sent")} ${part(link.coins)} to ${to} without selling${end}`;
  if (link.tie === "spread") return of === link.to ? `Bought ${part(link.coins)} in the same second in which ${from} sold as much${end}` : `${verb("sold")} ${part(link.coins)} in the same second in which ${to} bought as much${end}`;
  if (link.tie === "size") return `${verb("holds")} ${part(link.coins)}, about as much as ${others(picture.links.filter((one) => one.to === link.to).length - 1)} do${end}`;
  if (link.tie === "money") return `${verb("sent")} ${sums(link.sol, "SOL")} to ${to} after selling${end}`;
  return of === link.to ? `Got its first ${sums(link.sol, "SOL")} from ${from}${end}` : `${verb("gave")} ${to} its first ${sums(link.sol, "SOL")}${end}`;
}

/** When a wallet sold, and for how much. */
export function soldSays(address: string, picture: Picture, symbol: string): string | null {
  const who = picture.bubbles.findIndex((one) => one.address === address);
  const sells = picture.moves.filter(([one, , share]) => one === who && share < 0);
  const { held, got, part: open } = picture.bubbles[who] ?? {};
  // Of a wallet whose books have a gap nobody can say that it never sold.
  if (!sells.length) return got ? `sold for ${sums(got, symbol)}` : !open && held && !isGone(held) ? "sold nothing" : null;
  const money = got ?? sells.reduce((sum, [, , , one]) => sum + (one ?? 0), 0);
  const [first, last] = [sells[0][1], sells[sells.length - 1][1]].map((at) => (picture.launch ? at - picture.launch.at : null));
  const time = first === null || last === null ? "" : first === last ? `, ${long(first)} after the launch` : `, ${long(first)} to ${long(last)} after the launch`;
  return `sold for ${sums(money, symbol)}${time}`;
}

/** All that a wallet did with the coin, as far as it is known, in one sentence. */
export function didSays(address: string, picture: Picture, symbol: string): string {
  const { bought = null, paid = null } = picture.bubbles.find((one) => one.address === address) ?? {};
  const passed = picture.links.filter(({ tie }) => tie === "coins");
  const [came, went] = [passed.filter(({ to }) => to === address), passed.filter(({ from }) => from === address)];
  const all = (links: Link[]) => part(links.reduce((sum, { coins }) => sum + (coins ?? 0), 0));
  const said = [
    bought ? `bought ${part(bought)}${paid === null ? "" : ` for ${sums(paid, symbol)}`}` : bought === 0 && !came.length ? "bought nothing itself" : "",
    came.length ? `got ${all(came)} from ${came.length === 1 ? nameOf(came[0].from) : wallets(came.length)}` : "",
    went.length ? `gave ${all(went)} ${went.length > 1 ? `to ${wallets(went.length)}` : came.length === 1 && came[0].from === went[0].to ? "back" : `to ${nameOf(went[0].to)}`}` : "",
    soldSays(address, picture, symbol),
  ].filter(Boolean).join(", ");
  return said && `${said[0].toUpperCase()}${said.slice(1)}.`;
}

export type Reason = { says: string; signature: string | null };
export type Told = { title: string; address: string | null; mark: string | null; group: Group | null; figures: [name: string, value: string][]; reasons: Reason[] };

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
    : knot.tie === "bundle" ? `${into.length} transactions landed as one bundle${knot.tip ? ` with one tip of ${sums(knot.tip.sol, "SOL")}${knot.tip.to ? ` to ${knot.tip.to}` : ""}` : ""}${time ? `, ${time}` : ""}.`
    : knot.tie === "side" ? `${wallets(into.length)} bought ${part(coins)} for ${sums(sol, symbol)} side by side in one block${time ? `, ${time}` : ""}.`
    : knot.tie === "size" ? `${wallets(into.length)} hold about ${part(coins / into.length)} each. So many stakes of one size are rarely chance.`
    : knot.tie === "money" ? `Got ${sums(sol, "SOL")} from ${wallets(into.length)} after they sold.`
    : `Gave ${wallets(outOf.length)} their first SOL.`;
  return { title: knot.address ? nameOf(knot.address) : TIES[knot.tie], address: knot.address, mark: null, group: groupBy(knot.group), figures: [], reasons: [{ says, signature: knot.signature }] };
}

function tellWallet(bubble: Bubble, picture: Picture, symbol: string, group: Group | null): Told {
  const links = picture.links.filter(({ from, to }) => from === bubble.address || to === bubble.address).sort((a, b) => TIES_BY_WEIGHT.indexOf(a.tie) - TIES_BY_WEIGHT.indexOf(b.tie) || (b.coins ?? 0) - (a.coins ?? 0));
  const figures: Told["figures"] = [["Holds", rest(bubble.held)]];
  const least = bubble.part ? " at least" : "";
  if (bubble.bought) figures.push([`Bought${least}`, `${part(bubble.bought)}${bubble.paid ? ` for ${sums(bubble.paid, symbol)}` : ""}`]);
  if (bubble.got) figures.push([`Sold for${least}`, sums(bubble.got, symbol)]);
  if (bubble.funder && !links.some(({ tie, to }) => tie === "funder" && to === bubble.address)) figures.push(["First SOL from", nameOf(bubble.funder.address)]);
  // Fifty times the same sentence says less than how often it was.
  const handed = links.filter(({ tie, from }) => tie === "spread" && from === bubble.address);
  const reasons = links.filter((link) => handed.length < 2 || !handed.includes(link)).map((link): Reason => ({ says: linkSays(link, picture, symbol, bubble.address), signature: link.signature }));
  const all = part(handed.reduce((sum, { coins }) => sum + (coins ?? 0), 0));
  if (handed.length > 1) reasons.unshift({ says: `Sold ${all} in ${handed.length} parts, and each time a wallet that never had the coin bought as much in the same second.`, signature: null });
  return {
    title: short(bubble.address, 4),
    address: bubble.address,
    mark: bubble.maker ? "Creator" : null,
    group,
    figures,
    reasons,
  };
}

const RARELY = "So many stakes of one size are rarely chance.";
/** What each of them has in a group of stakes of one size. */
const each = ({ held, wallets }: Group) => part(held / wallets.length);
/** Who handed how much on, and over how many it is spread now. */
function handed({ share, by, others: to, maker }: NonNullable<Group["spread"]>, one: string): string {
  const who = by === 1 ? (maker ? "Dev" : one) : maker ? `Dev and ${others(by - 1)}` : wallets(by);
  return `${who} spread ${part(share)} over ${wallets(to)}`;
}

/** What the wallets of a group have in common, the strongest first. `much`: with how much it was. */
function reasons(group: Group, much = false): string[] {
  const { share, others, gave, maker } = group.sent;
  // One that splits what it has over many, or many that bring it to one, is another thing than two that send it to and fro.
  const sent = others < 3 ? `sent each other ${part(share)}` : gave ? `${maker ? "the creator" : "one"} sent ${part(share)} to ${others} others` : `${others} sent ${part(share)} to ${maker ? "the creator" : "one of them"}`;
  const count = group.proofs.filter(({ tie }) => tie === "tx").length;
  const words: Record<Tie, string> = {
    bundle: "bought in one bundle",
    tx: count > 1 ? `bought in ${count} transactions together` : "bought in one transaction",
    side: "bought side by side in one block",
    coins: much ? sent : "sent each other coins",
    spread: much && group.spread ? handed(group.spread, "one").toLowerCase() : "handed coins on through the pool",
    money: "sent their money to one wallet",
    funder: "paid by the same wallet",
    size: much ? `hold ${each(group)} each` : "hold stakes of one size",
  };
  return group.ties.filter((tie) => tie !== "tx" || !group.ties.includes("bundle")).map((tie) => words[tie]);
}

/** Why a group is one, for the line under its name. */
export function why(group: Group): string {
  const said = reasons(group);
  return said.length > 1 ? `${said.slice(0, -1).join(", ")} and ${said[said.length - 1]}` : said[0];
}

/** One short line about a group: the strongest reason alone, with how much it was. */
export function line(group: Group): string {
  const { share, others, gave, maker } = group.sent;
  if (group.proven) return `${wallets(group.buyers)} bundled ${part(group.took)}`;
  if (group.spread && group.spread.share >= share) return handed(group.spread, "1 wallet");
  if (group.ties[0] === "coins" && others > 2) return gave ? `${maker ? "Creator" : "1 wallet"} sent ${part(share)} to ${others} others` : `${others} wallets sent ${part(share)} to ${maker ? "the creator" : "one"}`;
  return `${wallets(group.wallets.length)} ${reasons(group, true)[0]}`;
}

/** All of them, and first how much of the coin they bought: that is what hurts. */
export function how(group: Group): string {
  const said = reasons(group, true);
  // What was bought side by side is a part of all that they bought, and that sum may not be known.
  const beside = group.proofs.reduce((sum, { tie, coins }) => sum + (tie === "side" ? coins : 0), 0);
  // And where coins were handed on, all purchases together are more than there ever was.
  const much = group.proven ? group.took : said[0].startsWith("bought") ? beside : group.spread ? 0 : (group.bought ?? 0);
  if (isGone(much)) return said.join(", ");
  const [first, ...more] = said[0].startsWith("bought") ? [said[0].replace("bought", `bought ${part(much)}${group.proven && !said[0].endsWith("together") ? " together" : ""}`), ...said.slice(1)] : [`bought ${part(much)}`, ...said];
  return [first, ...more].join(", ");
}

/** The same for whoever points at it. A sign that is no proof says here what it goes by. */
export function tells(group: Group): string {
  if (isAlike(group)) return `${line(group)}. ${RARELY}`;
  if (group.spread && !group.proven && group.spread.share >= group.sent.share) return `${line(group)}. It was sold in parts, and each time a wallet that never had the coin bought as much in the same second.`;
  return `${wallets(group.wallets.length)} ${how(group)}`;
}

/** Whoever sent its coins to more than so many may have handed them out to strangers. What it did is certain, and that they belong together is not. */
const HANDED_OUT = 12;
/** From so many percent of the supply on, what was bundled after the launch is the first thing to say. */
const MATTERS = 1;

const total = (groups: readonly Group[], of: (group: Group) => number) => groups.reduce((sum, one) => sum + of(one), 0);
const say = (...said: string[]) => said.filter(Boolean).join(" ");

/** What those who bundled have left. Of whoever gave its coins away nobody says that it sold them. */
function left({ bubbles }: Picture, held: number, took: number, passed = false): string {
  const them = bubbles.filter((one) => one.took > 0);
  const least = them.some((one) => one.held === null);
  if (!isGone(held)) return `They ${held > took ? "hold" : "still hold"} ${least ? "at least " : ""}${part(held)}${held > took ? " now" : ""}.`;
  return least ? "" : !passed && them.every(({ sells, got }) => sells || got) ? "They have sold all of it." : "They hold none of it now.";
}

/** The first thing that a trader wants to know, and what else there is to say. A launch that nobody has seen never sounds like a clean one. */
export function verdict(picture: Picture, symbol: string): { bold: string; rest: string } {
  const { verdict: found, groups, launch, searched } = picture;
  const [later, hints] = [groups.filter((one) => one.proven && !one.launch), groups.filter((one) => !one.proven && !isAlike(one))];
  const [took, now] = [total(later, (one) => one.took), total(later, (one) => one.held)];
  const bundled = Math.max(took, now) >= MATTERS ? `${wallets(total(later, ({ buyers }) => buyers))} bundled ${part(took)}` : "";
  if (found) {
    const passed = found.passed >= 0.05;
    const none = passed && isGone(found.held);
    const gave = groups.some((one) => one.launch && one.spread) ? "handed" : "sent";
    return {
      bold: `${wallets(found.wallets)} bundled ${part(found.took)} at launch for ${sums(found.paid, symbol)}.`,
      rest: say(
        left(picture, found.held, found.took, passed),
        passed ? `${none ? "" : "Another "}${part(found.passed)} lies with ${wallets(found.passedTo)} they ${gave} coins to.` : "",
        bundled && `Later ${bundled}.`,
      ),
    };
  }
  const [first, ...others] = groups;
  const more = others.length ? `${others.length} more ${others.length === 1 ? "group holds" : "groups hold"} ${rest(total(others, (one) => one.held))}.` : "";
  const alike = groups.filter(isAlike).map((one) => `${line(one)}.`).join(" ");
  const unseen = searched ? "" : "The launch was not seen, so a bundle in it would not show.";
  if (first?.spread && !first.proven && first.spread.share >= first.sent.share)
    return { bold: `${handed(first.spread, "One wallet")}.`, rest: say(`Each of them bought in the same second in which as much was sold. Together they hold ${rest(first.held)}.`, more) };
  if (first && isAlike(first)) return { bold: `${line(first)}.`, rest: say(`Together that is ${rest(first.held)}. ${RARELY}`, more, unseen) };
  if (first?.sent.gave && first.sent.others > HANDED_OUT) {
    return { bold: `${first.sent.maker ? "The creator" : "One wallet"} sent ${part(first.sent.share)} to ${wallets(first.sent.others)}.`, rest: say(`Together they hold ${rest(first.held)}.`, more) };
  }
  if (bundled) {
    const time = later.length === 1 ? when(later[0].at, launch) : launch ? "after the launch" : "";
    const paid = total(later, (one) => one.tookFor);
    const more = hints.length ? `${total(hints, (one) => one.wallets.length)} more wallets in ${hints.length} ${hints.length === 1 ? "group" : "groups"} belong together. They hold ${rest(total(hints, (one) => one.held))}.` : "";
    return { bold: `${say(bundled, time, paid ? `for ${sums(paid, symbol)}` : "")}.`, rest: say(left(picture, now, took), more, alike, searched ? "" : "The launch itself was not seen.") };
  }
  const tied = groups.filter((one) => !isAlike(one));
  const says = tied.length ? `${wallets(total(tied, (one) => one.wallets.length))} in ${tied.length} ${tied.length === 1 ? "group" : "groups"} belong together. They hold ${rest(total(tied, (one) => one.held))}.` : "";
  return searched ? { bold: "Nobody bundled the launch.", rest: say(says, alike) } : { bold: says || "No tie between its holders is known.", rest: say(alike, unseen) };
}
