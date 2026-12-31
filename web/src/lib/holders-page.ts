import "server-only";
import { holdingOf } from "./forensics/holdings";
import { isAlike } from "./forensics/judge";
import { MAYHEM_AGENT, MAYHEM_NAME } from "./forensics/known";
import { newOnes } from "./forensics/report";
import { readPicture } from "./forensics/server";
import { isProgram } from "./forensics/strangers-server";
import { isGone } from "./forensics/words";
import { type About, allOf, type Apart, type Came, countedAt, FIRST_VIEW, found, type Head, type Held, inFirstBlock, type Kind, type Known, type Mark, MARKS, matched, NO_PAST, type One, type Owner, type Page, type Part, priceOf, readBurns, readFirst, readLine, readOldPages, readOldSteps, readPosition, readSnipers, readTape, readTransfers, readWallets, type Row, sorted, spreadOf, type Step, type Stranger, strangersOf, type Tied, type View, WHALE } from "./holders-read";
import { askHeld, readHeldBy, readNow, readOwners, readWhose } from "./holders-server";
import { lastGood } from "./last-good";
import type { Market } from "./market";
import { isAddress, list, record } from "./market-read";
import { readMarket, readMarketPage, RESTART_SECONDS } from "./node";
import { readCoins } from "./ours-read";
import { isLockAccount } from "./safety-read";
import { slotPace } from "./slot-pace";
import { parseJsonSafe } from "./wallet-hybrid";

// The page of a coin's holders. The state server has all of them with what they hold, the engine knows what they did with it, and
// both are asked for no more than what somebody looks at.

/** So many rows are on a page, so many of the largest are read at once and can be put in any order, and so many addresses fit
 *  into one question. */
const [ROWS, AMONG, ASKED] = [100, 1_000, 100];
/** Whoever came within the first hour is early. The tape has a hundred trades on a page, and most of them bought in the first ones. */
const [EARLY_MS, FIRST_TRADES] = [3_600_000, [100, 200, 300]];
/** How long an answer counts as new. */
const [ABOUT_SECONDS, DID_SECONDS, MARKS_SECONDS] = [5, 10, 20];

const inHundreds = <T>(all: readonly T[]) => Array.from({ length: Math.ceil(all.length / ASKED) }, (_, i) => all.slice(i * ASKED, (i + 1) * ASKED));

/** What the engine has known of some wallets stands while it starts again. */
const books = lastGood<Known | null>((known) => known !== null, RESTART_SECONDS * 1000);

function askKnown(mint: string, wallets: readonly string[], part: number | string): Promise<Known | null> {
  return books(`${mint} ${part}`, async () => {
    const text = await readMarket(`/market/wallets/${mint}/${wallets.join(",")}`, DID_SECONDS);
    if (text === undefined) throw new Error("The engine is away");
    return text === null ? null : readWallets(parseJsonSafe(text));
  }).catch(() => null);
}

const pageOf = async (path: string, seconds = DID_SECONDS) => parseJsonSafe((await readMarketPage(path, seconds)).text);
async function oldPages(mint: string): Promise<Known | null> {
  const [pace, holders, traders, forensics] = await Promise.all([slotPace(), ...["holders", "traders", "forensics"].map((what) => pageOf(`/market/${what}/${mint}`))]);
  return readOldPages({ holders, traders, forensics }, pace);
}

/** What the engine knows of these wallets. An engine without that page tells it of a hundred of them on its older ones. */
async function knownOf(mint: string, wallets: readonly string[]): Promise<Known | null> {
  const all = (await Promise.all(inHundreds(wallets).map((some, i) => askKnown(mint, some, i)))).filter((known) => known !== null);
  if (!all.length) return oldPages(mint);
  const [first, ...rest] = all;
  return rest.reduce((sum, one) => ({ ...sum, at: Math.min(sum.at ?? Infinity, one.at ?? Infinity) || null, did: new Map([...sum.did, ...one.did]), from: new Map([...sum.from, ...one.from]), came: new Map([...sum.came, ...one.came]), early: new Set([...sum.early, ...one.early]) }), first);
}

