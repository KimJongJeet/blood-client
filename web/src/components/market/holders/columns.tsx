import { long, part } from "@/lib/forensics/words";
import { short } from "@/lib/format";
import { dayOf, type Did, profitOf, type Row, type Sort, soldAll, type Whom } from "@/lib/holders-read";
import { age, amount, dollars, percent } from "@/lib/money";
import { SolMark } from "../../icons/BrandIcons";
import { MARK_LOOK } from "./Sieve";

/** What the cells need besides their row. `most` is the largest share on the page, and `since` when our books begin if the coin is
 *  older than they are. */
export type Facts = { price: number | null; supply: number; most: number; now: number; since: number | null };
/** `least` is how wide it is at least, and `slim` the same on a phone. */
export type Column = { id: string; name: string; says?: string; sort?: Sort; least: number; slim?: number; grow: number; left?: true; head?: React.ReactNode; cell: (row: Row, facts: Facts) => React.ReactNode };

const Nobody = () => <span className="text-white/30">-</span>;
/** That it is none is known as well. */
const None = () => <span className="text-white/50">0</span>;
/** The figure, and under it what goes with it. */
const Two = ({ top, below, says, tone = "text-white/90" }: { top: React.ReactNode; below?: React.ReactNode; says?: string; tone?: string }) => (
  <span title={says} className="block">
    <span className={`block truncate ${tone}`}>{top}</span>
    {below != null && <span className="block truncate text-white/50">{below}</span>}
  </span>
);
/** The coins that somebody bought or sold, if nobody knows for how many dollars. */
export const unpriced = (usd: number | null, coins: number | null) => (usd === null && coins ? amount(coins) : null);
/** There may be more of it than anybody has seen. */
const least = (of: string, part: boolean) => (part && !of.startsWith("<") ? `${of}+` : of);
/** What the plus means. */
export const leastSays = (part: boolean, since: number | null) => (part ? `At least this much: ${since === null ? "not every trade of it is in our books" : `our books begin on ${dayOf(since)}`}.` : undefined);
/** What a profit is made of, and since when. */
export const madeSays = (did: Did | null, since: number | null) => `What it sold, and what it still has of the coins that it bought${did?.part && since !== null ? ` since our books begin on ${dayOf(since)}` : ""}`;
/** A gain or a loss. Less than a cent is neither. */
export const signed = (n: number) => `${n >= 0.01 ? "+" : ""}${dollars(Math.abs(n) < 0.01 ? Math.abs(n) : n)}`;
const ago = (at: number, now: number) => age((now - at) / 1000);
/** Coins that somebody sent it cost nobody knows what, and count for nothing. */
const given = (did: Did | null) => (did?.received && did.received > (did.bought ?? 0) / 100 ? `. The ${amount(did.received)} that it was sent do not count` : "");
/** "1 buy", "12 buys", "12+ buys" */
export const times = (n: number, one: string, isLeast = false) => `${amount(n)}${isLeast ? "+" : ""} ${one}${n === 1 && !isLeast ? "" : "s"}`;

