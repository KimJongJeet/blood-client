/** The heart's side of Solana: one wallet and its coin on pump.fun. */
import { Keypair, PublicKey, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";
import type { Chain, Coin, Move, Sent } from "../types.ts";
import { Ledger, memo, MEMOS } from "./moves.ts";
import { Pump, type Look } from "./pump.ts";
import { Rpc } from "./rpc.ts";
import { Post } from "./send.ts";
import { dollarsFor, pictureOf } from "./web.ts";

export interface Options {
  rpc: string;
  /** Optional ordered failover list of RPC URLs. Falls back to `[rpc]` when omitted or empty. */
  rpcs?: string[];
  /** Optional Blood Node base URL for direct parallel QUIC submission via `POST /send`. */
  nodeUrl?: string | null;
  /** Optional `x-send-key` secret for Blood Node `POST /send`. */
  sendKey?: string | null;
  /** The wallet's key: its 64 bytes, or the same in base58. Without it nothing is ever signed. */
  secret: Uint8Array | string | null;
  wallet: string;
  /** Where a payout goes. The heart makes none any more. */
  owner: string;
  live: boolean;
}

/** How long a single `pump.look()` snapshot is reused across `coin`, `waiting`, `holdings`, and `room` on one beat. */
const LOOK_TTL_MS = 2_500;

interface CoinEntry {
  pump: Pump;
  ledger: Ledger;
  look: { at: number; value: Look } | null;
  looking: Promise<Look> | null;
  version: number;
}

/**
 * An account that does not have to exist. The block engine of Jito refuses every bundle that puts something in front of
 * a transaction that names an account like this, which is how a sandwich starts.
 */
const DO_NOT_FRONT = new PublicKey("jitodontfront111111111111111111111111111111");

export function connect({ rpc: url, rpcs, nodeUrl, sendKey, secret, wallet: address, owner: ownerAddress, live }: Options): Chain {
  const rpc = new Rpc(rpcs && rpcs.length > 0 ? rpcs : url);
  const wallet = new PublicKey(address);
  const owner = new PublicKey(ownerAddress);
  const keypair = secret ? Keypair.fromSecretKey(typeof secret === "string" ? bs58.decode(secret) : secret) : null;
  if (keypair && !keypair.publicKey.equals(wallet)) throw new Error("the key is not the one of the heart's wallet");
  const post = keypair && live ? new Post(rpc, keypair, nodeUrl ?? null, sendKey) : null;
  /** Only coins that are launched. */
  const coins = new Map<string, CoinEntry>();

  const find = async (mint: string) => {
    const known = coins.get(mint);
    if (known) return known;
    const pump = await Pump.find(rpc, new PublicKey(mint), wallet);
    if (!pump) return null;
    const found = coins.get(mint) ?? { pump, ledger: new Ledger(rpc, pump, wallet), look: null, looking: null, version: 0 };
    coins.set(mint, found);
    return found;
  };
  const the = async ({ mint }: Coin) => {
    const found = await find(mint);
    if (!found) throw new Error(`there is no coin at ${mint}`);
    return found;
  };

  const invalidate = (entry: CoinEntry) => {
    entry.version++;
    entry.look = null;
    entry.looking = null;
  };

  /** Reuses a recent look within `LOOK_TTL_MS` and deduplicates concurrent in-flight `pump.look()` calls. */
  const lookOf = (entry: CoinEntry): Promise<Look> => {
    const now = Date.now();
    if (entry.look && now >= entry.look.at && now - entry.look.at < LOOK_TTL_MS) return Promise.resolve(entry.look.value);
    if (entry.looking) return entry.looking;
    const version = entry.version;
    const pending = entry.pump.look().then(
      (value) => {
        if (entry.version === version) {
          entry.look = { at: Date.now(), value };
          if (entry.looking === pending) entry.looking = null;
        }
        return value;
      },
      (error) => {
        if (entry.looking === pending) entry.looking = null;
        throw error;
      },
    );
    entry.looking = pending;
    return pending;
  };

  /** Signs and sends. `none` is what it was when it landed and did nothing of its kind. */
  const send = async (coin: Coin, build: (pump: Pump, look: Look) => Promise<TransactionInstruction[]>, none: (tx: { signature: string; at: number }) => Move): Promise<Sent> => {
    if (!post) throw new Error("the heart is not live: it sends nothing");
    const entry = await the(coin);
    const { pump, ledger } = entry;
    // Always read fresh reserves and vault balances before quoting and signing.
    invalidate(entry);
    const [look, strays] = await Promise.all([pump.look(), pump.strays()]);
    const letter = await post.send([...pump.gather(strays), ...(await build(pump, look))], pump.mint);
    let settled: Promise<Move | "lost"> | null = null;
    const settle = async (): Promise<Move | "lost"> => {
      try {
        const tx = await post.settle(letter);
        invalidate(entry);
        if (tx === "lost" || tx.failed) return "lost";
        return ledger.add(tx) ?? none({ signature: tx.signature, at: tx.time ?? Date.now() });
      } catch (error) {
        settled = null;
        throw error;
      }
    };
    return { signature: letter.signature, settled: () => (settled ??= settle()) };
  };

  return {
    wallet: address,

    async coin(mint) {
      const found = await find(mint);
      if (!found) return null;
      const { pump } = found;
      const { curve, pool, supply, reserves, progress } = await lookOf(found);
      return {
        mint,
        name: pump.name,
        symbol: pump.symbol,
        image: pictureOf(pump.uri),
        creator: (pool?.coinCreator ?? curve.creator).toBase58(),
        quote: { mint: pump.pair.mint.toBase58(), symbol: pump.pair.symbol, decimals: pump.pair.decimals },
        decimals: pump.decimals,
        supply,
        stage: pool ? "pool" : "curve",
        progress,
        // Between the full curve and the pool nothing has a price. The last one is what the curve ended at.
        price: reserves.coins > 0n ? (Number(reserves.quote) / Number(reserves.coins)) * 10 ** (pump.decimals - pump.pair.decimals) : 0,
      };
    },

    async waiting(coin) {
      const { waiting } = await lookOf(await the(coin));
      return waiting.curve + waiting.curveVault + waiting.pool + waiting.poolVault;
    },

    async holdings(coin) {
      const entry = await the(coin);
      const { pump } = entry;
      const [look, strays, purse] = await Promise.all([lookOf(entry), pump.strays(), pump.pair.sol ? 0n : pump.purse()]);
      const stray = strays.reduce((sum, { amount }) => sum + amount, 0n);
      return { quote: (pump.pair.sol ? look.sol : purse) + stray, coins: look.coins, sol: look.sol };
    },

    async history(coin) {
      return (await the(coin)).ledger.read();
    },

    claim: (coin) =>
      send(
        coin,
        async (pump, look) => {
          const steps = await pump.claim(look);
          if (steps.length === 0) throw new Error("no creator fees wait");
          return steps;
        },
        (tx) => ({ ...tx, kind: "claim", received: 0n }),
      ),

    buy(coin, spend, least) {
      return send(
        coin,
        async (pump, look) => {
          if (!(least > 0 && least <= 1)) throw new Error("`least` is a share between 0 and 1");
          if (spend <= 0n) throw new Error("a buy spends something");
          if (!look.pool && look.curve.complete) throw new Error("the coin is on its way from its curve into its pool");
          const fair = pump.quote(look, spend);
          const enough = (fair * BigInt(Math.floor(least * 1e9))) / 1_000_000_000n;
          if (enough <= 0n) throw new Error("that is too little to buy anything");
          const guard = SystemProgram.transfer({ fromPubkey: wallet, toPubkey: wallet, lamports: 0 });
          guard.keys.push({ pubkey: DO_NOT_FRONT, isSigner: false, isWritable: false });
          return [...(await pump.buy(look, spend, enough)), guard, memo(MEMOS.buy)];
        },
        (tx) => ({ ...tx, kind: "buy", spent: 0n, bought: 0n }),
      );
    },

    async room(coin, share) {
      const entry = await the(coin);
      return entry.pump.room(await lookOf(entry), share);
    },

    pay(coin, amount) {
      return send(
        coin,
        async (pump) => {
          if (owner.equals(wallet)) throw new Error("the owner's wallet is the heart's own");
          if (amount <= 0n) throw new Error("a payout pays something");
          return [...pump.pay(owner, amount), memo(MEMOS.node)];
        },
        (tx) => ({ ...tx, kind: "node", paid: 0n }),
      );
    },

    dollars: ({ quote }) => dollarsFor(quote.mint, quote.symbol),
  };
}