/** The same of one wallet that somebody looks at, whether it is one of the hundred or not. */
async function knownAlone(mint: string, wallet: string): Promise<Known | null> {
  const [known, old, trader, address] = await Promise.all([askKnown(mint, [wallet], wallet), oldPages(mint), pageOf(`/market/trader/${mint}/${wallet}`, 2), pageOf(`/market/explorer/address/${wallet}`, 2)]);
  if (known || !old) return known;
  const did = allOf(old.did.get(wallet), readPosition(address, mint, old), readTape(trader));
  const steps = readOldSteps(address).map((step): [string, Step] => [step.wallet, step]);
  return { ...old, did: new Map(did ? [[wallet, did]] : []), from: new Map([...steps, ...old.from]) };
}

/** Who belongs together, who is no person, whose wallet is new, who came with the launch, and what each of them holds in percent, by the
 *  same picture as the map: so the numbers are the same all over the page. `watched`: the engine saw the launch, `searched`: and looked for bundles there. */
type Drawn = { tied: ReadonlyMap<string, Tied>; strange: ReadonlyMap<string, Stranger>; held: ReadonlyMap<string, number>; fresh: string[] | null; late: ReadonlyMap<string, number>; watched: boolean; searched: boolean };
async function drawnOf(mint: string): Promise<Drawn | null> {
  const picture = await readPicture(mint).catch(() => null);
  if (!picture) return null;
  const tied = picture.groups.filter((one) => !isAlike(one)).flatMap(({ id, name, colour, proven, wallets }) => wallets.map((wallet) => [wallet, { id, name, colour, kind: proven ? "bundle" : "linked" }] as [string, Tied]));
  const held = picture.bubbles.flatMap(({ address, held }) => (held && !isGone(held) ? [[address, held] as [string, number]] : []));
  const late = picture.bubbles.flatMap(({ address, late }) => (late === null ? [] : [[address, late] as [string, number]]));
  return { tied: new Map(tied), strange: new Map(strangersOf(picture.places).map(({ address, kind, name }) => [address, { kind, name }])), held: new Map(held), fresh: newOnes(picture)?.wallets ?? null, late: new Map(late), watched: picture.watched, searched: picture.searched };
}

/** The bank's own locks are known to this site and to nobody else. */
const kindOf = (one: Owner): Kind | "agent" => (one.address === MAYHEM_AGENT ? "agent" : one.kind === "vault" && isLockAccount(one.address, one.program) ? "lock" : one.kind);
const isHolder = (one: Owner) => ["wallet", "vault"].includes(kindOf(one));
/** What it is if it holds the coins of others. Null is a person. */
function strangerIn(one: Owner, drawn: Drawn | null): Stranger | null {
  if (!isHolder(one)) return null;
  const place = holdingOf(one).place;
  return drawn?.strange.get(one.address) ?? (place?.kind === "exchange" || place?.kind === "program" ? { kind: place.kind, name: place.name } : null);
}
const apartOf = (held: Held) =>
  held.owners.flatMap((one): Apart[] => {
    const kind = kindOf(one);
    return kind === "wallet" || kind === "vault" ? [] : [{ address: one.address, kind, name: kind === "agent" ? MAYHEM_NAME : (one.name ?? (kind === "pool" ? "Pool" : kind === "lock" ? "Locked" : "Burned")), coins: one.coins, ...(one.lock ? { lock: one.lock } : {}) }];
  });

const cut = (n: number | null) => (n === null ? null : Number(n.toPrecision(9)));
/** Nine digits are enough for everything here, and half as long to send. */
const short = (row: Row): Row => ({ ...row, coins: cut(row.coins)!, sol: cut(row.sol), did: row.did && { ...row.did, bought: cut(row.did.bought), sold: cut(row.did.sold), paid: cut(row.did.paid), got: cut(row.did.got), entry: cut(row.did.entry), realized: cut(row.did.realized), received: cut(row.did.received), ...(row.did.burned ? { burned: cut(row.did.burned)! } : {}) } });

