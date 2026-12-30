// The cold room of /bank. Every bag is one of the last hundred buys, the newest hang in front. The next one fills under the
// pipe, and once it is full it rides along the rail to the others. Somebody waits there for his share.

import type { Bank } from "@/lib/bank-types";
import type { Place, Show } from "@/lib/panorama";
import { type Field, mix, noise } from "@/lib/pixels";
import { bloodBag } from "./bag";

export type Buy = Bank["buys"][number];
type Hung = { buy: Buy; row: number; x: number; y: number; w: number; h: number };

/** How far away every row hangs. */
const ROWS = [1.12, 1.6, 2.2, 3, 4, 5.3, 7];
/** What the bags of every row are drawn with: plastic, its edge, blood, its surface, the label and the cross on it. */
const TONES = [[12, 11, 8, 10, 13, 8], [11, 10, 7, 9, 13, 8], [10, 8, 7, 9, 12, 7], [8, 7, 6, 8, 11, 6], [7, 6, 5, 7, 10, 5], [6, 5, 5, 7, 8, 5], [5, 4, 4, 6, 7, 4]];
/** Seconds a bag rides to its place. */
const RIDE = 1.6;

/** The one who waits: "#" his cape, "f" his face, "e" his eyes, "w" his shirt, "c" the lining. */
const GUEST = [
  "......#####......",
  ".....#######.....",
  ".....#######.....",
  ".....ff#f#ff.....",
  ".#...fffffff...#.",
  ".##..feefeef..##.",
  ".###.fffffff.###.",
  "..###.f###f.###..",
  "..c###.fff.###c..",
  "..cc###www###cc..",
  "...c###www###c...",
  "...####w#w####...",
  "...####www####...",
  "..#####www#####..",
  "..#####w#w#####..",
  "..######w######..",
  "..#############..",
  ".####c#####c####.",
  ".####c#####c####.",
  ".###cc#####cc###.",
  ".###cc#####cc###.",
  "####cc#####cc####",
  "####cc##.##cc####",
  "###ccc##.##ccc###",
  "###cc.##.##.cc###",
  "##ccc.##.##.ccc##",
  "##cc..##.##..cc##",
  "#cc..###.###..cc#",
];
const DRESS: Record<string, number> = { "#": 0, f: 12, e: 8, w: 13, c: 6 };

export class ColdRoom implements Show {
  glow = 0;
  stale = false;
  drops = 0;
  private buys: Buy[] = [];
  private hung: Hung[] = [];
  private claim = "";
  /** What has come together for the next buy, and how much of it the picture shows by now. */
  private share = 0;
  private level = 0;
  private middle = 1;
  private station: Omit<Hung, "buy" | "row"> = { x: 0, y: 0, w: 0, h: 0 };
  private pipe = { x: 0, y: 0 };
  private guest = { x: 0, y: 0 };
  /** When the newest bag began its ride, and until when the pipe runs fast. */
  private left = -9;
  private rush = -9;
  private held = -1;
  private width = 1;

  sky() {
    return false;
  }

  /** What the bank says. */
  know({ buys, claims, next }: Bank, seconds: number) {
    if (buys[0]?.[0] !== this.buys[0]?.[0]) {
      if (this.buys.length) [this.left, this.level] = [seconds, 0];
      this.stale = true;
    }
    if (this.claim && claims[0] && claims[0][0] !== this.claim) [this.rush, this.drops] = [seconds + 5, 7];
    this.claim = claims[0]?.[0] ?? "";
    this.buys = buys;
    const sizes = buys.map(([, , spent]) => spent).sort((a, b) => a - b);
    this.middle = sizes[sizes.length >> 1] || 1;
    this.share = next.needs ? Math.min(next.has / next.needs, 1) : 0;
  }

  /** How full a bag is: the more was spent, the fuller. */
  private full([, , spent]: Buy) {
    return Math.min(Math.max(0.5 + 0.32 * Math.log10(spent / this.middle), 0.2), 1);
  }

  /** The buy whose bag is at a place in the picture. */
  at(x: number, y: number): { buy: Buy; x: number; y: number; h: number } | null {
    this.held = this.hung.findIndex((bag) => x >= bag.x - 1 && x <= bag.x + bag.w && y >= bag.y - 2 && y <= bag.y + bag.h + 2);
    const bag = this.hung.at(this.held < 0 ? this.hung.length : this.held);
    return bag ? { buy: bag.buy, x: bag.x + bag.w / 2, y: bag.y, h: bag.h } : null;
  }

  leave() {
    this.held = -1;
  }

  /** Pixels across the picture. */
  get across() {
    return this.width;
  }

