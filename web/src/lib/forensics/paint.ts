import type { Bubble, Group, Link, Picture, Tie } from "./judge.ts";
import { besides, type Camera, type Map2D, radius, type Spot, type Tag } from "./lay.ts";

// Draws the map: the ground of every group, what ties its wallets, the wallets themselves, and a sign on every group. A ring is
// the most that a wallet ever had, the disc in it is what it has now.

/** What the pointer is on, or what was clicked: a wallet or knot by its id, or a link by its place in the list. */
export type Aim = { id: string } | { link: number } | null;
export type Scene = {
  picture: Picture;
  map: Map2D;
  camera: Camera;
  width: number;
  height: number;
  font: string;
  aim: Aim;
  /** The group that is looked at. Everybody else steps back. */
  group: string | null;
  /** Only who is tied to somebody. */
  tied: boolean;
  /** What each wallet had at the moment that the slider stands at, or null for now. */
  shares: ReadonlyMap<string, number> | null;
  /** Signs say what a group has, and bubbles too. Without words there are only numbers of groups. */
  words: boolean;
};

const [INK, PANEL, WHITE] = ["#050505", "#0d0d0e", "#ffffff"];
/** Letters are never smaller than this. */
const LETTERS = 12;

const parts = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
/** `a` with so much of `b` in it. */
export function blend(a: string, b: string, much: number): string {
  const [x, y] = [parts(a), parts(b)];
  return `#${x.map((one, i) => Math.round(one + (y[i] - one) * much).toString(16).padStart(2, "0")).join("")}`;
}

/** A share of the supply, short enough for a bubble. */
export const shareText = (share: number) => (share >= 9.95 ? `${Number(share.toFixed(1))}%` : share >= 0.095 ? `${share.toFixed(1)}%` : share >= 0.01 ? `${share.toFixed(2)}%` : "<0.01%");

/** From the map to the window. */
export const seen = ({ camera, width, height }: Pick<Scene, "camera" | "width" | "height">, { x, y, r }: Spot): Spot => ({ x: (x - camera.x) * camera.zoom + width / 2, y: (y - camera.y) * camera.zoom + height / 2, r: r * camera.zoom });

/** A group with more lines than this is a star of thin ones, or nobody would see its wallets for the lines. */
const CROWD = 40;
/** Only what really went from one to the other gets a head. */
const HEADS: Record<Tie, boolean> = { tx: false, bundle: false, side: false, coins: true, spread: true, money: true, funder: true, size: false };
/** A hint is a broken line, a fact a whole one. */
const DASH: Record<Tie, number[]> = { tx: [], bundle: [], side: [3, 4], coins: [], spread: [7, 3], money: [], funder: [3, 4], size: [1.5, 4] };

