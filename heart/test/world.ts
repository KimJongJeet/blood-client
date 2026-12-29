// A pretend chain with pretend troubles. It keeps its own accounts and writes down every rule that a heart breaks.
import { mock } from "node:test";
import { total } from "../src/book.ts";
import { Heart } from "../src/heart.ts";
import { RESERVE, type Settings } from "../src/settings.ts";
import type { Chain, Coin, Move, Sent } from "../src/types.ts";

export const START = Date.UTC(2026, 11, 26, 12);
export const SOL = 1_000_000_000n;
export const sol = (amount: number): bigint => BigInt(Math.round(amount * 1e9));
const WALLET = "HeartWa11et";
const MINT = "B1oodCoin";
/** The network fee of a transaction, and what the accounts cost that the first buy opens. */
const FEE = 205_000n;
const RENT = 4_100_000n;

/** Shares of all answers or moves, 0 to 1. */
export interface Trouble {
  /** Answers that are an error, never come, take up to 40 seconds, or are up to 30 seconds old. */
  fails: number;
  silent: number;
  slow: number;
  old: number;
  /** Moves that throw before they are signed, throw although they are on their way, never land, or land and fail. */
  refused: number;
  unsure: number;
  dropped: number;
  failing: number;
}
export const CALM: Trouble = { fails: 0, silent: 0, slow: 0, old: 0, refused: 0, unsure: 0, dropped: 0, failing: 0 };
export const STORM: Trouble = { fails: 0.08, silent: 0.02, slow: 0.05, old: 0.15, refused: 0.1, unsure: 0.1, dropped: 0.15, failing: 0.15 };

interface Flight {
  signature: string;
  kind: Move["kind"];
  amount: bigint;
  outcome: Move | "lost" | null;
}
interface Snapshot {
  at: number;
  launched: boolean;
  stage: Coin["stage"];
  sol: bigint;
  waiting: bigint;
  coins: bigint;
  moves: number;
}