/** How long that is. The trades have whole seconds, and a slot is a fraction of one. */
const soon = (ms: number, isSharp: boolean) => (isSharp && ms < 9_950 ? `${(ms / 1000).toFixed(1)}\u00a0s` : ms < 1_000 ? "<1\u00a0s" : long(ms / 1000));
export const PLACE: Column = { id: "place", name: "#", least: 26, slim: 20, grow: 0, left: true, cell: ({ place }) => <span className="text-white/45">{place ?? "-"}</span> };
/** So many marks need so much room for their words, or all of them are signs. */
const ROOMY = ["", "@max-[132px]:sr-only", "@max-[196px]:sr-only", "@max-[260px]:sr-only"];
export const WALLET: Column = {
  id: "wallet",
  name: "Wallet",
  least: 122,
  slim: 100,
  grow: 2,
  left: true,
  cell: ({ address, name, marks: all, tied }) => {
    // Whoever has bought with others is linked with them anyway.
    const marks = all.filter((mark) => mark !== "linked" || !all.includes("bundled"));
    return (
    <>
      <span className={`block truncate ${name ? "font-semibold" : "font-mono text-[13.5px] tracking-tight"}`}>{name ?? short(address, 4)}</span>
      {name && !marks.length && <span className="block truncate font-mono tracking-tight text-white/50">{short(address, 4)}</span>}
      {marks.length > 0 && (
        <span className="@container block text-white/60">
          <span className="flex h-[16px] items-center gap-2">
            {marks.map((mark) => {
              const { name, says, Sign } = MARK_LOOK[mark];
              const group = mark === "bundled" || mark === "linked" ? tied : null;
              return (
                <span key={mark} title={group ? `${group.name}: ${says.toLowerCase()}` : `${name}: ${says.toLowerCase()}`} className="inline-flex shrink-0 items-center gap-1">
                  {group ? <span aria-hidden className="mx-[2px] size-[9px] rounded-full" style={{ background: group.colour }} /> : <Sign size={13} />}
                  <span className={ROOMY[Math.min(marks.length, 4) - 1]}>{group ? group.name : name}</span>
                </span>
              );
            })}
          </span>
        </span>
      )}
    </>
    );
  },
};

const MORE: Column[] = [
  {
    id: "share", name: "Share", sort: "share", least: 68, slim: 58, grow: 1,
    cell: (row, { supply, most }) => {
      const share = (row.coins / supply) * 100;
      return (
        <>
          {row.coins ? <span className="block font-semibold">{part(share)}</span> : <span className="block truncate text-white/50">{soldAll(row) ? "Sold all" : "None left"}</span>}
          <span aria-hidden className="mt-[5px] block h-[4px] bg-white/[0.08]">
            <span className="ml-auto block h-full bg-blood" style={{ width: `${Math.min((share / most) * 100, 100)}%` }} />
          </span>
        </>
      );
    },
  },
  { id: "worth", name: "Worth", least: 66, slim: 58, grow: 1, cell: ({ coins }, { price }) => (coins ? <Two top={dollars(price === null ? null : coins * price)} below={amount(coins)} /> : <Nobody />) },
  {
    id: "came", name: "Came", says: "How long after the first block of the coin", sort: "came", least: 74, grow: 1,
    cell: ({ came, marks }) => {
      if (!came) return marks.includes("sniper") ? <Two top="At once" below="first blocks" /> : <Nobody />;
      const { slots, ms } = came;
      if (slots === 0) return <Two top="Block 0" below="at launch" />;
      if (ms === null) return slots === null ? <Nobody /> : <Two top={times(slots, "block")} />;
      return <Two top={soon(ms, slots !== null)} below={slots !== null && slots < 1000 ? times(slots, "block") : undefined} />;
    },
  },
  {
    id: "profit", name: "Profit", sort: "profit", least: 76, slim: 65, grow: 1,
    cell: (row, { price, supply, since }) => {
      const made = profitOf(row, price, supply);
      return made?.all == null ? <Nobody /> : <Two top={signed(made.all)} below={percent(made.percent)} tone={made.all > 0 ? "text-up" : made.all < 0 ? "text-down" : "text-white/70"} says={`${madeSays(row.did, since)}${given(row.did)}`} />;
    },
  },
  {
    id: "bought", name: "Bought", sort: "bought", least: 72, grow: 1,
    cell: ({ did }, { since }) => {
      if (!did || did.buys === null) return <Nobody />;
      if (did.buys) return <Two top={least(unpriced(did.paid, did.bought) ?? dollars(did.paid), did.part)} below={times(did.buys, "buy", did.part)} says={leastSays(did.part, since)} />;
      return did.received ? <Two top={amount(did.received)} below="received" /> : <Nobody />;
    },
  },
  { id: "sold", name: "Sold", sort: "sold", least: 72, grow: 1, cell: ({ did }, { since }) => (did?.sells ? <Two top={least(unpriced(did.got, did.sold) ?? dollars(did.got), did.part)} below={times(did.sells, "sell", did.part)} says={leastSays(did.part, since)} /> : did?.sells === 0 && !did.part ? <None /> : <Nobody />) },
  {
    id: "entry", name: "Entry", says: "The market cap at which it bought on average", sort: "entry", least: 68, grow: 1,
    cell: ({ did }, { supply }) => {
      if (!did?.entry) return <Nobody />;
      const out = did.sold && did.got ? (did.got / did.sold) * supply : null;
      return <Two top={dollars(did.entry)} below={out ? `out ${dollars(out)}` : undefined} says={`Bought ${amount(did.bought)} at a market cap of ${dollars(did.entry)} on average${out ? `, sold at ${dollars(out)}` : ""}${given(did)}`} />;
    },
  },
  {
    id: "from", name: "Funded by", sort: "from", least: 96, grow: 1.2,
    cell: ({ from }, { now }) => (from ? <Two top={from.label ? <span className="font-medium">{from.label}</span> : <span className="font-mono tracking-tight">{short(from.by, 4)}</span>} below={[from.sol === null ? null : `${amount(from.sol)} SOL`, from.at === null ? null : ago(from.at, now)].filter(Boolean).join(", ")} /> : <Nobody />),
  },
  { id: "held", name: "Held", sort: "held", least: 58, grow: 0.8, cell: ({ did }, { now }) => (did?.first && !did.part ? <Two top={ago(did.first, now)} below={did.last && did.last > did.first ? `${ago(did.last, now)} ago` : undefined} /> : <Nobody />) },
  { id: "sol", name: "SOL", sort: "sol", least: 52, grow: 0.7, head: <span className="inline-flex items-center gap-1"><SolMark size={10} />SOL</span>, cell: ({ sol }) => (sol === null ? <Nobody /> : <span className="block truncate text-white/75">{amount(sol)}</span>) },
];

