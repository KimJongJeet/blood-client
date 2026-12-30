import type { Bubble, Group, Knot, Link } from "./judge.ts";

// Where everybody stands on the map. The groups lie in the middle, the largest first, each as an island of its own; whoever
// belongs to nobody lies around them. The same coin gives the same map every time.

export type Spot = { x: number; y: number; r: number };
/** `shore` is how far the ground of a group reaches beyond its bubbles, `tags` where the sign with its number stands, `pixel` how long
 *  a pixel of the screen is here, and `islands` says which groups these are. */
export type Map2D = { spots: Map<string, Spot>; tags: Map<string, { x: number; y: number }>; shore: number; pixel: number; islands: string; left: number; top: number; right: number; bottom: number };

/** One percent of the supply is a disc with this radius. */
const UNIT = 10;
/** Pixels of the screen, for a window of `FULL` pixels or more: a knot, the space between two bubbles and between two that are
 *  tied, the ground around a group, the space between two groups, the smallest bubble, and the sign of a group. */
const [KNOT, GAP, REACH, SHORE, SEA, LEAST, TAG] = [9, 2.5, 15, 12, 5, 2.6, 11];
const FULL = 440;
/** Nothing is drawn closer to the edge than this. */
const EDGE = 14;

/** Always the same number between 0 and 1 for the same address. */
export function lot(address: string): number {
  let h = 2166136261;
  for (let i = 0; i < address.length; i++) h = Math.imul(h ^ address.charCodeAt(i), 16777619);
  h ^= h >>> 13;
  h = Math.imul(h, 0x5bd1e995);
  return ((h ^ (h >>> 15)) >>> 0) / 2 ** 32;
}

/** The size that a wallet needs: what it has, or in a group the most that it ever had. */
export const sizeOf = ({ held, peak, group }: Pick<Bubble, "held" | "peak" | "group">) => Math.max(held ?? 0, group ? peak : 0);
export const radius = (share: number) => Math.sqrt(Math.max(share, 0)) * UNIT;

/** So large everything is drawn that all of it fits. */
export function fitZoom(map: Pick<Map2D, "left" | "right" | "top" | "bottom">, width: number, height: number): number {
  return Math.max(Math.min((width - EDGE * 2) / (map.right - map.left), (height - EDGE * 2) / (map.bottom - map.top)), 0.01);
}

/** The ground of the map in small squares. Each knows how far it is to the nearest disc, and they are gone through from the middle outwards. */
class Ground {
  private room: Float32Array;
  private order: Uint32Array;
  private wide: number;
  private high: number;
  private cell: number;
  private first = 0;
  constructor(width: number, height: number, squares: number) {
    this.cell = Math.sqrt((width * height) / squares);
    this.wide = Math.ceil(width / this.cell);
    this.high = Math.ceil(height / this.cell);
    const all = this.wide * this.high;
    this.room = new Float32Array(all).fill(1e9);
    this.order = new Uint32Array(all);
    // Sorted by their distance from the middle, in steps that nobody sees.
    const STEPS = 1500;
    const far = new Uint16Array(all);
    const before = new Uint32Array(STEPS + 2);
    for (let i = 0; i < all; i++) {
      const [x, y] = [((i % this.wide) + 0.5) / this.wide - 0.5, (Math.floor(i / this.wide) + 0.5) / this.high - 0.5];
      far[i] = Math.min(Math.sqrt(x * x + y * y) * STEPS * 1.4, STEPS);
      before[far[i] + 1]++;
    }
    for (let i = 1; i < before.length; i++) before[i] += before[i - 1];
    for (let i = 0; i < all; i++) this.order[before[far[i]]++] = i;
  }
  /** Takes the place of a disc. Nothing larger than `most` will come after it. */
  add(spot: Spot, most: number) {
    const { cell, wide, high, room } = this;
    const ci = spot.x / cell + wide / 2 - 0.5;
    const cj = spot.y / cell + high / 2 - 0.5;
    const span = (spot.r + most) / cell;
    const [top, bottom] = [Math.max(Math.ceil(cj - span), 0), Math.min(Math.floor(cj + span), high - 1)];
    const [left, right] = [Math.max(Math.ceil(ci - span), 0), Math.min(Math.floor(ci + span), wide - 1)];
    for (let j = top; j <= bottom; j++) {
      const dy = (j - cj) * (j - cj);
      for (let i = left, k = j * wide + left; i <= right; i++, k++) {
        const far = Math.sqrt((i - ci) * (i - ci) + dy) * cell - spot.r;
        if (far < room[k]) room[k] = far;
      }
    }
  }
  /** The place closest to the middle where all the parts fit, the largest of them first. Nothing smaller than `least` will be asked for later on. */
  find(parts: readonly Spot[], gap: number, least: number): [x: number, y: number] {
    const { cell, wide, high, room, order } = this;
    while (this.first < order.length && room[order[this.first]] < least) this.first++;
    // How far the parts lie from the first of them, in squares.
    const steps = parts.map((one) => ({ i: Math.round((one.x - parts[0].x) / cell), j: Math.round((one.y - parts[0].y) / cell), need: one.r + gap }));
    const need = steps[0].need;
    for (let n = this.first; n < order.length; n++) {
      const k = order[n];
      if (room[k] < need) continue;
      const i = k % wide;
      const j = (k - i) / wide;
      let fits = true;
      for (let m = 1; m < steps.length && fits; m++) {
        const [a, b] = [i + steps[m].i, j + steps[m].j];
        fits = a >= 0 && b >= 0 && a < wide && b < high && room[b * wide + a] >= steps[m].need;
      }
      if (fits) return [(i + 0.5 - wide / 2) * cell - parts[0].x, (j + 0.5 - high / 2) * cell - parts[0].y];
    }
    // It never gets this full: the ground is much larger than what lies on it.
    return [0, (high * cell) / 2];
  }
}