/** Those who made the most with a coin by the books of the engine, whatever they still have. */
async function tradersOf(mint: string): Promise<string[]> {
  const page = record(parseJsonSafe((await readMarketPage(`/market/traders/${mint}`, DID_SECONDS)).text));
  return list(page.wallets).flatMap((row) => {
    const [address, code] = list(row);
    return isAddress(address) && !code ? [address] : [];
  });
}

/** The first buyers, as long as the engine still has the trades that the coin began with. */
const firstOnes = async (mint: string) => readFirst(await Promise.all(FIRST_TRADES.map((upto) => pageOf(`/market/trades/${mint}/${upto}`, 30))));

const marketOf = async (mint: string): Promise<Market | null> => readCoins(await pageOf(`/market/of/${mint}`, ABOUT_SECONDS))?.coins[0]?.market ?? null;
/** Of an old coin the engine may read nothing but a small pool, beside those that it is traded in. It says so itself: next to no money
 *  lies behind its price. Whatever somebody did there is not all that he did. */
const isBeside = (market: Market | null) => market !== null && market.made === null && market.cap === null;

/** What a row is made of: how many coins there are and how long a slot takes, whether the engine sees only a small part of the trades, who
 *  is drawn on the map, who came first by the tape and what they did then, and who carries which mark. */
type Facts = { supply: number; pace: number | null; beside: boolean; drawn: Drawn | null; tape: ReadonlyMap<string, Came>; first: Known["did"]; carriers: Partial<Record<Mark, ReadonlySet<string>>> };
const slotsOf = (address: string, known: Known | null, drawn: Drawn | null) => drawn?.late.get(address) ?? known?.came.get(address) ?? null;
/** What the blocks say counts more than the seconds of the tape. */
function cameOf(address: string, known: Known | null, { pace, drawn, tape }: Facts): Came | null {
  const first = tape.get(address);
  const slots = slotsOf(address, known, drawn) ?? first?.slots ?? null;
  return slots === null ? (first ?? null) : { slots, ms: pace === null ? (first?.ms ?? null) : slots * pace, turn: first?.turn ?? null };
}
function rowOf(one: Owner, place: number | null, { supply, drawn, carriers }: Facts): Row {
  const stranger = strangerIn(one, drawn);
  const kind = one.kind === "wallet" && !stranger ? "wallet" : "vault";
  const carries = (mark: Mark) => (mark === "whale" ? (one.coins / supply) * 100 >= WHALE : carriers[mark]?.has(one.address));
  return {
    address: one.address,
    place,
    kind,
    name: kindOf(one) === "agent" ? MAYHEM_NAME : (stranger?.name ?? one.name),
    coins: one.coins,
    sol: one.lamports === null || one.kind !== "wallet" ? null : one.lamports / 1e9,
    did: null,
    from: null,
    came: null,
    marks: MARKS.filter((mark) => (kind === "wallet" || mark === "dev") && carries(mark)),
    tied: drawn?.tied.get(one.address) ?? null,
  };
}
/** pump.fun's agent trades for itself. Everybody else who is no person does it for others. */
const isStranger = ({ kind, address }: Row) => kind === "vault" && address !== MAYHEM_AGENT;
/** A row with what the engine knows of it. `at` is when its coins were counted. Who has none and never did anything is not there. */
function told(row: Row, known: Known | null, at: number | null, facts: Facts): Row[] {
  if (isStranger(row)) return row.coins ? [{ ...row, from: known?.from.get(row.address) ?? null }] : [];
  const [did, came] = [known?.did.get(row.address) ?? facts.first.get(row.address), cameOf(row.address, known, facts)];
  if (!row.coins && !did && !facts.tape.has(row.address)) return [];
  return [{ ...row, came, did: did ? matched(facts.beside ? { ...did, holds: null } : did, row.coins, facts.supply, at) : null, from: known?.from.get(row.address) ?? null }];
}
/** The list is a minute or two old. A wallet that is looked at alone is read as it is right now, and if nobody can do that, the list stands. */
const nowOf = (mint: string, wallet: string) => readNow(mint, wallet).catch(() => null);

