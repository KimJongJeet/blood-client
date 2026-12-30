// The night of /verify-rpc: a drawbridge, and a chain whose weight pulls it down. Every link is a step of the check
// (`lib/verify-page.ts`). If all of them hold, the bridge comes down and the coach drives in. If one breaks, the weight falls
// and the bridge slams shut. Where nobody can say, it hangs half way.

import { coach } from "./coach";
import { ARCH, bank, gatehouse, inside, ridge, type Site } from "./gatehouse";
import type { Place, Show } from "./panorama";
import { CLEAR, Field, mix, noise } from "./pixels";
import { glints, lake, moon } from "./scenery";

/** Where the links hang, as parts of the height of the free room, so that the page can write a name beside each. */
export function hangs(many: number, phone: boolean) {
  const [top, all, most] = phone ? [0.085, 0.55, 0.12] : [0.15, 0.53, 0.125];
  const pitch = Math.min(all / many, most);
  return { top, pitch };
}

/** So much of the bridge is down in the end. */
const DOWN: Record<string, number> = { proven: 1, "not proven": 0.5 };
const DARK = [7, 4, 3];
const HOT = [13, 11, 9];
/** How fast things fall, in pixels a second and second. */
const PULL = 330;

type Link = { holds: boolean | null; since: number };

export class Bridge implements Show {
  glow = 4.4;
  stale = false;
  drops = 0;
  /** Nothing moves by itself, for readers who asked for that. */
  calm = false;
  /** Is told how far the chain has sunk, as a part of the room's height, for the names beside it. */
  sinks?: (part: number) => void;

  private site!: Site;
  private still!: Field;
  private room = 1;
  private phone = false;
  private panes: [x: number, y: number][] = [];
  private links: Link[] = [];
  private pitch = 12;
  private rings: { dark: Field; hot: Field } | null = null;
  private weight!: Field;
  private riders!: { rides: Field[]; stands: Field[] };
  private now = 0;
  private down = 0;
  private want = 0;
  private falls = 0;
  private slams = false;
  private banged = -9;
  private broken = -1;
  private broke = -9;
  private sunk = 0;
  /** Where the coach is: its left edge. */
  private at = Number.NaN;

  /** Somebody asks: the bridge goes up, and the coach waits before it. */
  raise() {
    [this.want, this.slams] = [0, false];
    this.links = this.links.map(() => ({ holds: null, since: 0 }));
    this.broken = -1;
  }

  /** A whole chain with a link for every step, none of them looked at. */
  hang(many: number) {
    this.links = Array.from({ length: many }, () => ({ holds: null, since: 0 }));
    this.rings = null;
    this.broken = -1;
    this.slams = false;
  }

  /** One link has been looked at. */
  look(i: number, holds: boolean) {
    this.links[i] = { holds, since: this.now };
    if (holds) this.want = Math.max(this.want, (0.6 * (i + 1)) / this.links.length);
    else [this.broken, this.broke, this.slams, this.want] = [i, this.now, true, 0];
  }

  /** All of them have been looked at. */
  end(outcome: string) {
    if (!this.slams) this.want = DOWN[outcome] ?? 0;
  }

  build(still: Field, { room, phone }: Place) {
    const high = room.bottom - room.top;
    const hinge = still.width - (phone ? 44 : 48);
    const long = Math.min(Math.max(Math.round((hinge - room.left) * 0.44), 34), 56);
    const ground = room.bottom - (phone ? 12 : 9);
    const { top } = hangs(6, phone);
    this.site = { ground, hinge, long, edge: hinge - long + 3, post: phone ? Math.max(room.left - 7, 2) : room.left - 1, chain: room.left + (phone ? 9 : 18), top: Math.round(room.top + high * top) };
    [this.room, this.phone, this.still, this.rings] = [high, phone, still, null];
    if (Number.isNaN(this.at)) this.at = this.waits();

    // Where the names beside the chain need the sky, the moon stands behind the towers.
    if (phone) moon(still, hinge + 14, room.top + 20, 13);
    else if (hinge - room.left < 116) moon(still, hinge + 24, 32, 15);
    else moon(still, hinge - 24, 34, 17);
    ridge(still, ground + 3);
    lake(still, ground + 9, this.site.edge, hinge);
    bank(still, this.site);
    this.panes = gatehouse(still, this.site);
    this.weight = iron(phone ? 21 : 17, phone ? 15 : 13);
    this.riders = { rides: [0, 1].map((beat) => coach(beat, false)), stands: [0, 1].map((beat) => coach(beat, true)) };
  }