  build(still: Field, { words, room, phone }: Place) {
    const { width, height } = still;
    this.width = width;
    const top = phone ? room.top + 2 : 0;
    const eye = Math.round(top + (height - top) * (phone ? 0.62 : 0.66));
    const [up, down] = [eye - top, height - eye];
    const aisle = Math.round(room.left + (room.right - room.left) * (phone ? 0.77 : 0.64));
    const deep = room.bottom - room.top;
    this.station = { x: room.left + (phone ? 2 : 4), y: Math.round(room.top + deep * (phone ? 0.11 : 0.07)), w: Math.round(deep * 0.25), h: Math.round(deep * 0.36) };
    this.pipe = { x: this.station.x + (this.station.w >> 1), y: phone ? room.top + 5 : 0 };
    const kept = [words, { left: this.station.x - 3, top: this.station.y - 9, right: this.station.x + this.station.w + 3, bottom: this.station.y + this.station.h + 8 }];
    const clear = (x: number, y: number, w: number, h: number) => kept.every(({ left, top, right, bottom }) => x + w < left - 2 || x > right + 2 || y + h < top - 2 || y > bottom + 2);

    // Light comes in through a door at the end of the aisle, and lies on the tiles.
    for (let y = top; y < height; y++) for (let x = 0; x < width; x++) {
      const far = Math.hypot((x - aisle) * 0.75, y - eye);
      let ink = 0.7 + 5.2 * Math.exp(-far / (up * 0.3));
      if (y > eye) {
        const depth = down / (y - eye);
        const [u, v] = [((x - aisle) * depth) / down, depth];
        const tile = (Math.floor(u * 2.6 + 200) + Math.floor(Math.log2(v) * 3.2 + 40)) & 1;
        ink = 0.6 + tile * 0.9 + 4.6 * Math.exp(-((u / 0.34) ** 2)) * Math.min(depth / 2.2, 1) + 3 * Math.exp(-(y - eye) / (down * 0.16));
      }
      still.dot(x, y, mix(ink, x, y));
    }
    this.hung = [];
    const rows: Hung[][] = ROWS.map((far, row) => {
      const [w, h, step] = [Math.max(Math.round((up * 0.29) / far), 3), Math.max(Math.round((up * 0.39) / far), 4), (up * 0.4) / far];
      const y = Math.round(eye - up / far + (up * 0.075) / far) + 1;
      const places: Hung[] = [];
      for (let i = 0; i * step < width; i++) for (const side of [1, -1]) {
        const x = Math.round(aisle + side * ((up * 0.27) / far + (i + 0.5) * step) - w / 2);
        if (x < width - w * 0.4 && x + w > w * 0.4 && clear(x, y - 2, w, h + 3)) places.push({ buy: this.buys[0], row, x, y, w, h });
      }
      return places;
    });
    let next = 0;
    for (const row of rows) for (const place of row) if (next < this.buys.length) this.hung.push({ ...place, buy: this.buys[next++] });

    for (let row = ROWS.length - 1; row >= 0; row--) {
      // The rail that the row hangs from.
      const y = Math.round(eye - up / ROWS[row]);
      const from = y < words.bottom + 3 && y > words.top - 5 ? words.right + 5 : 0;
      still.rect(from, y, width - from, row < 2 ? 2 : 1, 7 - row);
      if (row < 3) still.rect(from, y + (row < 2 ? 2 : 1), width - from, 1, 3);
      if (from) still.rect(from + row * 3, top, 2, y - top, 6 - row);
      if (row) for (const bag of this.hung) if (bag.row === row) pouch(still, bag, this.full(bag.buy), y);
    }
    const door = { w: Math.round(up * 0.12), h: Math.round(up * 0.26) };
    for (let y = eye - door.h; y < eye + down / 9; y++) for (let x = aisle - door.w; x <= aisle + door.w; x++) if (Math.hypot(x - aisle, Math.min(y - (eye - door.h + door.w), 0)) <= door.w + 0.4) still.dot(x, y, mix(9.4 - (1.6 * Math.abs(x - aisle)) / door.w, x, y));
    this.guest = { x: aisle - 8, y: Math.round(eye + down / 2.3) - GUEST.length };
    // His shadow comes towards us.
    for (let j = 0; j < down * 0.5; j++) for (let i = -6 - j * 0.3; i <= 6 + j * 0.3; i++) if ((Math.round(i) + j) & 1 || j < 5) still.dot(Math.round(aisle + i), this.guest.y + GUEST.length + j, 0);
    GUEST.forEach((line, j) => [...line].forEach((c, i) => c !== "." && still.dot(this.guest.x + i, this.guest.y + j, DRESS[c])));
  }