export function paint(ctx: CanvasRenderingContext2D, scene: Scene) {
  const { picture, map, camera, width, height, aim, group: looked, tied, shares, font, words } = scene;
  ctx.fillStyle = PANEL;
  ctx.fillRect(0, 0, width, height);
  const inks = new Map(picture.groups.map(({ id, colour }) => [id, colour]));
  const groupOf = new Map<string, string>([...picture.bubbles.flatMap(({ address, group }) => (group ? [[address, group] as const] : [])), ...picture.knots.map(({ id, group }) => [id, group] as const)]);
  const at = (id: string) => {
    const spot = map.spots.get(id);
    return spot && seen(scene, spot);
  };
  const has = (bubble: Bubble) => (shares ? (shares.get(bubble.address) ?? 0) : bubble.held);
  const aimed = aim && "id" in aim ? aim.id : null;
  const aimedLink = aim && "link" in aim ? picture.links[aim.link] : null;
  const away = (group: string | null) => looked !== null && group !== looked;
  const small = map.shore * camera.zoom < 9 ? 0.8 : 1;

  // The ground of the groups: everything that belongs to one, drawn thick, and once more a little thinner.
  const shore = map.shore * camera.zoom;
  for (const group of picture.groups) {
    const spots = [...group.wallets, ...picture.knots.filter((knot) => knot.group === group.id).map(({ id }) => id)].flatMap((id) => at(id) ?? []);
    const lines = picture.links.filter(({ from }) => groupOf.get(from) === group.id).flatMap(({ from, to }) => { const [a, b] = [at(from), at(to)]; return a && b ? [[a, b] as const] : []; });
    const faint = away(group.id) ? 0.35 : 1;
    for (const [more, ink] of [[0, blend(PANEL, group.colour, 0.55 * faint)], [-1.25, blend(PANEL, group.colour, 0.12 * faint)]] as const) {
      ctx.fillStyle = ctx.strokeStyle = ink;
      ctx.lineCap = "round";
      ctx.lineWidth = Math.max(shore + more, 1) * 2;
      ctx.beginPath();
      for (const [a, b] of lines) (ctx.moveTo(a.x, a.y), ctx.lineTo(b.x, b.y));
      ctx.stroke();
      ctx.beginPath();
      for (const { x, y, r } of spots) {
        // On a small map a small wallet with a thin shore is less than nothing, and the browser throws at such a radius.
        const wide = Math.max(r + shore + more, 0);
        ctx.moveTo(x + wide, y);
        ctx.arc(x, y, wide, 0, Math.PI * 2);
      }
      ctx.fill();
    }
  }

  const lines = new Map<string | null, number>();
  for (const { from } of picture.links) lines.set(groupOf.get(from) ?? null, (lines.get(groupOf.get(from) ?? null) ?? 0) + 1);
  // Two arrows between the same two run side by side.
  const ways = new Set(picture.links.flatMap(({ from, to, tie }) => (HEADS[tie] ? [`${from}>${to}`] : [])));
  for (const link of picture.links) {
    const [a, b] = [at(link.from), at(link.to)];
    const group = groupOf.get(link.from) ?? null;
    if (!a || !b) continue;
    const hot = aimedLink === link || (aimed !== null && (link.from === aimed || link.to === aimed));
    const ink = inks.get(group ?? "") ?? "#a9a9b2";
    const beside = HEADS[link.tie] && ways.has(`${link.to}>${link.from}`) ? 4.5 * small : 0;
    const thin = (lines.get(group) ?? 0) > CROWD;
    drawLink(ctx, a, b, link, away(group) ? blend(PANEL, ink, thin ? 0.12 : 0.25) : hot ? (thin ? blend(PANEL, WHITE, 0.6) : WHITE) : thin ? blend(PANEL, ink, 0.4) : ink, thin ? 1 : hot ? 2.25 : 1.5, small, beside, !thin);
  }

  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const bubble of picture.bubbles) {
    if (tied && !bubble.group) continue;
    const spot = at(bubble.address);
    if (!spot || spot.x + spot.r < 0 || spot.y + spot.r < 0 || spot.x - spot.r > width || spot.y - spot.r > height) continue;
    // Whoever is alone has no ring: what it has now is all that there is to see.
    drawBubble(ctx, { spot, own: bubble.group || shares ? radius(has(bubble) ?? 0) * camera.zoom : spot.r, held: has(bubble), colour: bubble.group ? (inks.get(bubble.group) ?? null) : null, hot: bubble.address === aimed, faint: away(bubble.group), maker: bubble.maker, font: words ? font : null });
  }
  // The star of the creator lies on whatever is beside it.
  const maker = picture.bubbles.find((one) => one.maker && (!tied || one.group));
  const its = maker && at(maker.address);
  if (its) drawStar(ctx, its.x + Math.max(its.r, 6) * 0.72, its.y + Math.max(its.r, 6) * 0.72, away(maker.group) ? "#55555c" : WHITE);
  for (const knot of picture.knots) {
    const spot = at(knot.id);
    const ink = inks.get(knot.group) ?? WHITE;
    if (spot) drawKnot(ctx, spot, knot.tie, away(knot.group) ? blend(PANEL, ink, 0.3) : ink, knot.id === aimed, small);
  }

  // The number of every group, as in the list beside the map, and what the group has.
  for (const group of picture.groups) {
    const tag = map.tags.get(group.id);
    if (!tag) continue;
    const at = { ...tag, ...seen(scene, { ...tag, r: 0 }) };
    const held = shares ? group.wallets.reduce((sum, wallet) => sum + (shares.get(wallet) ?? 0), 0) : group.held;
    drawTag(ctx, at, group.name.replace(/^\D+/, ""), words ? (held < 0.005 ? (shares && !group.wallets.some((one) => (shares.get(one) ?? 0) > 0) ? "0%" : "sold") : shareText(held)) : "", away(group.id) ? blend(PANEL, group.colour, 0.35) : group.colour, font);
  }
}