const never = new Promise<never>(() => {});
const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export class World {
  trouble: Trouble = { ...CALM };
  launched = false;
  stage: Coin["stage"] = "curve";
  creator = WALLET;
  quote = { mint: "So11111111111111111111111111111111111111112", symbol: "SOL", decimals: 9 };
  usd = 180;
  /** What one buy may spend. */
  room = sol(1.4);
  /** The price runs away from every buy, so all of them land and fail. */
  runaway = false;
  /** Fees that show and cannot be collected. */
  stuck = 0n;
  /** How far the history is behind. Infinity: it does not answer at all. */
  behind = 0;
  /** The wallet's SOL that has nothing to do with fees, and all it has. */
  other: bigint;
  sol: bigint;
  waiting = 0n;
  coins = 0n;
  networkFees = 0n;
  readonly moves: Move[] = [];
  readonly flights: Flight[] = [];
  /** Rules that were broken. Has to stay empty. */
  readonly broken: string[] = [];
  readonly lines: string[] = [];
  /** What each buy wanted to spend. */
  readonly buys: bigint[] = [];
  readonly #past: Snapshot[] = [];
  #seed: number;

  constructor(seed = 1, other = sol(1)) {
    this.#seed = seed;
    this.other = other;
    this.sol = other;
    this.#remember();
  }

  chance(share: number): boolean {
    return share > 0 && this.random(0, 1) < share;
  }

  random(from: number, to: number): number {
    this.#seed = (this.#seed + 0x6d2b79f5) | 0;
    let t = Math.imul(this.#seed ^ (this.#seed >>> 15), 1 | this.#seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return from + (((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * (to - from);
  }

  launch(): void {
    this.launched = true;
    this.#remember();
  }

  graduate(): void {
    this.stage = "pool";
    this.#remember();
  }

  trade(fee: bigint): void {
    this.waiting += fee;
    this.#remember();
  }

  /** Anybody may trigger a collect. */
  collectedByOthers(): void {
    this.#land({ signature: `others-${this.moves.length}`, kind: "claim", amount: 0n, outcome: null }, false);
  }

  /** What the chain has from the time when half of the fees went to the owner. */
  halved(fees: bigint): void {
    const at = Date.now();
    this.moves.push({ signature: "old-claim", at, kind: "claim", received: fees }, { signature: "old-payout", at, kind: "node", paid: fees / 2n });
    this.sol += fees / 2n;
    this.#remember();
  }

  /** A heart of its own, and a way to end it as if the process had died. */
  heart(settings: Partial<Settings> = {}): { heart: Heart; run: Promise<unknown>; cut(): void } {
    const line = { cut: false };
    const heart = new Heart(this.#connect(line), { rpc: "http://localhost", rpcs: ["http://localhost"], nodeUrl: null, secret: new Uint8Array(64), wallet: WALLET, coin: MINT, owner: "0wner", live: true, share: 0.1, port: 0, host: "", ...settings }, (text) => {
      if (!line.cut) this.lines.push(text);
    });
    return { heart, run: heart.run().catch((error: unknown) => error), cut: () => void (line.cut = true) };
  }

  get due(): { earned: bigint; buys: bigint } {
    const { earned, spent, paid } = total(this.moves);
    return { earned, buys: earned - paid - spent };
  }

  #remember(): void {
    const { launched, stage, waiting, coins, moves } = this;
    this.#past.push({ at: Date.now(), launched, stage, sol: this.sol, waiting, coins, moves: moves.length });
  }

  async #answer<T>(line: { cut: boolean }, pick: (then: Snapshot) => T): Promise<T> {
    const { silent, slow, fails, old } = this.trouble;
    if (line.cut || this.chance(silent)) return never;
    await wait(this.chance(slow) ? this.random(5_000, 40_000) : this.random(20, 300));
    if (line.cut) return never;
    if (this.chance(fails)) throw new Error("the node is busy");
    const at = Date.now() - (this.chance(old) ? this.random(1_000, 30_000) : this.random(0, 500));
    return pick(this.#past.findLast((one) => one.at <= at) ?? (this.#past[0] as Snapshot));
  }

  #coin({ stage }: Snapshot): Coin {
    return {
      mint: MINT, name: "Blood", symbol: "BLOOD", image: null, creator: this.creator, quote: this.quote,
      decimals: 6, supply: 1_000_000_000_000_000n, stage, progress: stage === "pool" ? 1 : 0.4, price: 5e-8,
    };
  }

  #connect(line: { cut: boolean }): Chain {
    return {
      wallet: WALLET,
      coin: () => this.#answer(line, (then) => (then.launched ? this.#coin(then) : null)),
      waiting: () => this.#answer(line, (then) => then.waiting + this.stuck),
      holdings: () => this.#answer(line, (then) => ({ quote: then.sol, coins: then.coins, sol: then.sol })),
      history: () =>
        this.#answer(line, (then) => {
          if (this.behind === Infinity) throw new Error("no history");
          return this.moves.slice(0, then.moves).filter(({ at }) => at <= Date.now() - this.behind);
        }),
      room: () => this.#answer(line, () => this.room),
      dollars: () => this.#answer(line, () => this.usd),
      claim: () => this.#send(line, "claim", 0n),
      buy: (coin, spend) => this.#send(line, "buy", spend, coin.stage),
      pay: async () => {
        this.broken.push("it wanted to pay the owner");
        throw new Error("no payouts");
      },
    };
  }

  async #send(line: { cut: boolean }, kind: Move["kind"], amount: bigint, stage = this.stage): Promise<Sent> {
    const { refused, unsure, dropped, failing } = this.trouble;
    await wait(this.random(200, 1_500));
    if (line.cut) return never;
    if (this.chance(refused) || stage !== this.stage) throw new Error("the simulation failed");
    if (this.flights.some((one) => one.kind === kind && one.outcome === null)) this.broken.push(`a second ${kind} while one is on its way`);
    if (kind === "buy") this.buys.push(amount);
    const flight: Flight = { signature: `${kind}-${this.flights.length}`, kind, amount, outcome: null };
    this.flights.push(flight);
    if (this.chance(dropped)) setTimeout(() => (flight.outcome = "lost"), this.random(60_000, 90_000));
    else setTimeout(() => this.#land(flight, this.chance(failing) || (kind === "buy" && this.runaway)), this.chance(0.1) ? this.random(5_000, 55_000) : this.random(400, 4_000));
    if (this.chance(unsure)) throw new Error("the line broke");
    return { signature: flight.signature, settled: () => this.#settled(line, flight) };
  }

  async #settled(line: { cut: boolean }, flight: Flight): Promise<Move | "lost"> {
    for (;;) {
      await wait(400);
      if (line.cut) return never;
      if (this.chance(this.trouble.fails)) throw new Error("nobody says what became of it");
      if (flight.outcome) return flight.outcome;
    }
  }

  #land(flight: Flight, fails: boolean): void {
    const { signature, kind, amount } = flight;
    const ours = !signature.startsWith("others");
    if (ours) {
      this.sol -= FEE;
      this.networkFees += FEE;
    }
    if (fails || (kind !== "claim" && this.sol < amount)) {
      this.#remember();
      flight.outcome = "lost";
      return;
    }
    const base = { signature, at: Math.floor(Date.now() / 1_000) * 1_000 };
    let move: Move;
    if (kind === "claim") {
      move = { ...base, kind, received: this.waiting };
      this.sol += this.waiting;
      this.waiting = 0n;
    } else if (kind === "buy") {
      if (!this.coins) {
        this.sol -= RENT;
        this.networkFees += RENT;
      }
      move = { ...base, kind, spent: amount, bought: amount * 20n };
      this.sol -= amount;
      this.coins += amount * 20n;
    } else {
      move = { ...base, kind, paid: amount };
      this.sol -= amount;
    }
    this.moves.push(move);
    this.#remember();
    flight.outcome = move;

    const { earned, spent, paid } = total(this.moves);
    if (spent + paid > earned) this.broken.push(`buys took ${spent} of ${earned - paid}`);
    if (this.sol < this.other - this.networkFees) this.broken.push(`other SOL was touched: ${this.sol} of ${this.other}`);
    if (kind !== "claim" && this.sol < RESERVE) this.broken.push(`only ${this.sol} lamports are left for network fees`);
  }
}

/** Lets pretend time go by. Everything that waits runs in between. */
export async function pass(ms: number, step = 100): Promise<void> {
  for (let gone = 0; gone < ms; gone += step) {
    mock.timers.tick(step);
    await new Promise((done) => setImmediate(done));
  }
}