/** The members of one group and what ties them: everybody next to what he is tied to, and nobody on top of another. */
function island(ids: string[], links: readonly Link[], r: Map<string, number>, gap: number, reach: number, wide: boolean): Map<string, Spot> {
  const near = new Map<string, Set<string>>(ids.map((id) => [id, new Set()]));
  for (const { from, to } of links) if (near.has(from) && near.has(to)) (near.get(from)!.add(to), near.get(to)!.add(from));
  const order = [...ids].sort((a, b) => near.get(b)!.size - near.get(a)!.size || r.get(b)! - r.get(a)! || (a < b ? -1 : 1));
  const spots = new Map<string, Spot>();
  const place = (id: string, x: number, y: number) => spots.set(id, { x, y, r: r.get(id)! });
  // From the one with the most ties outwards, the others around it.
  const queue: [id: string, from: number, to: number][] = [];
  for (const start of order) {
    if (spots.has(start)) continue;
    place(start, spots.size ? 40 : 0, 0);
    queue.push([start, 0, Math.PI * 2]);
    while (queue.length) {
      const [id, from, to] = queue.shift()!;
      const at = spots.get(id)!;
      const next = [...near.get(id)!].filter((one) => !spots.has(one)).sort((a, b) => near.get(b)!.size - near.get(a)!.size || lot(a) - lot(b));
      next.forEach((one, i) => {
        const turn = from + ((to - from) * (i + 0.5)) / next.length;
        const far = at.r + r.get(one)! + reach;
        place(one, at.x + Math.cos(turn) * far, at.y + Math.sin(turn) * far);
        queue.push([one, turn - Math.PI / 2.2, turn + Math.PI / 2.2]);
      });
    }
  }
  const all = ids.map((id) => spots.get(id)!);
  const ties = links.flatMap(({ from, to }) => (spots.has(from) && spots.has(to) ? [[spots.get(from)!, spots.get(to)!] as const] : []));
  const rounds = all.length > 60 ? 90 : 200;
  for (let round = 0; round < rounds; round++) {
    const cool = 1 - round / (rounds * 1.1);
    for (const [a, b] of ties) {
      const [dx, dy] = [b.x - a.x, b.y - a.y];
      const d = Math.hypot(dx, dy) || 1;
      const pull = ((d - (a.r + b.r + reach)) / d) * 0.24 * cool;
      a.x += dx * pull; a.y += dy * pull; b.x -= dx * pull; b.y -= dy * pull;
    }
    for (const one of all) (one.x *= 1 - 0.012 * cool), (one.y *= 1 - 0.012 * cool);
    apart(all, gap);
  }
  // It lies along the longer side of the map.
  const [mx, my] = [all.reduce((s, { x }) => s + x, 0) / all.length, all.reduce((s, { y }) => s + y, 0) / all.length];
  let [xx, yy, xy] = [0, 0, 0];
  for (const { x, y } of all) (xx += (x - mx) ** 2), (yy += (y - my) ** 2), (xy += (x - mx) * (y - my));
  const lean = 0.5 * Math.atan2(2 * xy, xx - yy) + (wide ? 0 : Math.PI / 2);
  const [cos, sin] = [Math.cos(-lean), Math.sin(-lean)];
  for (const one of all) [one.x, one.y] = [(one.x - mx) * cos - (one.y - my) * sin, (one.x - mx) * sin + (one.y - my) * cos];
  return spots;
}