/** `beside`: so far to the right of the straight way. */
function drawLink(ctx: CanvasRenderingContext2D, a: Spot, b: Spot, link: Link, ink: string, wide: number, small: number, beside: number, heads: boolean) {
  const [dx, dy] = [b.x - a.x, b.y - a.y];
  const d = Math.hypot(dx, dy);
  if (d <= a.r + b.r) return;
  const [ux, uy] = [dx / d, dy / d];
  const head = heads && HEADS[link.tie] ? 6 * small : 0;
  const [sx, sy] = [-uy * beside, ux * beside];
  // Beside the middle a circle ends a little earlier.
  const edge = (r: number) => Math.sqrt(Math.max(r * r - beside * beside, 0));
  const [fx, fy, tx, ty] = [a.x + sx + ux * (edge(a.r) + 1), a.y + sy + uy * (edge(a.r) + 1), b.x + sx - ux * (edge(b.r) + 2), b.y + sy - uy * (edge(b.r) + 2)];
  ctx.strokeStyle = ctx.fillStyle = ink;
  ctx.lineWidth = wide;
  ctx.lineCap = "butt";
  ctx.setLineDash(DASH[link.tie]);
  ctx.beginPath();
  ctx.moveTo(fx, fy);
  ctx.lineTo(tx - ux * head, ty - uy * head);
  ctx.stroke();
  ctx.setLineDash([]);
  if (!head) return;
  const [long, half] = [8 * small, 4 * small];
  ctx.beginPath();
  ctx.moveTo(tx, ty);
  ctx.lineTo(tx - ux * long - uy * half, ty - uy * long + ux * half);
  ctx.lineTo(tx - ux * long + uy * half, ty - uy * long - ux * half);
  ctx.fill();
}

type Drawn = { spot: Spot; own: number; held: number | null; colour: string | null; hot: boolean; faint: boolean; maker: boolean; font: string | null };

function drawBubble(ctx: CanvasRenderingContext2D, { spot: { x, y, r }, own, held, colour, hot, faint, maker, font }: Drawn) {
  const inner = held === null || held <= 0 ? 0 : Math.min(Math.max(own, colour ? 1.5 : 2.2), r);
  const edge = colour ?? "#5a5a62";
  if (colour && r > inner + 0.8) {
    // What it had once.
    ctx.fillStyle = blend(PANEL, colour, faint ? 0.05 : 0.1);
    ctx.strokeStyle = blend(PANEL, colour, faint ? 0.22 : 0.6);
    ctx.lineWidth = 1.25;
    disc(ctx, x, y, r - 0.6);
    ctx.fill();
    ctx.stroke();
  }
  if (inner > 0) {
    ctx.fillStyle = colour ? blend(INK, colour, faint ? 0.18 : 0.5) : faint ? "#141416" : "#232327";
    ctx.strokeStyle = faint ? blend(PANEL, edge, 0.35) : edge;
    ctx.lineWidth = colour ? 1.5 : 1;
    disc(ctx, x, y, Math.max(inner - 0.6, 0.6));
    ctx.fill();
    ctx.stroke();
  }
  if (hot) {
    ctx.strokeStyle = WHITE;
    ctx.lineWidth = 2;
    disc(ctx, x, y, Math.max(r, inner) + 1.5);
    ctx.stroke();
  }
  if (!font || faint || !held || held <= 0) return;
  const text = shareText(held);
  const place = numberAt(text.length, inner, colour ? r : 0);
  if (!place) return;
  ctx.font = `600 ${place.size}px ${font}`;
  ctx.fillStyle = WHITE;
  // The star of the creator lies below, so theirs stands above.
  ctx.fillText(text, x, y + place.off * (maker ? -1 : 1) + place.size * 0.05);
}

/** How large the number of a bubble is, and how far from its middle: in what the wallet has now, or if that is too small for it,
 *  beside it in the ring of what it once had. Null if there is no room. */
export function numberAt(letters: number, inner: number, ring: number): { size: number; off: number } | null {
  const size = Math.min(Math.max(inner * 0.42, LETTERS), 22);
  // A letter is about half as wide as it is high, and a digit fills three quarters of its height.
  const [wide, half] = [letters * size * 0.56, size * 0.37];
  if (inner * 1.72 >= wide) return { size, off: 0 };
  const off = inner + 3 + half;
  return Math.hypot(wide / 2, off + half) <= ring - 2 ? { size, off } : null;
}

function disc(ctx: CanvasRenderingContext2D, x: number, y: number, r: number) {
  ctx.beginPath();
  ctx.arc(x, y, Math.max(r, 0.5), 0, Math.PI * 2);
}

/** The one who made the coin has a star. */
export function drawStar(ctx: CanvasRenderingContext2D, x: number, y: number, ink: string) {
  const path = (r: number) => {
    ctx.beginPath();
    for (let i = 0; i < 10; i++) {
      const [turn, far] = [(i * Math.PI) / 5 - Math.PI / 2, i % 2 ? r * 0.45 : r];
      ctx.lineTo(x + Math.cos(turn) * far, y + Math.sin(turn) * far);
    }
    ctx.closePath();
  };
  ctx.fillStyle = INK;
  path(8.5);
  ctx.fill();
  ctx.fillStyle = ink;
  path(6);
  ctx.fill();
}