  private waits() {
    return this.site.edge - (this.phone ? 60 : 53);
  }

  paint(field: Field, seconds: number, step: number) {
    this.now = seconds;
    const { site } = this;
    this.move(seconds, step);
    glints(field, site.ground + 9, seconds, site.edge, site.hinge, 9);
    this.arch(field, seconds);
    this.drive(field, seconds, step);
    this.deck(field, seconds);
    this.hold(field, seconds);
    this.lights(field, seconds);
    this.dust(field, seconds);
    // The whole picture trembles when the bridge hits the wall.
    if (this.calm || seconds - this.banged > 0.3 || Math.floor(seconds * 22) % 2) return;
    field.at.copyWithin(1, 0);
    for (let y = 0; y < field.height; y++) field.at[y * field.width] = field.at[y * field.width + 1];
  }

  private move(seconds: number, step: number) {
    if (this.calm) this.down = this.want;
    else if (this.slams && this.down > 0) {
      this.falls += 7 * step;
      this.down -= this.falls * step;
      if (this.down <= 0) [this.down, this.banged] = [0, seconds];
    } else {
      this.falls = 0;
      const left = this.want - this.down;
      this.down += Math.sign(left) * Math.min(Math.abs(left), step * Math.min(0.12 + Math.abs(left) * 1.9, 0.62));
    }
    const sunk = this.broken < 0 ? Math.round(this.down * 7) : 0;
    if (sunk !== this.sunk) this.sinks?.((this.sunk = sunk) / this.room);
  }

  /** The gate: dark behind its bars while the bridge is up, and the hall behind it full of light when it is down. */
  private arch(field: Field, seconds: number) {
    const { hinge, ground } = this.site;
    const { from, wide, high } = ARCH;
    const flame = 0.5 * noise(Math.floor(seconds * 7));
    for (let y = -high; y < 0; y++) {
      for (let x = 0; x < wide; x++) {
        if (!inside(x, y)) continue;
        const bars = -y > this.down * high && (x % 5 === 2 || -y % 6 === 4);
        const far = Math.hypot(x - wide / 2, (y + 9) * 0.8) / 11;
        field.dot(hinge + from + x, ground + y, bars ? (this.down > 0.1 ? 3 : 5) : mix(0.7 + this.down * (11.6 - 3.4 * far + flame), x, y));
      }
    }
  }

  private deck(field: Field, seconds: number) {
    const { hinge, ground, long, edge } = this.site;
    const turn = (1 - this.down) * 1.47;
    const [dx, dy] = [-Math.cos(turn), -Math.sin(turn)];
    // The rope runs down the post and along the ground, and from the edge it pulls at the tip of the bridge.
    const [x0, y0, x1, y1] = [edge - 3, ground - 4, hinge + dx * long, ground + dy * long];
    const slack = this.broken < 0 ? 0 : Math.min((seconds - this.broke) * 70, 17);
    for (let k = 0; k <= 90; k++) {
      const t = k / 90;
      field.dot(Math.round(x0 + (x1 - x0) * t), Math.round(y0 + (y1 - y0) * t + slack * 4 * t * (1 - t)), 7);
    }
    for (let k = 0; k <= long; k += 0.5) {
      const board = Math.floor(k / 5);
      const iron = Math.abs(k - long * 0.3) < 1.3 || Math.abs(k - long * 0.78) < 1.3;
      for (let j = 0; j < 4; j += 0.5) {
        const ink = iron ? (j < 1 ? 9 : 2) : k % 5 < 0.5 ? 2 : j < 1 ? (noise(board) > 0.5 ? 9 : 8) : j < 3 ? 5 : 3;
        field.dot(Math.round(hinge + dx * k + dy * j), Math.round(ground + dy * k - dx * j), ink);
      }
    }
    for (let k = -1; k <= 1; k++) field.dot(Math.round(x1) + k, Math.round(y1) - 1, 10);
    this.wheel(field, seconds);
  }

  /** The wheel that the chain runs over. */
  private wheel(field: Field, seconds: number) {
    const [x, y] = [this.site.chain - 5, this.site.top - 4];
    for (let j = -5; j <= 5; j++) for (let i = -5; i <= 5; i++) {
      const far = Math.hypot(i, j);
      if (far < 5.4) field.dot(x + i, y + j, far > 4.1 ? (i + j < 0 ? 9 : 6) : far < 1.3 ? 11 : 3);
    }
    const turn = this.down * 5 + (this.broken < 0 ? 0 : Math.min(seconds - this.broke, 1) * 9);
    for (let k = 0; k < 4; k++) field.dot(Math.round(x + 2.9 * Math.cos(turn + (k * Math.PI) / 2)), Math.round(y + 2.9 * Math.sin(turn + (k * Math.PI) / 2)), 7);
  }