export const GAP = 10;
const TAIL = 18;
/** The most important ones first: as many of them as there is room for. */
const WEIGHT: Record<Whom, readonly string[]> = {
  holders: ["share", "profit", "worth", "bought", "sold", "entry", "from", "sol", "held"],
  traders: ["profit", "bought", "sold", "share", "entry", "worth", "from", "sol", "held"],
  early: ["came", "share", "profit", "bought", "sold", "entry", "worth", "from", "sol"],
};
/** In the holders' list it is the share that counts, in the others what they are about stands first. */
const ORDER: Record<Whom, readonly string[]> = { holders: [], traders: ["profit", "bought", "sold", "entry", "share", "worth"], early: ["came", "share", "profit"] };

/** The columns that fit into so many pixels. What is not known of anybody takes nobody's room. */
export function columnsFor(who: Whom, width: number, rows: readonly Row[] | null): Column[] {
  const known: Record<string, (row: Row) => unknown> = { from: ({ from }) => from, held: ({ did }) => did?.first && !did.part, entry: ({ did }) => did?.entry, bought: ({ did }) => did?.buys, sold: ({ did }) => did?.sells, profit: ({ did }) => did?.realized !== null && did, sol: ({ sol }) => sol !== null, came: ({ came, marks }) => came !== null || marks.includes("sniper") };
  const cut = (column: Column): Column => (width < 380 && column.slim ? { ...column, least: column.slim } : column);
  const [number, wallet, ...others] = [PLACE, WALLET, ...MORE].map(cut);
  let room = width - number.least - wallet.least - 2 * GAP - TAIL;
  const chosen = new Set<Column>();
  for (const id of WEIGHT[who]) {
    const column = others.find((one) => one.id === id)!;
    if (rows?.length && known[id] && !rows.some(known[id])) continue;
    if (column.least + GAP > room) break;
    room -= column.least + GAP;
    chosen.add(column);
  }
  const place = ({ id }: Column) => (ORDER[who].includes(id) ? ORDER[who].indexOf(id) : ORDER[who].length);
  return [number, wallet, ...others.filter((column) => chosen.has(column)).sort((a, b) => place(a) - place(b))];
}
export const templateOf = (columns: readonly Column[]) => `${columns.map(({ least, grow }) => (grow ? `minmax(${least}px,${grow}fr)` : `${least}px`)).join(" ")} ${TAIL}px`;
