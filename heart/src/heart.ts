// The loop: look, collect, buy. It moves the owner's money, so every doubt ends in "later", never in a guess.
//
// - What is due comes out of the book alone, and the book holds confirmed transactions only. Other SOL in the wallet
//   is not in it, so it cannot be spent.
// - The book never forgets. A node that is behind cannot take back what was seen once.
// - One move at a time. When nobody can say what became of a move, its kind rests until it has landed or died.
//   After a start that goes for all of them: an earlier heart may have sent something in its last second.
import { bank, type Bank, type State } from "./bank.ts";
import { due, total } from "./book.ts";
import {
  COSTS, FUEL, LEAST, limits, LONGEST_REST, LOOK, paysInSol, QUIET, RESERVE, SEARCH, SHARE, SOON, STUCK, type Settings,
} from "./settings.ts";
import type { Chain, Coin, Move } from "./types.ts";

/** What to do next. `quote` is what the wallet had of the pair's coin when that was decided. */
type Step = { quote: bigint } & ({ kind: "claim" } | { kind: "buy"; amount: bigint });
type Kind = Step["kind"];
type Holdings = Awaited<ReturnType<Chain["holdings"]>>;

const NAMES = { claim: "Collecting", buy: "The buy" } as const;

/** How long a question may take. A history can be long after a start. */
const ANSWER = 20_000;
const HISTORY = 180_000;
/** So long a node may be behind with what the wallet holds. */
const BEHIND = 60_000;
/** The same trouble is told again after this long. */
const REPEAT = 600_000;

/** A move that never answers. Only a new start makes sure that nothing of it goes out later. */
export class Stuck extends Error {}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const smallest = (...amounts: bigint[]) => amounts.reduce((a, b) => (b < a ? b : a));
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function within<T>(ms: number, what: string, ask: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, fail) => {
    timer = setTimeout(() => fail(new Error(`${what}: no answer in ${ms / 1000} seconds`)), ms);
  });
  try {
    return await Promise.race([(async () => ask())(), late]);
  } finally {
    clearTimeout(timer);
  }
}

export class Heart {
  readonly #chain: Chain;
  readonly #settings: Settings;
  readonly #log: (line: string) => void;

  /** Every move ever seen, and the signatures of those this heart sent itself. */
  readonly #moves = new Map<string, Move>();
  readonly #own = new Set<string>();
  /** The history was read once. */
  #opened = false;
  /** From when on each kind of move is allowed. None is before the first answer that shows what was sent so far. */
  readonly #ready: Record<Kind, number> = { claim: Infinity, buy: Infinity };
  /** What the wallet has at most since this heart's last move. A node that is behind still shows more. */
  #purse = { quote: 0n, until: 0 };
  /** Moves of each kind in a row that came to nothing. */
  readonly #misses: Record<Kind, number> = { claim: 0, buy: 0 };
  readonly #told = new Map<string, number>();
  /** What the site sees. The amounts in it always come from one look. */
  #state: State = { coin: null, usd: 0, moves: [], waiting: 0n, held: 0n, at: 0 };

  constructor(chain: Chain, settings: Settings, log: (line: string) => void) {
    this.#chain = chain;
    this.#settings = settings;
    this.#log = log;
  }