  /** The chain with its weight. What hangs under a broken link falls and stays where it lands. */
  private hold(field: Field, seconds: number) {
    const { links, site, broken } = this;
    const many = links.length || 6;
    if (!this.rings) {
      this.pitch = hangs(many, this.phone).pitch * this.room;
      const [wide, high] = [this.phone ? 15 : 11, Math.round(this.pitch)];
      this.rings = { dark: ring(wide, high, DARK), hot: ring(wide, high, HOT) };
    }
    const { dark, hot } = this.rings;
    const [half, since] = [dark.width >> 1, seconds - this.broke];
    const drop = this.calm ? 999 : (PULL * since ** 2) / 2;
    for (let i = 0; i < many; i++) {
      const holds = links[i]?.holds;
      const y = Math.round(site.top + this.pitch * i) + this.sunk;
      if (broken < 0 || i < broken) {
        const swing = broken < 0 || this.calm ? 0 : Math.round(3.4 * ((i + 1) / broken) * Math.sin(since * 6) * Math.exp(-since * 1.3));
        if (holds) this.shine(field, site.chain + swing, y + (hot.height >> 1), Math.max(1 - (seconds - links[i].since) * 2.2, 0), i);
        field.lay(holds ? hot : dark, site.chain - half + swing, y);
        if (i) this.joint(field, site.chain + swing, y, holds ? 11 : 6);
        continue;
      }
      // Two halves of the one that broke: the upper one stays, the lower one falls with the rest.
      const land = site.ground - 4 - ((i * 7) % 3);
      const now = Math.min(y + drop, land);
      if (i === broken && broken > 0) for (let k = 0; k < half; k++) for (const side of [-1, 1]) field.dot(site.chain + side * (half - (k > 2 ? 0 : 1)), y + k, 9);
      const x = site.chain - half + (now < land ? 0 : Math.round((noise(i * 5 + 2) - 0.5) * 30));
      if (now < land) field.lay(dark, x, Math.round(now));
      else lying(field, x, land, dark.width);
    }
    const y = Math.round(site.top + this.pitch * many) + this.sunk;
    const land = site.ground - this.weight.height + 1;
    field.lay(this.weight, site.chain - (this.weight.width >> 1), broken < 0 ? Math.min(y - 1, land) : Math.round(Math.min(y - 1 + drop, land)));
    if (broken >= 0 && !this.calm && since < 1.2) this.sparks(field, site.chain, site.top + this.pitch * (broken + 0.5), since);
  }

  private joint(field: Field, x: number, y: number, ink: number) {
    field.rect(x - 1, y - 3, 3, 6, ink - 3);
    field.rect(x - 1, y - 3, 1, 6, ink);
  }

  /** The air around a link that holds. */
  private shine(field: Field, x: number, y: number, fresh: number, seed: number) {
    const reach = 13;
    const light = 2.5 + fresh * 4 + 0.7 * noise(Math.floor(this.now * 6) + seed * 31);
    for (let j = -reach; j <= reach; j++) for (let i = -reach; i <= reach; i++) {
      const at = (y + j) * field.width + x + i;
      const far = Math.hypot(i, j);
      if (far <= reach && x + i >= 0 && x + i < field.width && field.at[at] < 9) field.at[at] = Math.min(mix(field.at[at] + light * Math.exp(-far / 5.5), x + i, y + j), 9);
    }
  }

  private sparks(field: Field, x0: number, y0: number, since: number) {
    for (let i = 0; i < 34; i++) {
      const life = 0.35 + noise(i * 4 + 1) * 0.8;
      if (since > life) continue;
      const [turn, fast] = [noise(i * 4 + 2) * 6.3, 26 + noise(i * 4 + 3) * 74];
      const [x, y] = [x0 + Math.cos(turn) * fast * since, y0 + Math.sin(turn) * fast * since + (170 * since ** 2) / 2];
      const ink = 13 - Math.floor((since / life) * 6);
      field.dot(Math.round(x), Math.round(y), ink);
      if (i % 3 === 0) field.dot(Math.round(x) + 1, Math.round(y), ink - 1);
    }
  }

