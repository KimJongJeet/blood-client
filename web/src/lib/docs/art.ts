import amm from "./amm.json" with { type: "json" };
import type { Slug } from "./chapters";
import sample from "./sample.json" with { type: "json" };

// The picture on a chapter's banner: the chapter's subject, laid out of blocks. The grid is 44 places wide
// and 13 high; a block is [column, row, how full it is, 0 to 1].

export const GRID = [44, 13] as const;
export type Cell = readonly [x: number, y: number, full: number];

const bytesOf = (text: string) => Buffer.from(text, "base64");
const cells = (count: number, place: (i: number) => Cell) => Array.from({ length: count }, (_, i) => place(i));

/** Bytes in rows from the left, a cell for each. */
const rows = (bytes: Uint8Array, columns: number, x: number, y: number): Cell[] =>
  Array.from(bytes, (byte, i): Cell => [x + (i % columns), y + Math.floor(i / columns), byte / 255]).filter(([, row]) => row < GRID[1]);

/** A tree that stands on its leaves. */
function tree(counts: readonly number[], step: number): Cell[] {
  const width = (counts[0] - 1) * step;
  const left = GRID[0] - 1 - width;
  let places = Array.from({ length: counts[0] }, (_, i) => left + i * step);
  return counts.flatMap((count, level) => {
    if (level) places = Array.from({ length: count }, (_, i) => (places[2 * i] + (places[2 * i + 1] ?? places[2 * i])) / 2);
    return places.slice(0, count).map((x): Cell => [x, GRID[1] - 1 - level * 2.4, 0.35 + (level / counts.length) * 0.65]);
  });
}

const whole = cells(GRID[0] * GRID[1], (i) => [i % GRID[0], Math.floor(i / GRID[0]), 0]);

