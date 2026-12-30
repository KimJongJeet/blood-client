// The picture over every chapter: the scene of the page that shows the same thing at work. It lives on what our node hears
// right now, or on the block of these pages.

import { ARRIVALS_URL, Echo, readArrivals } from "../arrivals";
import type { Bank } from "../bank-types";
import type { Call } from "../calls";
import { atNode } from "../door";
import type { Live, NodeRow } from "../feed-types";
import type { Show } from "../panorama";
import type { Slug } from "./chapters";

export type Scene = {
  show: Show;
  /** What the node says every second. */
  hear?: (live: Live, nodes: NodeRow[], seconds: number) => void;
  /** What happens in it by itself, each so many seconds after it was there, and after how many it begins again. */
  play?: [after: number, run: (seconds: number) => void][];
  again?: number;
  /** An answer of our own that it lives on: where it is, how many seconds from one to the next, and whether it wants one now. */
  asks?: { at: string; every: number; wants?: () => boolean; take: (answer: unknown, seconds: number) => void };
};

/** The links of the chain of entries. */
const LINKS = 9;
/** What 4bUDr8VnHcBs2hiEWoL8qfc2Hn6gTCVXbTDYUn6fze6sXeTqjBvCPZRAEJCHj1jDttygj7xUh2DSiVo7gSndCD3E called, a buy at pump.fun:
 *  the program, the call it came out of, and what it used. */
const SWAP = ([
  ["account", null, 18_040], ["token", 0, 1_495], ["system", 0, 150], ["token", 0, 734], ["token", 0, 3_107],
  ["pump", null, 84_084], ["fees", 5, 3_363], ["token", 5, 2_977], ["system", 5, 600], ["pump", 5, 2_197],
] as const).map(([program, parent, units]): Call => ({ program, name: program, asked: null, did: null, units, deep: parent === null ? 0 : 1, parent, failed: false }));
/** Transactions of a block that is full to the eye. */
const FULL = 900;
/** The parts of a shred and their bytes. */
const SHRED = [["Signature", 64], ["Head", 24], ["Data", 963], ["Root before", 32], ["Merkle proof", 120]] as const;