  paint(field: Field, seconds: number, step: number) {
    const { station, pipe, guest } = this;
    this.level += (this.share - this.level) * Math.min(step * 1.6, 1);
    const ride = Math.min(Math.max((seconds - this.left) / RIDE, 0), 1);
    const along = ride * ride * (3 - 2 * ride);

    // The bags in front ride one place on when a new one comes.
    const front = this.hung.filter(({ row }) => !row);
    for (let i = front.length - 1; i >= 0; i--) {
      const to = front[i];
      const from = i ? front[i - 1] : station;
      const [x, y, w, h] = (["x", "y", "w", "h"] as const).map((key) => Math.round(from[key] + (to[key] - from[key]) * along));
      bloodBag(field, { x, y, w, h }, y - 5, { share: this.full(to.buy), seconds: seconds + i * 2, bare: true });
      sticker(field, x + (w >> 1), y + Math.round(h * 0.28), Math.round(w * 0.5) | 1, 13, 8);
    }

    // The pipe, with cells on their way, and what drops out of it.
    const fast = seconds < this.rush ? 46 : 17;
    const run = pipe.x + 2;
    if (pipe.y) {
      field.rect(0, pipe.y - 2, run, 5, 6);
      field.rect(0, pipe.y - 1, run, 3, 4);
      for (let x = Math.round(seconds * fast) % 11; x < run - 2; x += 11) field.rect(x, pipe.y, 3, 1, 9);
    }
    field.rect(pipe.x - 2, pipe.y ? pipe.y - 2 : 0, 5, station.y - pipe.y + 1, 6);
    field.rect(pipe.x - 1, pipe.y ? pipe.y - 1 : 0, 3, station.y - pipe.y, 4);
    for (let y = pipe.y + (Math.round(seconds * fast) % 11); y < station.y - 3; y += 11) field.rect(pipe.x, y, 1, 3, 9);
    bloodBag(field, station, station.y - 1, { share: this.level, seconds, bare: true });
    field.rect(pipe.x - 4, station.y - 3, 9, 4, 12);
    field.rect(pipe.x - 4, station.y, 9, 1, 10);
    const [inside, tall] = [station.y + 6, station.h - 9];
    const surface = inside + tall * (1 - Math.max(this.level, 0.05) * 0.94);
    const fall = ((seconds * (fast > 20 ? 2.4 : 0.9)) % 1) ** 2 * (surface - inside);
    if (surface - inside > 5) field.rect(pipe.x, Math.round(inside + fall), 1, 3, 9);
    // The marks on it: at the highest one it is full.
    for (let i = 1; i <= 5; i++) field.rect(station.x + 3, Math.round(inside + tall * (1 - (i / 5) * 0.94)), i === 5 ? station.w - 6 : 5, 1, i === 5 ? 13 : 11);

    // Now and then he blinks.
    if ((seconds + 1) % 4.3 < 0.16) field.rect(guest.x + 6, guest.y + 5, 5, 1, 12);
    const chosen = this.hung[this.held];
    if (chosen) {
      const { x, y, w, h } = chosen;
      field.rect(x - 1, y - 2, w + 2, 1, 13);
      field.rect(x - 1, y + h + 1, w + 2, 1, 13);
      field.rect(x - 2, y - 1, 1, h + 2, 13);
      field.rect(x + w + 1, y - 1, 1, h + 2, 13);
    }
  }
}

/** A bag further away, on a hook under `rail`. */
function pouch(field: Field, { x, y, w, h, row }: Hung, share: number, rail: number) {
  const [skin, edge, blood, light, label, cross] = TONES[row];
  const rim = w > 10 ? 2 : 1;
  field.rect(x + (w >> 1), rail, 1, y - rail, edge);
  field.rect(x + 1, y, w - 2, h, skin);
  field.rect(x, y + 1, w, h - 2, skin);
  field.rect(x + w - 1, y + 1, 1, h - 2, edge);
  const high = h - rim - Math.max(rim + 1, Math.round(h * 0.18));
  const floor = y + h - rim;
  field.rect(x + rim, floor - high, w - 2 * rim, high, 1);
  const full = Math.max(Math.round(high * share), 1);
  field.rect(x + rim, floor - full, w - 2 * rim, full, blood);
  field.rect(x + rim, floor - full, w - 2 * rim, 1, light);
  if (w > 7) {
    sticker(field, x + (w >> 1), floor - high + Math.round(high * 0.2), Math.round(w * 0.5) | 1, label, cross);
  }
  if (h > 8) field.rect(x + (w >> 1), y + h, 1, 2, edge);
}

/** The white label with a red cross on it. */
function sticker(field: Field, middle: number, top: number, wide: number, paper: number, cross: number) {
  const left = middle - (wide >> 1);
  field.rect(left, top, wide, wide, paper);
  const arm = wide > 10 ? 3 : 1;
  const rim = wide > 10 ? 2 : 1;
  field.rect(middle - (arm >> 1), top + rim, arm, wide - 2 * rim, cross);
  field.rect(left + rim, top + ((wide - arm) >> 1), wide - 2 * rim, arm, cross);
}