export const ART: Record<Slug, () => Cell[]> = {
  // One process with everything going through it: a heart.
  "": () =>
    whole.flatMap(([x, y]): Cell[] => {
      const [u, v] = [(x - 33) / 6.6, (6 - y) / 5.6 + 0.12];
      const inside = (u * u + v * v - 1) ** 3 - u * u * v ** 3;
      return inside <= 0.02 ? [[x, y, 0.35 + Math.min(0.65, -inside * 0.9)]] : [];
    }),
  // 21 bytes there, 27 back.
  joining: () => [...cells(21, (i): Cell => [21 + i, 4, i === 20 ? 1 : 0.22]), ...cells(27, (i): Cell => [15 + i, 8, i > 7 && i < 15 ? 1 : 0.3])],
  // The pull request itself, most of it the filter.
  gossip: () => rows(bytesOf(sample.pull).subarray(77, 77 + 29 * 13), 29, 15, 0),
  // Blocks on their way, one beside the other. The older ones on the left are fuller.
  repair: () => cells(26 * 13, (i): Cell => [18 + (i % 26), Math.floor(i / 26), (((i % 26) * 7 + Math.floor(i / 26) * 5) % 13) / 13 < 1.25 - (i % 26) / 20 ? 0.9 : 0.12]),
  // The shred of this chapter.
  shreds: () => rows(bytesOf(sample.shred.bytes), 30, 14, 0),
  proof: () => tree([16, 8, 4, 2, 1], 1.8),
  "block-id": () => tree([14, 7, 4, 2, 1], 2),
  // Every entry of the block is a cell, fuller with more transactions.
  entries: () => sample.entries.map(([, kinds], i): Cell => [21 + (i % 23), Math.floor(i / 23) + 1, Math.min(1, 0.3 + (kinds as string).length * 0.28 - (kinds === "0" ? 0.12 : 0))]),
  // Many keys, one fits.
  leader: () => cells(29 * 13, (i): Cell => [15 + (i % 29), Math.floor(i / 29), i === 29 * 5 + 17 ? 1 : 0.12]),
  // Parallel directional QUIC streams converging onto a bright leader node column on the right.
  quic: () => {
    const out: Cell[] = [];
    const lanes = [2, 4, 6, 8, 10];
    for (let li = 0; li < lanes.length; li++) {
      const y = lanes[li];
      for (let x = 16; x <= 38; x++) {
        if ((x + li * 2) % 5 === 0 && x < 35) continue;
        const progress = (x - 16) / 22;
        const base = y === 6 ? 0.34 : 0.2;
        out.push([x, y, Number(Math.min(0.95, base + progress * 0.58).toFixed(2))]);
      }
    }
    // Funnel convergence steps leading into the leader column.
    const funnel: Cell[] = [
      [39, 3, 0.78], [39, 5, 0.88], [39, 6, 0.94], [39, 7, 0.88], [39, 9, 0.78],
      [40, 4, 0.86], [40, 5, 0.92], [40, 6, 0.98], [40, 7, 0.92], [40, 8, 0.86],
    ];
    out.push(...funnel);
    // Bright leader column on the far right.
    for (let y = 2; y <= 10; y++) {
      const dist = Math.abs(y - 6);
      const bright = dist <= 1 ? 1 : dist <= 3 ? 0.92 : 0.72;
      out.push([41, y, bright]);
      out.push([42, y, Number((bright * 0.92).toFixed(2))]);
    }
    return out;
  },
  // Three stacked tiers: thin bright L1 head bar, medium L2 sBPF execution block, dense full-width L3 NVMe matrix.
  "svm-state": () => {
    const out: Cell[] = [];
    // L1: thin bright live chain head bar.
    for (let x = 22; x <= 42; x++) {
      out.push([x, 1, x >= 40 ? 1 : x % 3 === 0 ? 0.96 : 0.82]);
    }
    // Vertical conduits from L1 to L2.
    for (const x of [26, 32, 38]) out.push([x, 2, 0.28]);
    // L2: medium-width sBPF execution block (rows 3..5).
    for (let y = 3; y <= 5; y++) {
      for (let x = 19; x <= 42; x++) {
        const edge = y === 3 || x === 19 || x === 42;
        const burst = (x * 5 + y * 3) % 7 === 0;
        out.push([x, y, edge ? 0.76 : burst ? 0.92 : 0.44]);
      }
    }
    // Vertical conduits from L2 to L3.
    for (const x of [21, 27, 33, 39]) out.push([x, 6, 0.26]);
    // L3: dense full-width RocksDB NVMe account matrix (rows 7..11).
    for (let y = 7; y <= 11; y++) {
      for (let x = 15; x <= 42; x++) {
        const shard = ((x - 15) * 11 + (y - 7) * 7) % 13;
        const full = shard < 2 ? 0.82 : shard < 6 ? 0.54 : shard < 10 ? 0.34 : 0.2;
        out.push([x, y, full]);
      }
    }
    return out;
  },
  // Bidirectional pulse wave: JSON-RPC request/response bars above and Geyser WebSocket streams below a shared bus.
  "rpc-api": () => {
    const out: Cell[] = [];
    for (let x = 16; x <= 41; x++) {
      const i = x - 16;
      // Central multiplexed bus.
      out.push([x, 6, i % 4 === 0 ? 0.96 : 0.38]);
      // Upper outbound/inbound JSON-RPC wave (rows 1..5).
      const up = 1 + Math.round((Math.sin(i * 0.55) * 0.5 + 0.5) * 3 + (i % 5 === 0 ? 1 : 0));
      for (let dy = 1; dy <= Math.min(5, up); dy++) {
        const tip = dy === Math.min(5, up);
        out.push([x, 6 - dy, tip ? 0.95 : Number((0.28 + (dy / 5) * 0.45).toFixed(2))]);
      }
      // Lower 6-stream Geyser WebSocket push wave (rows 7..11).
      const down = 1 + Math.round((Math.cos(i * 0.48 + 0.7) * 0.5 + 0.5) * 3 + ((i + 2) % 6 === 0 ? 1 : 0));
      for (let dy = 1; dy <= Math.min(5, down); dy++) {
        const tip = dy === Math.min(5, down);
        out.push([x, 6 + dy, tip ? 0.88 : Number((0.22 + (dy / 5) * 0.4).toFixed(2))]);
      }
    }
    // Gateway terminator on the right edge.
    for (let y = 2; y <= 10; y++) {
      out.push([42, y, y === 6 ? 1 : 0.78]);
    }
    return out;
  },
  // Stacked 5-transaction atomic bundle enclosed inside an angular crimson shield boundary.
  "jito-mev": () => {
    const out: Cell[] = [];
    const cx = 31;
    for (let y = 0; y <= 12; y++) {
      const half = y <= 6 ? 10 : Math.max(0, Math.round(10 * (1 - (y - 6) / 6)));
      const minX = cx - half;
      const maxX = cx + half;
      for (let x = minX; x <= maxX; x++) {
        const onTop = y === 0 && x >= cx - 9 && x <= cx + 9;
        const onWall = y >= 1 && y <= 6 && (x === minX || x === maxX);
        const onTaper = y >= 7 && (x === minX || x === maxX || x === minX + 1 || x === maxX - 1);
        if (onTop || onWall || onTaper) {
          out.push([x, y, y === 0 || x === minX || x === maxX ? 1 : 0.72]);
          continue;
        }
        // Five stacked atomic bundle transactions inside rows 2..6 (tx[4] = Jito tip highlight).
        if (y >= 2 && y <= 6 && x >= cx - 7 && x <= cx + 7) {
          const isTipRow = y === 6;
          const isBracket = x === cx - 7 || x === cx + 7;
          const txBar = isTipRow ? 0.96 : isBracket ? 0.86 : Number((0.52 + (y - 2) * 0.09).toFixed(2));
          out.push([x, y, txBar]);
        } else if (y >= 1 && y <= 10 && half > 1) {
          out.push([x, y, 0.14]);
        }
      }
    }
    return out;
  },
  // Multi-hop funding ancestry graph: root funder node branching into intermediate relays and linked wallet clusters.
  forensics: () => {
    const map = new Map<string, Cell>();
    const put = (x: number, y: number, full: number) => {
      if (x < 0 || x >= GRID[0] || y < 0 || y >= GRID[1]) return;
      const key = `${x},${y}`;
      const prev = map.get(key);
      if (!prev || full > prev[2]) map.set(key, [x, y, full]);
    };
    const link = (x0: number, y0: number, x1: number, y1: number, full: number) => {
      const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
      for (let i = 0; i <= steps; i++) {
        const t = steps === 0 ? 0 : i / steps;
        put(Math.round(x0 + (x1 - x0) * t), Math.round(y0 + (y1 - y0) * t), full);
      }
    };
    const node = (cx: number, cy: number, full: number) => {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (Math.abs(dx) + Math.abs(dy) <= 1) put(cx + dx, cy + dy, dx === 0 && dy === 0 ? full : Number((full * 0.65).toFixed(2)));
        }
      }
    };
    // Hop 1 edges: root funder -> 3 intermediate distributors.
    link(18, 6, 26, 2, 0.34);
    link(18, 6, 26, 6, 0.42);
    link(18, 6, 26, 10, 0.34);
    // Hop 2 edges: distributors -> 6 leaf wallets.
    link(26, 2, 36, 1, 0.32);
    link(26, 2, 36, 4, 0.38);
    link(26, 6, 36, 4, 0.45);
    link(26, 6, 36, 8, 0.38);
    link(26, 10, 36, 8, 0.32);
    link(26, 10, 36, 11, 0.32);
    // Coordinated block-0 cluster bridge between top leaf wallets.
    link(39, 1, 41, 4, 0.88);
    link(39, 4, 41, 8, 0.72);
    // Nodes layered on top so hubs stand out crisply.
    node(18, 6, 1);
    node(26, 2, 0.86);
    node(26, 6, 0.92);
    node(26, 10, 0.86);
    for (const [lx, ly, b] of [
      [36, 1, 0.9], [36, 4, 0.94], [36, 8, 0.82], [36, 11, 0.74],
      [41, 2, 0.96], [41, 5, 0.92], [41, 9, 0.78],
    ] as const) {
      put(lx, ly, b);
      put(lx + 1, ly, Number((b * 0.72).toFixed(2)));
    }
    return [...map.values()];
  },
  // Full up to the brim and no further.
  limits: () => cells(26 * 13, (i): Cell => [18 + (i % 26), Math.floor(i / 26), Math.floor(i / 26) < 4 ? 0.08 : 0.8]),
  // A pool under the curve it moves along.
  amm: () =>
    whole.flatMap(([x, y]): Cell[] => {
      const [u, v] = [x - 23, 13 - y];
      if (u < 0) return [];
      return u < 9 && v <= 5.6 ? [[x, y, 0.9]] : (u + 1) * v <= 50 ? [[x, y, 0.16]] : [];
    }),
  // What is paid, and its fee under the glass: three parts and one.
  "amm-fees": () => [
    ...cells(30 * 3, (i): Cell => [14 + (i % 30), 1 + Math.floor(i / 30), i % 30 === 29 ? 0.35 : 0.85]),
    ...cells(5, (i): Cell => [43 - i * 7.2, 4.4 + i * 0.75, 0.12]),
    ...cells(30 * 4, (i): Cell => [14 + (i % 30), 8 + Math.floor(i / 30), i % 30 < 22 ? 0.35 : i % 30 === 22 ? 0 : 1]),
  ],
  // A shield.
  "amm-safety": () =>
    whole.flatMap(([x, y]): Cell[] => {
      const [u, v] = [Math.abs(x - 33), (y - 1) / 11];
      if (v < 0) return [];
      const wide = v < 0.42 ? 7.4 : 7.4 * Math.sqrt(Math.max(0, 1 - ((v - 0.42) / 0.6) ** 2));
      return u <= wide ? [[x, y, u > wide - 1.6 || y === 1 ? 1 : 0.32]] : [];
    }),
  // The program's first bytes.
  sbpf: () => rows(bytesOf(amm.text), 30, 14, 0),
};