/** Pushes discs that lie on each other apart, each by half of it. */
function apart(all: Spot[], gap: number) {
  for (let i = 0; i < all.length; i++)
    for (let j = i + 1; j < all.length; j++) {
      const [a, b] = [all[i], all[j]];
      const [dx, dy] = [b.x - a.x, b.y - a.y];
      const need = a.r + b.r + gap;
      const d2 = dx * dx + dy * dy;
      if (d2 >= need * need) continue;
      const d = Math.sqrt(d2) || 0.01;
      const push = (need - d) / d / 2;
      a.x -= dx * push; a.y -= dy * push; b.x += dx * push; b.y += dy * push;
    }
}

/** What the groups are made of: as long as this stays the same they stay where they are. */
const islandsOf = ({ groups, knots }: Drawn) => `${groups.map(({ id, wallets }) => `${id}:${wallets.length}`).join()};${knots.length}`;

type Drawn = { bubbles: readonly Bubble[]; knots: readonly Knot[]; links: readonly Link[]; groups: readonly Group[] };

/** Everything in its place, if a pixel of the screen is so long on the map. `words`: the signs say more than a number. */
function place(picture: Drawn, aspect: number, pixel: number, small: number, words: boolean): Map2D {
  const { bubbles, knots, links, groups } = picture;
  const [knot, gap, reach, shore, sea, least, tag] = [KNOT, GAP, REACH, SHORE, SEA, LEAST, TAG].map((one, i) => one * pixel * (i === 1 || i > 4 ? 1 : small));
  const r = new Map<string, number>(bubbles.map((one) => [one.address, Math.max(radius(sizeOf(one)), least)]));
  for (const { id } of knots) r.set(id, knot);
  const spots = new Map<string, Spot>();
  const tags: Map2D["tags"] = new Map();

  const area = [...r.values()].reduce((sum, one) => sum + (one + gap) ** 2 * Math.PI, 0) + groups.length * 900 * pixel ** 2;
  const [wide, high] = [Math.sqrt(area * 4.2 * aspect), Math.sqrt((area * 4.2) / aspect)];
  const largest = Math.max(...r.values(), tag);
  const ground = new Ground(wide, high, 60_000);

  for (const group of groups) {
    const ids = [...group.wallets, ...knots.filter((one) => one.group === group.id).map(({ id }) => id)].filter((id) => r.has(id));
    const own = island(ids, links, r, gap * 1.6, reach, aspect >= 1);
    const top = [...own.values()].reduce((a, b) => (b.y - b.r < a.y - a.r ? b : a));
    // The sign stands on the shore above the highest of them.
    const sign = { x: top.x, y: top.y - top.r - shore, r: tag - shore };
    const signs = words ? [sign, { ...sign, x: sign.x - tag * 1.7 }, { ...sign, x: sign.x + tag * 1.7 }] : [sign];
    const [x, y] = ground.find([...[...own.values()].sort((a, b) => b.r - a.r), ...signs], shore, 0);
    for (const [id, one] of own) spots.set(id, { x: one.x + x, y: one.y + y, r: one.r });
    tags.set(group.id, { x: sign.x + x, y: sign.y + y });
    for (const id of ids) ground.add({ ...spots.get(id)!, r: r.get(id)! + shore + sea }, largest + shore);
    for (const one of signs) ground.add({ x: one.x + x, y: one.y + y, r: tag }, largest + shore);
  }
  const lone = bubbles.filter(({ address }) => !spots.has(address)).sort((a, b) => (b.held ?? 0) - (a.held ?? 0) || (a.address < b.address ? -1 : 1));
  for (const { address } of lone) {
    const spot = { x: 0, y: 0, r: r.get(address)! };
    [spot.x, spot.y] = ground.find([spot], gap, least + gap);
    spots.set(address, spot);
    ground.add(spot, spot.r + gap);
  }

  return bounded({ spots, tags, shore, pixel, islands: islandsOf(picture), left: -1, top: -1, right: 1, bottom: 1 }, groups);
}