  get bank(): Bank {
    return bank(this.#state);
  }

  /** Beats until a move gets stuck. No other trouble ends it. */
  async run(): Promise<never> {
    for (;;) {
      let rest = LOOK;
      try {
        rest = await this.beat();
      } catch (error) {
        if (error instanceof Stuck) throw error;
        this.#complain(reason(error));
        if (!this.#state.coin) rest = SEARCH;
      }
      await sleep(rest);
    }
  }

  /** One look and at most one move. Answers how long to wait for the next. */
  async beat(): Promise<number> {
    const begun = Date.now();
    const coin = await this.#find();
    if (!coin) return SEARCH;
    const holdings = await this.#look(coin);
    const step = await this.#next(coin, holdings);
    if (!step) return Math.max(SEARCH, LOOK - (Date.now() - begun));
    await this.#make(coin, step);
    return SOON;
  }

  async #find(): Promise<Coin | null> {
    const coin = await within(ANSWER, "The coin", () => this.#chain.coin(this.#settings.coin));
    if (!coin) {
      if (this.#state.coin) throw new Error("The chain does not know the coin any more: this node is behind.");
      if (this.#ready.claim === Infinity) this.#rest(QUIET);
      this.#state = { ...this.#state, at: Date.now() };
      return null;
    }
    if (!this.#state.coin) {
      this.#log(`${coin.name} (${coin.symbol}) is launched: ${coin.mint}, paired with ${coin.quote.symbol}.`);
      // First the price, so that the site never shows a market cap of nothing.
      await this.#price(coin);
    }
    this.#state = { ...this.#state, coin };
    return coin;
  }

  /** Reads everything. Throws when a part is missing, because a move needs all of it. */
  async #look(coin: Coin): Promise<Holdings> {
    if (coin.creator !== this.#chain.wallet) this.#complain(`The creator fees of the coin go to ${coin.creator}, not to this wallet.`);
    const [, waiting, holdings] = await Promise.all([
      this.#price(coin),
      within(ANSWER, "The waiting fees", () => this.#chain.waiting(coin)),
      within(ANSWER, "The holdings", () => this.#chain.holdings(coin)),
      this.#read(coin),
    ]);
    const moves = [...this.#moves.values()].sort((a, b) => a.at - b.at);
    this.#state = { ...this.#state, moves, waiting, held: holdings.coins, at: Date.now() };
    return holdings;
  }

  /** The price stays as it was when nobody can say it. */
  async #price(coin: Coin): Promise<void> {
    try {
      const usd = await within(ANSWER, "The dollar price", () => this.#chain.dollars(coin));
      if (usd > 0) this.#state = { ...this.#state, usd };
    } catch (error) {
      this.#complain(reason(error));
    }
  }

  async #read(coin: Coin): Promise<void> {
    const history = await within(HISTORY, "The history", () => this.#chain.history(coin));
    const strange = history.filter(({ kind, signature }) => kind !== "claim" && !this.#moves.has(signature) && !this.#own.has(signature));
    for (const move of history) this.#moves.set(move.signature, move);
    // Counted from here: as long as no node answered, nobody could see what an earlier heart sent.
    if (this.#ready.claim === Infinity) this.#rest(QUIET);
    // Another heart is at it, during a deploy for example. More of its moves may be on their way.
    else if (this.#opened && strange.length) {
      this.#rest(QUIET);
      this.#log(`Not seen through by this heart: ${strange.map(({ signature }) => signature).join(", ")}. It waits until nothing more can come.`);
    }
    this.#opened = true;
  }

  #rest(ms: number): void {
    const until = Date.now() + ms;
    for (const kind of ["claim", "buy"] as const) {
      this.#ready[kind] = this.#ready[kind] === Infinity ? until : Math.max(this.#ready[kind], until);
    }
  }

  async #next(coin: Coin, holdings: Holdings): Promise<Step | null> {
    if (!this.#settings.live) return null;
    const from = limits(coin, this.#state.usd);
    if (!from) return null;
    if (holdings.sol < FUEL) {
      this.#complain(`The wallet has ${this.#text(holdings.sol, 9)} SOL. That is too little for network fees.`);
      return null;
    }
    const now = Date.now();
    const quote = now < this.#purse.until ? smallest(holdings.quote, this.#purse.quote) : holdings.quote;
    const open = (kind: Kind) => now >= this.#ready[kind];
    if (open("claim") && this.#state.waiting >= from.claim) return { kind: "claim", quote };

    const buys = due(total(this.#moves.values()));
    if (!open("buy") || buys < from.buy) return null;
    const [free, costs] = paysInSol(coin) ? [quote - RESERVE, COSTS] : [quote, 0n];
    const amount = smallest(smallest(buys, free) - costs, await this.#room(coin));
    return amount >= from.buy / 10n ? { kind: "buy", quote, amount } : null;
  }

  /** Nothing while nobody can say it, between curve and pool for example. */
  async #room(coin: Coin): Promise<bigint> {
    try {
      return await within(ANSWER, "The room for a buy", () => this.#chain.room(coin, this.#settings.share));
    } catch (error) {
      this.#complain(reason(error));
      return 0n;
    }
  }

  async #make(coin: Coin, step: Step): Promise<void> {
    const { kind } = step;
    let outcome: Move | "lost";
    try {
      outcome = await this.#follow(coin, this.#send(coin, step));
    } catch (error) {
      if (error instanceof Stuck) throw error;
      // It may be on its way all the same. The history shows it once it has landed.
      this.#ready[kind] = Date.now() + QUIET + this.#pause(kind);
      throw new Error(`${NAMES[kind]} failed: ${reason(error)}`);
    }
    if (outcome !== "lost") this.#moves.set(outcome.signature, outcome);
    const change = outcome === "lost" ? 0n : outcome.kind === "claim" ? outcome.received : outcome.kind === "buy" ? -outcome.spent : -outcome.paid;
    if (outcome === "lost" || change === 0n) {
      const pause = this.#pause(kind);
      this.#ready[kind] = Date.now() + pause;
      this.#log(`${NAMES[kind]} came to nothing. The next try is in ${pause / 1_000} seconds.`);
      return;
    }
    this.#misses[kind] = 0;
    this.#purse = { quote: step.quote + change, until: Date.now() + BEHIND };
    // One look in between: a node that is a little behind still shows the fees that were just collected.
    this.#ready[kind] = Date.now() + LOOK;
    this.#log(this.#sentence(coin, outcome));
  }

  async #send(coin: Coin, step: Step): Promise<Move | "lost"> {
    const chain = this.#chain;
    const sent = step.kind === "claim" ? await chain.claim(coin) : await chain.buy(coin, step.amount, LEAST);
    this.#own.add(sent.signature);
    for (;;) {
      try {
        return await sent.settled();
      } catch (error) {
        // Not knowing is not the same as lost.
        this.#complain(`${NAMES[step.kind]} is on its way: ${reason(error)}`);
        await sleep(SOON);
      }
    }
  }

  /** Waits for a move and keeps the price fresh meanwhile. The amounts stand still until it is through. */
  async #follow<T>(coin: Coin, moving: Promise<T>): Promise<T> {
    const until = Date.now() + STUCK;
    const over = moving.then(() => true, () => true);
    while (Date.now() < until) {
      if (await Promise.race([over, sleep(LOOK).then(() => false)])) return moving;
      await Promise.all([this.#find(), this.#price(coin)]).catch(() => {});
    }
    throw new Stuck(`A move has no answer after ${STUCK / 60_000} minutes. The heart starts over.`);
  }

  #pause(kind: Kind): number {
    return Math.min(LOOK * 2 ** this.#misses[kind]++, LONGEST_REST);
  }

  #complain(line: string): void {
    const now = Date.now();
    if (now - (this.#told.get(line) ?? -Infinity) < REPEAT) return;
    if (this.#told.size >= 100) this.#told.clear();
    this.#told.set(line, now);
    this.#log(line);
  }

  #text(amount: bigint, decimals: number): string {
    return (Number(amount) / 10 ** decimals).toLocaleString("en-US", { maximumFractionDigits: 5 });
  }

  #sentence(coin: Coin, move: Move): string {
    const quote = (amount: bigint) => `${this.#text(amount, coin.quote.decimals)} ${coin.quote.symbol}`;
    if (move.kind === "claim") return `Collected ${quote(move.received)} of creator fees: ${move.signature}`;
    if (move.kind === "node") return `Paid ${quote(move.paid)} for the node: ${move.signature}`;
    return `Bought ${this.#text(move.bought, coin.decimals)} ${coin.symbol} for ${quote(move.spent)}: ${move.signature}`;
  }
}