/** One wallet that somebody looks at, whether it is on the list or not. Null if nobody knows the coin, and it throws if nobody answers. */
export async function readOne(mint: string, wallet: string): Promise<One | null> {
  const [held, market, known, now, whose] = await Promise.all([readHeldBy(mint, true), marketOf(mint), knownAlone(mint, wallet), nowOf(mint, wallet), readWhose(wallet)]);
  if (!held) return null;
  const { supply } = held;
  const listed = held.owners.find(({ address }) => address === wallet);
  const one = listed ? { ...listed, lamports: whose?.lamports ?? listed.lamports } : now && whose?.kind === "wallet" ? whose : (await readOwners(mint, [wallet]))[0];
  const carriers = Object.fromEntries(([["dev", known?.maker === wallet], ["sniper", known?.early.has(wallet)]] as const).flatMap(([mark, is]) => (is ? [[mark, new Set([wallet])]] : [])));
  const as = one?.kind === "wallet" && now ? { ...one, coins: now.coins, slot: now.slot } : one;
  const facts: Facts = { supply, pace: held.pace, beside: isBeside(market), drawn: null, tape: new Map(), first: new Map(), carriers };
  const row = as && told(rowOf(as, null, facts), known, countedAt(held, as.slot), facts)[0];
  return { slot: as?.slot ?? held.slot, supply, whole: known?.whole ?? false, since: (!facts.beside && known?.since) || null, row: row ? short(row) : null };
}