/** The same map with its edges where they are. */
function bounded(map: Map2D, groups: readonly Group[]): Map2D {
  const { spots, tags, shore, pixel } = map;
  if (!spots.size) return map;
  [map.left, map.top, map.right, map.bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  const holds = (x: number, y: number, size: number) => {
    map.left = Math.min(map.left, x - size);
    map.right = Math.max(map.right, x + size);
    map.top = Math.min(map.top, y - size);
    map.bottom = Math.max(map.bottom, y + size);
  };
  const tied = new Set(groups.flatMap(({ wallets }) => wallets));
  for (const [id, { x, y, r: size }] of spots) holds(x, y, size + (tied.has(id) ? shore : 0));
  for (const { x, y } of tags.values()) holds(x, y, TAG * pixel);
  return map;
}

/** The map after a few more trades: whoever is there keeps his place, and newcomers find one among them. Null if too much has changed for that. */
export function keep(map: Map2D, picture: Drawn, aspect: number): Map2D | null {
  if (map.islands !== islandsOf(picture)) return null;
  const spots = new Map<string, Spot>();
  const newcomers: Spot[] = [];
  const names = new Map<Spot, string>();
  for (const { id } of picture.knots) if (map.spots.has(id)) spots.set(id, map.spots.get(id)!);
  for (const bubble of picture.bubbles) {
    const [had, r] = [map.spots.get(bubble.address), Math.max(radius(sizeOf(bubble)), LEAST * map.pixel)];
    if (had && r <= had.r * (bubble.group ? 1.3 : 1.08)) {
      spots.set(bubble.address, { ...had, r: Math.min(r, had.r * 1.08) });
    } else {
      const spot = { x: 0, y: 0, r };
      if (bubble.group) return null;
      newcomers.push(spot);
      names.set(spot, bubble.address);
    }
  }
  if (newcomers.length > 4 + picture.bubbles.length * 0.1) return null;
  if (newcomers.length) {
    const high = Math.sqrt(((map.right - map.left) * (map.bottom - map.top) * 2.6) / aspect);
    const ground = new Ground(high * aspect, high, 60_000);
    const most = Math.max(...newcomers.map(({ r }) => r));
    const tied = new Set([...picture.groups.flatMap(({ wallets }) => wallets), ...picture.knots.map(({ id }) => id)]);
    for (const [id, spot] of spots) ground.add(tied.has(id) ? { ...spot, r: spot.r + map.shore } : spot, most + GAP * map.pixel);
    for (const { x, y } of map.tags.values()) ground.add({ x, y, r: TAG * map.pixel }, most);
    for (const spot of newcomers.sort((a, b) => b.r - a.r)) {
      [spot.x, spot.y] = ground.find([spot], GAP * map.pixel, 0);
      spots.set(names.get(spot)!, spot);
      ground.add(spot, most + GAP * map.pixel);
    }
  }
  return bounded({ ...map, spots }, picture.groups);
}

/** The whole map for a window of `width` by `height` pixels. */
export function lay(picture: Drawn, width: number, height: number, words = true): Map2D {
  const small = Math.min(Math.max(Math.min(width, height) / FULL, 0.55), 1);
  const area = picture.bubbles.reduce((sum, one) => sum + Math.PI * (radius(sizeOf(one)) + 1) ** 2, 0) / 0.5 + 200;
  // Gaps and signs have their size on the screen, and that is only known when everything lies there. So it is laid again.
  let pixel = Math.sqrt((area + picture.bubbles.length * 40) / Math.max(width * height, 1));
  let [aspect, best, large] = [Math.min(Math.max(width / Math.max(height, 1), 0.45), 3.6), null as Map2D | null, 0];
  for (let turn = 0; turn < 4; turn++) {
    const map = place(picture, aspect, pixel, small, words);
    const zoom = fitZoom(map, width, height);
    const off = zoom * pixel - 1;
    // The first try is only good if its guess was. Later ones are off by less and less.
    if (!best || (zoom > large && Math.abs(off) < 0.2)) [best, large] = [map, zoom];
    const fills = (width - EDGE * 2) / (height - EDGE * 2) / ((map.right - map.left) / (map.bottom - map.top));
    if (Math.abs(off) < 0.07 && Math.abs(fills - 1) < 0.12) break;
    pixel = 1 / zoom;
    aspect = Math.min(Math.max(aspect * fills ** 0.8, 0.3), 6);
  }
  return best!;
}