  private drive(field: Field, seconds: number, step: number) {
    const { hinge, ground, edge } = this.site;
    const jamb = hinge + ARCH.from + ARCH.wide;
    const goes = this.want === 1 && this.down > 0.97 ? this.at < jamb : this.at > edge - 40 && this.at < jamb;
    // Once it is in, the next one comes along as soon as the bridge is up again.
    if (this.at >= jamb && this.down < 0.5) this.at = -52;
    const back = !goes && this.at < this.waits();
    if ((goes || back) && !this.calm) this.at = back ? Math.min(this.at + 40 * step, this.waits()) : this.at + 44 * step;
    if (this.at >= jamb) return;
    const moves = goes || back;
    const picture = moves ? this.riders.rides[Math.floor(this.at / 7) & 1] : this.riders.stands[seconds % 3.1 < 0.5 ? 1 : 0];
    const x = Math.round(this.at);
    field.lay(picture, x, ground - picture.height + 1 - (moves && Math.floor(this.at / 7) & 1 ? 1 : 0));
    // What is behind the wall of the gate is not seen.
    for (let y = ground - picture.height - 1; y <= ground; y++) for (let k = jamb; k < Math.min(x + picture.width, field.width); k++) field.at[y * field.width + k] = this.still.at[y * field.width + k];
  }

  private lights(field: Field, seconds: number) {
    const { hinge, ground } = this.site;
    this.panes.forEach(([x, y], i) => field.rect(x, y, 1, 3, noise(i * 57 + Math.floor(seconds * 1.6 + i * 0.4) * 131) > 0.85 ? 8 : 11));
    // A torch beside the gate.
    const [x, y] = [hinge + ARCH.from + ARCH.wide + 5, ground - 21];
    const tall = 2 + Math.floor(noise(Math.floor(seconds * 9)) * 3);
    field.rect(x, y, 1, 6, 4);
    this.shine(field, x, y - 2, 0.2, 9);
    field.rect(x - 1, y - 2, 3, 3, 10);
    field.rect(x, y - 1 - tall, 1, tall, 11);
    field.dot(x, y, 13);
  }

  private dust(field: Field, seconds: number) {
    const since = seconds - this.banged;
    if (this.calm || since > 0.8) return;
    const { hinge, ground, long } = this.site;
    for (let i = 0; i < 26; i++) {
      const y = ground - noise(i * 3 + 70) * long + since * 9;
      const x = hinge - 5 - (noise(i * 3 + 71) * 30 + 6) * Math.sqrt(since);
      if (noise(i * 3 + 72) > since) field.rect(Math.round(x), Math.round(y), 2, 1, i % 3 ? 5 : 6);
    }
  }
}

/** A link seen from the front, lit from the left. */
function ring(wide: number, high: number, [light, body, shade]: number[]): Field {
  const field = new Field(wide, high);
  const thick = wide > 12 ? 4 : 3;
  const round = (x: number, y: number, r: number, h: number) => Math.hypot(x, Math.max(Math.abs(y) - (h / 2 - r), 0)) <= r;
  for (let j = 0; j < high; j++) {
    for (let i = 0; i < wide; i++) {
      const [x, y] = [i + 0.5 - wide / 2, j + 0.5 - high / 2];
      if (!round(x, y, wide / 2, high) || round(x, y, wide / 2 - thick, high - thick * 2)) continue;
      const rim = !round(x, y, wide / 2 - 1, high - 2);
      field.dot(i, j, rim ? (x + y * 0.5 < 0 ? light : shade) : body);
    }
  }
  return field;
}

/** One that lies on the ground. */
function lying(field: Field, x: number, y: number, wide: number) {
  field.rect(x + 1, y, wide - 2, 1, 7);
  field.rect(x, y + 1, 2, 2, 6);
  field.rect(x + wide - 2, y + 1, 2, 2, 4);
  field.rect(x + 1, y + 3, wide - 2, 1, 4);
}

/** The weight at the end of the chain. */
function iron(wide: number, high: number): Field {
  const field = new Field(wide, high);
  const middle = wide >> 1;
  for (let y = 0; y < high; y++) {
    const half = y < 3 ? 2 : Math.round((wide / 2) * (0.66 + 0.34 * Math.min((y - 3) / (high * 0.5), 1)) - 0.5);
    for (let x = -half; x <= half; x++) field.dot(middle + x, y, x === -half ? 8 : y === 3 ? 7 : x === half || y === high - 1 ? 2 : x < -half + 3 ? 5 : 4);
  }
  field.dot(middle, 1, CLEAR);
  field.rect(middle - 3, Math.round(high * 0.55), 7, 1, 9);
  return field;
}