/** A page of a coin's list, in the order that somebody wants to see it. Null if nobody knows the coin, and it throws if nobody answers. */
export async function readPage(mint: string, { who, sort, up, only, find }: View, from: number): Promise<Page | null> {
  const [held, market, drawn, snipers, past, best, tape] = await Promise.all([
    readHeldBy(mint),
    marketOf(mint),
    drawnOf(mint),
    readMarket(`/market/marks/${mint}`, MARKS_SECONDS).then((text) => readSnipers(parseJsonSafe(text))),
    readMarket(`/market/line/${mint}`, MARKS_SECONDS).then((text) => (text ? readLine(parseJsonSafe(text)) : NO_PAST)),
    who === "traders" ? tradersOf(mint) : [],
    who === "early" ? firstOnes(mint) : readFirst([]),
  ]);
  if (!held) return null;
  const { supply } = held;
  const apart = apartOf(held);
  const largest = held.owners.filter(isHolder);
  const moved = held.owners.filter((one) => (one.kind === "wallet" || one.kind === "vault") && !isHolder(one)).length;
  const firstKnown = await knownOf(mint, largest.slice(0, sort === "share" || who !== "holders" ? ROWS : AMONG).map(({ address }) => address));
  const [maker, sniper] = [firstKnown?.maker ?? null, snipers ?? (firstKnown?.early.size ? [...firstKnown.early] : null)];
  const bundled = new Set([...(drawn?.tied ?? [])].flatMap(([wallet, { kind }]) => (kind === "bundle" ? [wallet] : [])));
  // Where nobody looked for bundles, some may belong together and nobody knows it.
  const linked = new Set([...(drawn?.tied.keys() ?? [])].filter((wallet) => !bundled.has(wallet)));
  const carriers: Facts["carriers"] = {
    ...(maker ? { dev: new Set([maker]) } : {}),
    ...(sniper ? { sniper: new Set(sniper.filter((wallet) => wallet !== maker)) } : {}),
    ...(drawn?.searched || bundled.size ? { bundled } : {}),
    ...(drawn?.searched || linked.size ? { linked } : {}),
    ...(drawn?.fresh ? { fresh: new Set(drawn.fresh) } : {}),
  };
  // A list that is not about the holders names those whom it is about, and so does whoever looks for one address. They may have
  // sold everything.
  const alone = isAddress(find.trim()) ? find.trim() : null;
  const facts: Facts = { supply, pace: held.pace, beside: isBeside(market), drawn, tape: inFirstBlock(tape.came, (address) => slotsOf(address, firstKnown, drawn) === 0), first: tape.did, carriers };
  const came = who === "early" ? [...tape.came.keys(), ...(drawn?.late.keys() ?? []), ...(firstKnown?.came.keys() ?? [])].filter((address) => (cameOf(address, firstKnown, facts)?.ms ?? Infinity) <= EARLY_MS) : [];
  const named = new Set((who === "early" ? [...(sniper ?? []), ...came] : best).filter((address) => !isProgram(address)));

  // Whoever stands out may hold too little to be among the largest.
  const seen = new Set(held.owners.map(({ address }) => address));
  const wanted = new Set([...named, ...(alone ? [alone] : [])]);
  const missing = [...new Set([...wanted, ...Object.values(carriers).flatMap((some) => [...some]).filter((address) => drawn?.held.has(address) || !drawn?.tied.has(address))])].filter((address) => !seen.has(address));
  const read = (some: string[]) => readOwners(mint, some).catch((error: unknown) => {
    // Without somebody who only stands out it is still the same list, and without those whom it is about it is not.
    if (some.some((address) => wanted.has(address))) throw error;
    return [];
  });
  const others = (await Promise.all(inHundreds(missing).map(read))).flat().filter((one) => isHolder(one) && (one.coins || wanted.has(one.address)));

  // Somebody may look for what is no holder as well, by its whole address.
  const aside = held.owners.filter((one) => one.address === alone && !isHolder(one));

  const byShare = (a: { coins: number }, b: { coins: number }) => b.coins - a.coins;
  const served = largest.flatMap((one): Apart[] => {
    const stranger = strangerIn(one, drawn);
    return stranger ? [{ address: one.address, coins: one.coins, ...stranger }] : [];
  });
  const strange = new Set(served.map(({ address }) => address));
  const people = new Map(largest.filter(({ address }) => !strange.has(address)).map(({ address }, i) => [address, i + 1]));
  /** The place of whoever is not among the thousand largest. */
  const placed = (one: Owner) => (one.rank && !strangerIn(one, drawn) ? one.rank - moved - strange.size : null);
  const first = largest.map((one) => rowOf(one, people.get(one.address) ?? null, facts));
  const everybody = [...first, ...others.map((one) => rowOf(one, placed(one), facts)).sort(byShare), ...aside.map((one) => rowOf(one, null, facts))];
  const owners = new Map([...held.owners, ...others].map((one) => [one.address, one]));
  const withBooks = async (rows: Row[], books: Known | null = null): Promise<Row[]> => {
    const counted = ({ address }: Row) => countedAt(held, owners.get(address)?.slot);
    if (rows.length !== 1) {
      const known = books ?? (await knownOf(mint, rows.map(({ address }) => address)));
      return rows.flatMap((row) => told(row, known, counted(row), facts));
    }
    const [row] = rows;
    const one = owners.get(row.address);
    const [known, now] = await Promise.all([knownAlone(mint, row.address), one?.kind === "wallet" ? nowOf(mint, row.address) : null]);
    return one && now ? told(rowOf({ ...one, coins: now.coins }, row.place, facts), known, countedAt(held, now.slot), facts) : told(row, known, counted(row), facts);
  };

  const price = market && priceOf(market) === null ? null : (firstKnown?.price ?? null);
  // Everybody in such a list has his place by what it is about, whichever way it is looked at.
  const theirs = who === "holders" ? null : sorted(await withBooks(everybody.filter((row) => named.has(row.address) && !isStranger(row))), FIRST_VIEW[who], price, supply).map((row, i) => ({ ...row, place: i + 1 }));

  const count = held.count === null ? null : held.count - moved;
  const part = (rows: Row[]): Part => ({ wallets: rows.length, share: (rows.reduce((sum, { coins }) => sum + coins, 0) / supply) * 100 });
  const markOf = (mark: Mark): Part => {
    const all = part((theirs ?? everybody.filter(({ coins }) => coins > 0)).filter(({ marks }) => marks.includes(mark)));
    const drawnToo = !theirs && (mark === "bundled" || mark === "linked" || mark === "fresh");
    return drawnToo ? { ...all, share: [...(carriers[mark] ?? [])].reduce((sum, address) => sum + (drawn?.held.get(address) ?? 0), 0) } : all;
  };
  // Of a launch that nobody watched some snipers may be known. That none of those is here does not say that there is none.
  const marks = MARKS.filter((mark) => mark === "whale" || carriers[mark]).map((mark) => [mark, markOf(mark)] as const);
  const besides = [...apart, ...served].sort(byShare);
  const head: Head = {
    slot: held.slot,
    exact: held.exact,
    supply,
    count,
    books: market?.holders ?? null,
    past,
    spread: spreadOf(first.filter(({ address }) => !strange.has(address)), besides, supply, count === null ? null : count - strange.size),
    apart: besides.slice(0, 30),
    marks: Object.fromEntries(marks.filter(([mark, { wallets }]) => wallets || mark !== "sniper" || drawn?.watched)),
    whole: firstKnown?.whole ?? false,
    since: (!facts.beside && firstKnown?.since) || null,
    among: theirs ? theirs.length : first.length,
  };

  const all = theirs ?? everybody;
  const plain = !theirs && sort === "share" && !up && !only && !find;
  const rows = found(only ? all.filter(({ marks }) => marks.includes(only)) : theirs || find ? all : first, find);
  if (theirs) {
    const shown = sorted(rows, { sort, up }, price, supply).slice(from, from + ROWS);
    return { ...head, rows: shown.map(short), total: rows.length, next: from + shown.length < rows.length ? from + shown.length : null };
  }
  // All of them stand in this one order at the state server, so it goes on for as long as somebody scrolls.
  if (plain && from >= rows.length) {
    const more = from < (count ?? 0) ? await askHeld(mint, `from=${from + moved + 1}&limit=${ROWS}`) : null;
    const next = (more?.owners ?? []).filter(isHolder).map((one) => rowOf(one, placed(one), facts));
    return { ...head, rows: (await withBooks(next)).map(short), total: count ?? rows.length, next: next.length && from + next.length < (count ?? 0) ? from + next.length : null };
  }
  const total = plain ? Math.max(count ?? 0, rows.length) : rows.length;
  if (sort !== "share") {
    const shown = sorted(await withBooks(rows, only || find ? null : firstKnown), { sort, up }, price, supply).slice(from, from + ROWS);
    return { ...head, rows: shown.map(short), total, next: shown.length && from + shown.length < total ? from + shown.length : null };
  }
  const shown = await withBooks(sorted(rows, { sort, up }, null, supply).slice(from, from + ROWS), from === 0 && plain ? firstKnown : null);
  return { ...head, rows: shown.map(short), total: alone ? shown.length : total, next: shown.length && from + shown.length < total ? from + shown.length : null };
}

/** What there is to say about one holder: how its first SOL came, and the coins that came or went without a trade. */
export async function readAbout(mint: string, wallet: string): Promise<About> {
  const page = parseJsonSafe(await readMarket(`/market/wallets/${mint}/${wallet}`, DID_SECONDS));
  const steps = readWallets(page)?.from ?? new Map<string, Step>();
  const [address, forensics] = page ? [null, null] : await Promise.all([readMarket(`/market/explorer/address/${wallet}`, 30), readMarket(`/market/forensics/${mint}`, 5)]);
  for (const step of readOldSteps(parseJsonSafe(address))) if (!steps.has(step.wallet)) steps.set(step.wallet, step);

  const way: Step[] = [];
  for (let at = steps.get(wallet); at && way.length < 3 && !way.some(({ wallet }) => wallet === at?.wallet); at = steps.get(at.by)) way.push(at);
  const [told, pace] = [page ?? parseJsonSafe(forensics), await slotPace()];
  const passed = readTransfers(told, pace).filter(({ from, to }) => from === wallet || to === wallet);
  return { way, passed: passed.sort((a, b) => b.coins - a.coins).slice(0, 12), burn: readBurns(told, pace).find((one) => one.wallet === wallet) ?? null };
}