/** A transaction is a small square, a bundle is a larger one with four in it, two bars stand side by side or lie there as "as much", and a purse is a diamond. */
function drawKnot(ctx: CanvasRenderingContext2D, { x, y }: Spot, tie: Tie, ink: string, hot: boolean, small: number) {
  const s = (n: number) => n * small;
  ctx.fillStyle = INK;
  ctx.strokeStyle = hot ? WHITE : ink;
  ctx.lineWidth = hot ? 2.25 : 1.75;
  ctx.beginPath();
  if (tie === "tx") ctx.rect(x - s(5), y - s(5), s(10), s(10));
  else if (tie === "bundle") ctx.rect(x - s(8), y - s(8), s(16), s(16));
  else if (tie === "side" || tie === "size") ctx.rect(x - s(6.5), y - s(6.5), s(13), s(13));
  else {
    ctx.moveTo(x, y - s(9));
    ctx.lineTo(x + s(9), y);
    ctx.lineTo(x, y + s(9));
    ctx.lineTo(x - s(9), y);
    ctx.closePath();
  }
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = hot ? WHITE : ink;
  if (tie === "bundle") for (const [i, j] of [[-5, -5], [1, -5], [-5, 1], [1, 1]]) ctx.fillRect(x + s(i), y + s(j), s(4), s(4));
  else if (tie === "side") for (const i of [-4, 1]) ctx.fillRect(x + s(i), y - s(4), s(3), s(8));
  else if (tie === "size") for (const j of [-3.5, 1]) ctx.fillRect(x - s(4), y + s(j), s(8), s(2.5));
  else ctx.fillRect(x - s(2), y - s(2), s(4), s(4));
}

/** The number on its colour, and beside it what they have. */
function drawTag(ctx: CanvasRenderingContext2D, at: Tag, number: string, says: string, colour: string, font: string) {
  const high = 18;
  ctx.font = `700 ${LETTERS}px ${font}`;
  const [one, two] = [Math.max(high, ctx.measureText(number).width + 10), says ? ctx.measureText(says).width + 11 : 0];
  const { x, y } = besides(at, (one + two) / 2, high / 2);
  const [left, top] = [Math.round(x - (one + two) / 2), Math.round(y - high / 2)];
  ctx.fillStyle = colour;
  ctx.fillRect(left, top, one + two, high);
  if (two) {
    ctx.fillStyle = INK;
    ctx.fillRect(left + one, top + 1.5, two - 1.5, high - 3);
    ctx.fillStyle = WHITE;
    ctx.fillText(says, left + one + (two - 1.5) / 2, top + high / 2 + 0.5);
  }
  ctx.fillStyle = INK;
  ctx.fillText(number, left + one / 2, top + high / 2 + 0.5);
}

/** What lies under the pointer: a wallet or a knot before a link, and the nearest link within reach. */
export function under(scene: Scene, x: number, y: number): Aim {
  const { picture, map, tied } = scene;
  let best: { id: string; far: number } | null = null;
  for (const [id, spot] of map.spots) {
    const one = seen(scene, spot);
    const far = Math.hypot(one.x - x, one.y - y) - Math.max(one.r, 5);
    if (far <= 2 && (!best || far < best.far)) best = { id, far };
  }
  const { id } = best ?? {};
  if (id && !(tied && picture.bubbles.some(({ address, group }) => address === id && !group))) return { id };
  let [nearest, reach] = [-1, 7];
  picture.links.forEach(({ from, to }, i) => {
    const [p, q] = [map.spots.get(from), map.spots.get(to)];
    if (!p || !q) return;
    const [a, b] = [seen(scene, p), seen(scene, q)];
    const [dx, dy] = [b.x - a.x, b.y - a.y];
    const t = Math.min(Math.max(((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1), 0), 1);
    const far = Math.hypot(a.x + dx * t - x, a.y + dy * t - y);
    if (far < reach) [nearest, reach] = [i, far];
  });
  return nearest < 0 ? null : { link: nearest };
}

/** The group of what is aimed at. */
export function groupAt(picture: Picture, aim: Aim): Group | null {
  if (!aim) return null;
  const id = "id" in aim ? aim.id : picture.links[aim.link]?.from;
  const group = picture.bubbles.find(({ address }) => address === id)?.group ?? picture.knots.find((knot) => knot.id === id)?.group;
  return picture.groups.find((one) => one.id === group) ?? null;
}