export const SCENES: Record<Slug, () => Promise<Scene>> = {
  // One process with everything going through it: a heart that beats as hard as its traffic.
  "": async () => {
    const show = new (await import("../heartbeat")).Heartbeat();
    let seen = 0;
    return {
      show,
      hear: ({ at, rate }) => {
        if (at === seen) return;
        show.hear(rate, seen ? Math.min(Math.max(Math.round((at - seen) / 1000), 1), rate.length) : rate.length);
        seen = at;
      },
    };
  },
  // The road up to the castle, for everybody who wants to come in. On a phone the castle stands above the room.
  joining: async () => {
    const show = new (await import("../climb")).Road();
    const build = show.build.bind(show);
    show.build = (still, { room, ...place }) => build(still, { ...place, room: place.phone ? { ...room, top: room.top + 26 } : room });
    return { show };
  },
  gossip: async () => {
    const show = new (await import("../eyes")).Eyes();
    return {
      show,
      hear: ({ beats }, nodes, seconds) => {
        show.know(nodes);
        show.hear(beats.map(([id]) => id), seconds);
      },
    };
  },
  // The nodes that can be asked, and their answers on the way home.
  repair: async () => {
    const show = new (await import("../mast")).Mast();
    return {
      show,
      hear: ({ beats }, nodes, seconds) => {
        show.know(nodes);
        show.hear(beats, seconds);
      },
    };
  },
  // The shred of this chapter, cut into its parts.
  shreds: async () => {
    const [{ Scaffold }, { default: sample }] = await Promise.all([import("../scaffold"), import("./sample.json")]);
    const show = new Scaffold();
    const bytes = [...atob(sample.shred.bytes)].map((byte) => byte.charCodeAt(0).toString(16).padStart(2, "0"));
    const parts = SHRED.map(([name, size]): [string, string] => [name, bytes.splice(0, size).join("")]);
    return { show, play: [[0.1, (seconds) => show.cut(parts, seconds, false)]] };
  },
  proof: async () => {
    const show = new (await import("../forest")).Forest();
    show.plant([2 ** 26, 2 ** 23, 2 ** 21, 2 ** 20, ...Array.from({ length: 9 }, (_, i) => 2 ** (19 - (i % 4)))]);
    return { show, hear: () => show.flare(1) };
  },
  // A pane for every set of a block that just came in.
  "block-id": async () => {
    const show = new (await import("../rose")).Rose();
    let over = true;
    show.onEnd = () => void (over = true);
    return {
      show,
      asks: {
        at: atNode(ARRIVALS_URL),
        every: 1,
        wants: () => over,
        take: (answer) => {
          const next = readArrivals(answer).findLast(({ whole, first }) => whole !== null && first !== null);
          if (!next || next.slot === show.block?.slot) return;
          show.show(next);
          over = false;
        },
      },
    };
  },
  // A chain, looked at link by link. When all of them hold the way is free.
  entries: async () => {
    const show = new (await import("../bridge")).Bridge();
    show.hang(LINKS);
    const links = Array.from({ length: LINKS }, (_, i): [number, () => void] => [3 + i * 0.35, () => show.look(i, true)]);
    return { show, play: [[0, () => show.raise()], ...links, [3.4 + LINKS * 0.35, () => show.end("proven")]], again: 17 };
  },
  // The leader on the summit hands every one its piece.
  leader: async () => ({ show: new (await import("../beacons")).Beacons(64, 32) }),
  quic: async () => ({ show: new (await import("../liftoff")).Liftoff() }),
  "svm-state": async () => {
    const show = new (await import("../mill")).Mill();
    let last = 0;
    return {
      show,
      hear: ({ blocks }) => {
        const fresh = blocks.filter(([slot]) => slot > last);
        if (!fresh.length) return;
        show.blocks((last ? fresh : fresh.slice(-1)).map((block) => Math.min(block[4] / FULL, 1)));
        last = blocks.at(-1)![0];
      },
    };
  },
  "rpc-api": async () => {
    const show = new (await import("../tower")).Tower();
    let last = 0;
    return {
      show,
      hear: ({ slot }) => {
        if (slot !== last) show.block((last = slot));
      },
    };
  },
  // A swap runs through the cellars, where nobody sees it: a chamber for every program it calls.
  "jito-mev": async () => {
    const show = new (await import("../catacombs")).Catacombs();
    return { show, play: [[0, () => show.dig(SWAP, true)]], again: 16 };
  },
  // One block under the glass, long enough to fill it.
  forensics: async () => {
    const show = new (await import("../lens")).Lens();
    let next = 0;
    return {
      show,
      hear: ({ block }, _, seconds) => {
        if (!block || seconds < next) return;
        next = seconds + 8.5;
        show.pour(block, seconds, false);
      },
    };
  },
  amm: async () => ({ show: new (await import("../fountain")).Fountain() }),
  // The house's quarter of every fee, as what it buys.
  "amm-fees": async () => {
    const show = new (await import("@/components/bank/coldroom")).ColdRoom();
    return { show, asks: { at: "/api/bank", every: 10, take: (answer, seconds) => show.know(answer as Bank, seconds) } };
  },
  "amm-safety": async () => {
    const show = new (await import("../vault")).Vault();
    show.hold("wallet", 25_000, 0);
    return { show };
  },
  // Three steps, one after the other: what Blood prints, what LLVM makes of it, and what Solana runs.
  sbpf: async () => {
    const show = new (await import("../laboratory")).Laboratory(true);
    return { show, again: 15, play: [[0, () => show.empty()], ...[0, 1, 2].flatMap((i): NonNullable<Scene["play"]> => [[0.8 + i * 1.6, () => show.tell(i, "works")], [2 + i * 1.6, () => show.tell(i, "done")]])] };
  },
  // Whatever comes off the network rains down, and the glass has a brim.
  limits: async () => {
    const show = new (await import("../downpour")).Downpour();
    show.hold(0.4);
    const echo = new Echo(2.4);
    return {
      show,
      asks: {
        at: atNode(ARRIVALS_URL),
        every: 1.1,
        take: (answer, seconds) => {
          const arrivals = readArrivals(answer);
          if (!arrivals.length) return;
          echo.hear(arrivals, seconds);
          show.hear(arrivals, echo);
        },
      },
    };
  },
};
