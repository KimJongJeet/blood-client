// The night of the explorer: a train comes out of the mountain and runs over a high viaduct, past the moon and the castle.
// Every block of the chain is one of its wagons, filled as far as the block was. A slot without a block is a wagon that is
// missing. Blocks come by the second and in heaps, the train runs evenly: it goes a little faster while many wait.

import type { Place, Show } from "./panorama";
import { CLEAR, Field, mix, noise, wavy } from "./pixels";
import { castle, glints, lake, moon } from "./scenery";

/** Pixels from one wagon to the next, and what is left free where another leader begins. */
export const PITCH = 7;
const [BODY, SPACE] = [6, 1];
/** Slots a leader has in a row, and wagons behind one engine. */
const TURN = 4;
const LONG = 40;
/** Pixels of an engine with its tender, and of the way up to its chimney. */
const ENGINE = 46;
const CHIMNEY = 39;
/** How high a wagon and an engine stand on the rails. */
export const HIGH = 13;
/** Transactions in a block that fill its wagon to the brim. One in a few hundred has more. */
export const BRIM = 1_400;
/** Slots between two answers after which it is another train. */
const LOST = 90;
/** Puffs of steam in the air at most, and seconds until one is gone. */
const PUFFS = 96;
const STEAM = 3.6;
const OPENING = 17;
const PIER = 6;

export type Block = { slot: number; transactions: number };
/** `back` is how far behind the first pixel of the first train its left end is. An engine has slot 0, a missing wagon -1 transactions. */
type Car = Block & { back: number; full: number; puffed: number };

const BATS = [["#...#", "#####", "..#.."], ["..#..", "#####", "#...#"]];

export class Viaduct implements Show {
  glow = 7;
  stale = false;
  /** Where the rails lie, and where the train comes out of the mountain. */
  rails = 0;
  mouth = 0;
  /** The hand is on the train: it runs slower as long as it can wait. */
  held = false;
  /** The slot of the wagon that is lit up. */
  picked = 0;
  private cars: Car[] = [];
  private last = 0;
  private wagons = 0;
  /** How far behind the origin the end of the train is, and the left edge of the picture. */
  private end = 0;
  private at = 0;
  private speed = 0;
  private pace = 40;
  width = 0;
  private height = 0;
  private rock = new Field(0, 0);
  private panes: [x: number, y: number, high: number][] = [];
  private moon = { x: 0, y: 0, r: 0 };
  private readonly puffs = { x: new Float32Array(PUFFS), y: new Float32Array(PUFFS), age: new Float32Array(PUFFS).fill(99), next: 0 };

  /** The blocks that passed, oldest first, and how many come in a second. Those that have no wagon yet get theirs at the end. */
  couple(blocks: Block[], rate: number) {
    const first = blocks.findIndex(({ slot }) => slot > this.last);
    if (first < 0) return;
    const fresh = !this.last || blocks[first].slot - this.last > LOST;
    if (fresh) Object.assign(this, { cars: [], last: blocks[first].slot - 1, wagons: LONG, end: 0, at: 0 });
    if (rate > 0) this.pace += (rate * (PITCH + SPACE / TURN + (ENGINE + 3) / LONG) - this.pace) * (fresh ? 1 : 0.2);
    for (const { slot, transactions } of blocks.slice(first)) {
      for (let missing = this.last + 1; missing < slot; missing++) this.hang({ slot: missing, transactions: -1 });
      this.hang({ slot, transactions });
      this.last = slot;
    }
    if (!fresh) return;
    this.speed = this.pace;
    this.at = this.end - this.pace * 1.6;
    this.steam();
  }

  private hang({ slot, transactions }: Block) {
    // The train was gone before this block came: it opens the next one.
    const dry = this.end < this.at;
    if (dry) this.end = this.at + 4;
    if (slot % TURN === 0) this.end += SPACE;
    if (dry || (this.wagons >= LONG && slot % TURN === 0) || !this.cars.length) {
      this.end += ENGINE + 2;
      this.wagons = 0;
      this.cars.push({ slot: 0, transactions: 0, back: this.end, full: 0, puffed: 0 });
      this.end += 1;
    }
    this.end += PITCH;
    this.wagons++;
    this.cars.push({ slot, transactions, back: this.end, full: Math.min(transactions / BRIM, 1), puffed: 0 });
  }

  /** The wagon at this pixel of the picture, or the one next to it. */
  wagonAt(x: number): Block | null {
    const behind = this.at - x;
    let best: Car | null = null;
    for (const car of this.cars) if (car.slot && Math.abs(car.back - behind - BODY / 2) < PITCH * 0.75 && (!best || Math.abs(car.back - behind - BODY / 2) < Math.abs(best.back - behind - BODY / 2))) best = car;
    return best;
  }

  /** Where the middle of the wagon that is lit up is, or nothing if it is gone. */
  where(slot: number): number | null {
    const car = this.cars.find((one) => one.slot === slot);
    if (!car) return null;
    const x = this.at - car.back + BODY / 2;
    return x < this.mouth || x > this.width ? null : x;
  }

  build(still: Field, { room, phone }: Place) {
    const { width, height } = still;
    [this.width, this.height] = [width, height];
    const wide = room.right - room.left;
    this.rails = height - (phone ? 44 : 46);
    this.mouth = phone ? 9 : 25;
    const { rails } = this;
    const r = Math.round(Math.min(wide * 0.22, phone ? 30 : 35));
    this.moon = { x: Math.round(room.left + wide * (phone ? 0.4 : 0.46)), y: rails - Math.round(r * 0.86), r };
    moon(still, this.moon.x, this.moon.y, r);
    this.mountains(still, phone);
    const water = height - (phone ? 11 : 13);
    lake(still, water);
    this.arches(still, water);
    this.cliff(phone);
  }

  /** Far ridges behind the rails, the castle on its rock, and mist down to the river, with firs along the banks. */
  private mountains(still: Field, phone: boolean) {
    const { rails, width, height, moon } = this;
    const ridge = (x: number) => rails - 3 - 7 * wavy(x / 23, 61) - 3 * wavy(x / 6, 62);
    for (let x = 0; x < width; x++) {
      const top = Math.round(ridge(x));
      const shine = 1.1 * Math.exp(-(((x - moon.x) / (moon.r * 1.5)) ** 2));
      for (let y = Math.max(top, 0); y < height; y++) still.dot(x, y, y === top ? 7 : mix(2.7 + ((y - top) / 46) * 3.6 + shine, x, y));
    }
    const size = phone ? 0.76 : 1;
    const peak = width - Math.round(phone ? 25 : 36);
    const rock = (x: number) => Math.round(rails - (30 - Math.max(Math.abs(x - peak) - 22 * size, 0) * 1.5 - 5 * wavy(x / 4, 71)) * size);
    for (let x = peak - 60; x < width; x++) {
      const top = rock(x);
      for (let y = top; y < rails; y++) still.dot(x, y, y === top || rock(x - 1) > y ? 6 : noise(((x + (y >> 1)) >> 2) * 31 + (y >> 2) * 977) > 0.84 ? 2 : 1);
    }
    this.panes = castle(still, peak - Math.round(25 * size), rock(peak) + 3, size);
    for (let i = 0; i < width / 5; i++) {
      const [x, far] = [Math.floor(noise(i * 3 + 700) * width), noise(i * 3 + 701)];
      const [foot, high] = [height - (phone ? 10 : 12), 7 + Math.floor(far * 12)];
      for (let j = 0; j < high; j++) {
        const half = Math.round(((j % 4) + 1) * 0.5 + j * 0.16);
        still.rect(x - half, foot - high + j, half * 2 + 1, 1, far > 0.6 ? 2 : 3);
      }
    }
  }

  /** The viaduct: stone upon stone, and an arch between two piers. */
  private arches(still: Field, water: number) {
    const { rails, width, moon } = this;
    const [from, step] = [this.mouth - 8, OPENING + PIER];
    for (let x = Math.max(from, 0); x < width; x++) {
      const along = (((x - moon.x + PIER / 2) % step) + step) % step;
      const pier = along < PIER;
      const off = along - PIER - (OPENING - 1) / 2;
      const crown = rails + 6 + Math.round(OPENING / 2 - Math.sqrt(Math.max((OPENING / 2) ** 2 - off ** 2, 0)));
      const foot = water + (pier ? 3 : 0);
      for (let y = rails; y < (pier ? foot : Math.min(crown, foot)); y++) {
        const [course, row] = [y >> 2, y & 3];
        const joint = row === 3 || (x + (course & 1) * 3) % 6 === 0;
        const stone = 1 + (noise(((x + (course & 1) * 3) / 6 | 0) * 37 + course * 911) > 0.72 ? 1 : 0);
        still.dot(x, y, y === rails ? 9 : y === rails + 1 ? 5 : y === rails + 2 ? 1 : pier && along === 0 ? 5 : !pier && y === crown - 1 ? 6 : joint ? 0 : stone);
      }
      // A cornice under every pier's head.
      if (along < PIER + 1 || along === step - 1) still.dot(x, rails + 7, 6);
      if (pier) still.dot(x, foot, 10);
    }
  }

  /** The mountain on the left, before the train, with the mouth of the tunnel. */
  private cliff(phone: boolean) {
    const { rails, height, mouth } = this;
    this.rock = new Field(mouth + (phone ? 12 : 26), height);
    const { rock } = this;
    const roof = rails - HIGH - 8;
    const face = (y: number) => {
      const ledge = 5 * wavy(y / 7, 91) + 2 * noise((y >> 1) * 13 + 7) - 4;
      if (y < roof) return mouth - 1 - ((roof - y) * (phone ? 0.5 : 0.62) + ((roof - y) >> 3) * 1.6) + ledge;
      return y < rails ? mouth - 3 : mouth + ((y - rails) >> 3) * 2.6 + ledge;
    };
    for (let y = 0; y < height; y++) {
      const edge = Math.round(face(y));
      const above = Math.round(face(y - 1));
      for (let x = 0; x < edge; x++) rock.dot(x, y, x >= above ? 6 : x === edge - 1 ? 5 : x === edge - 2 ? 3 : noise(((x + (y >> 1)) >> 2) * 31 + (y >> 2) * 977) > 0.86 ? 2 : 1);
    }
    // The stones around the mouth, seen from the side.
    for (let y = roof; y < rails; y++) for (let x = mouth - 4; x < mouth + 1; x++) rock.dot(x, y, (rails - y) % 4 === 0 ? 1 : x === mouth ? 9 : x === mouth - 1 ? 7 : 4);
    rock.rect(mouth - 5, roof - 2, 8, 2, 7);
    rock.rect(mouth - 5, roof - 2, 8, 1, 10);
  }

  paint(field: Field, seconds: number, step: number) {
    this.run(step);
    const { rails, width, at } = this;
    this.windows(field, seconds);
    this.bats(field, seconds);
    this.smoke(field, step);
    let gone = 0;
    for (const car of this.cars) {
      const x = Math.round(at - car.back);
      if (x > width + 60) gone++;
      if (x > width || x < -ENGINE) continue;
      if (car.slot) this.wagon(field, x, car, seconds);
      else this.engine(field, x, at);
    }
    if (gone > 20) this.cars.splice(0, gone);
    field.lay(this.rock, 0, 0);
    glints(field, this.height - 12, seconds, Math.max(this.mouth, 12), width, 20);
    // The moon on the river.
    const { moon } = this;
    for (let y = this.height - 12; y < this.height; y += 2) {
      const pick = noise(y * 91 + Math.floor(seconds * 2.2 + y) * 7);
      field.rect(Math.round(moon.x - moon.r * 0.5 + pick * moon.r * 0.6), y, 5 + Math.floor(pick * 9), 1, y > rails + 40 ? 10 : 12);
    }
  }

  /** Moves the train on. What still waits in the mountain says how fast. */
  private run(step: number) {
    const waits = this.end - this.at;
    const wish = this.pace * 1.6;
    let aim = this.pace * Math.min(Math.max(1 + (waits - wish) / (wish * 4), 0.85), 1.7);
    if (this.held && waits < this.pace * 40) aim = this.pace * 0.3;
    this.speed += (aim - this.speed) * Math.min(step * 3, 1);
    this.at += this.speed * step;
  }

  private wagon(field: Field, x: number, { slot, transactions, full }: Car, seconds: number) {
    const top = this.rails - HIGH;
    const lit = slot === this.picked;
    // The axle that couples it to the next one, and all there is of a wagon that is missing.
    field.rect(x - 1, this.rails - 3, PITCH + 1, 1, 6);
    if (transactions < 0) return;
    const [iron, edge] = lit ? [12, 13] : [6, 11];
    field.rect(x, top, BODY, HIGH - 3, 1);
    field.rect(x, top, 1, HIGH - 3, iron);
    field.rect(x + BODY - 1, top, 1, HIGH - 3, iron);
    field.dot(x, top, edge);
    field.dot(x + BODY - 1, top, edge);
    const deep = HIGH - 4;
    const level = 1 + Math.round(full * (deep - 1));
    for (let k = 1; k < BODY - 1; k++) {
      const wave = Math.sin(seconds * 5 + slot * 1.7 + k * 0.9) > 0.72 ? 1 : 0;
      const high = Math.min(level + wave, deep);
      field.rect(x + k, this.rails - 3 - high, 1, high, k === BODY - 2 ? 7 : 8);
      field.dot(x + k, this.rails - 3 - high, 10);
    }
    field.dot(x + 1, this.rails - 4, 9);
    // Wheels.
    const turn = Math.floor(this.at / 2) & 1;
    for (const w of [x, x + BODY - 2]) {
      field.rect(w, this.rails - 2, 2, 2, 0);
      field.dot(w + turn, this.rails - 2, 7);
    }
  }

  private engine(field: Field, x: number, at: number) {
    const { rails } = this;
    const y = rails - ENGINE_ART.height;
    field.lay(ENGINE_ART, x, y);
    const angle = (at / 3) % (Math.PI * 2);
    const [dx, dy] = [Math.round(Math.cos(angle) * 1.6), Math.round(Math.sin(angle) * 1.6)];
    for (const w of [19, 26, 33]) {
      field.lay(WHEEL, x + w - 3, rails - 7);
      field.dot(x + w + (dx > 0 ? 2 : -2), rails - 4, 9);
      field.dot(x + w, rails - 4 + (dy > 0 ? 2 : -2), 9);
    }
    field.line(x + 19 + dx, rails - 4 + dy, x + 33 + dx, rails - 4 + dy, 12);
    field.line(x + 33 + dx, rails - 4 + dy, x + 38, rails - 5, 11);
    const spin = Math.floor(at / 2) & 1;
    for (const w of [2, 8, 38]) {
      field.rect(x + w, rails - 3, 3, 3, 0);
      field.dot(x + w + (spin ? 0 : 2), rails - 3 + (spin ? 0 : 2), 7);
      field.dot(x + w + (spin ? 2 : 0), rails - 3 + (spin ? 2 : 0), 7);
    }
    // Its lamp throws light ahead.
    const [lx, ly] = [x + ENGINE - 1, rails - 11];
    for (let k = 1; k < 30; k++) {
      const half = Math.round(k * 0.2);
      for (let j = -half; j <= half + 1; j++) {
        const [px, py] = [lx + k, ly + j];
        if (px < 0 || px >= field.width || py >= rails) continue;
        const behind = field.at[py * field.width + px];
        if (behind < 9) field.dot(px, py, mix(behind + 2.6 * (1 - k / 30), px, py));
      }
    }
  }

  /** Puts up the steam that already hangs in the air when the picture opens. */
  private steam() {
    for (const car of this.cars) {
      if (car.slot) continue;
      const x = this.at - car.back + CHIMNEY;
      for (let k = 30; k > 0; k--) this.puff(x - k * 3.6, this.rails - 22 - k * 0.6, k * (3.6 / this.pace));
    }
  }

  private puff(x: number, y: number, age: number) {
    const { puffs } = this;
    const i = (puffs.next = (puffs.next + 1) % PUFFS);
    [puffs.x[i], puffs.y[i], puffs.age[i]] = [x + (noise(i * 5) - 0.5) * 3, y + (noise(i * 5 + 1) - 0.5) * (1 + age * 3), age];
  }

  private smoke(field: Field, step: number) {
    const { puffs, rails, width } = this;
    for (const car of this.cars) {
      if (car.slot) continue;
      const x = this.at - car.back + CHIMNEY;
      if (x < this.mouth || x > width + 10 || this.at - car.puffed < 3.6) continue;
      car.puffed = this.at;
      this.puff(x, rails - 22, 0);
    }
    for (let n = 1; n <= PUFFS; n++) {
      const i = (puffs.next + n) % PUFFS;
      const age = (puffs.age[i] += step);
      if (age > STEAM) continue;
      const x = (puffs.x[i] -= step * 3);
      const y = (puffs.y[i] -= step * (6 - age * 1.2));
      const r = 1.6 + age * (1.5 + noise(i * 5 + 2) * 1.1);
      const left = STEAM - age;
      const shade = Math.max(12 - age * 2.1, 5.6);
      for (let dy = -Math.ceil(r); dy <= r; dy++) {
        for (let dx = -Math.ceil(r); dx <= r; dx++) {
          const far = Math.hypot(dx, dy) / r;
          if (far > 1) continue;
          const [px, py] = [Math.round(x + dx), Math.round(y + dy)];
          if (left < 2 && !mix(left * 0.55 * (1.2 - far * 0.5), px, py, 1)) continue;
          field.dot(px, py, mix(shade - (dy / r) * 0.9 - (dx / r) * 0.4, px, py, 0.9));
        }
      }
    }
  }

  private windows(field: Field, seconds: number) {
    this.panes.forEach(([x, y, high], i) => {
      const dim = noise(i * 57 + Math.floor(seconds * 1.7 + i * 0.37) * 131) > 0.86;
      field.rect(x, y, 1, high, dim ? 8 : 11);
    });
  }

  private bats(field: Field, seconds: number) {
    const along = ((seconds + 5) % 19) / 15;
    if (along > 1) return;
    const { moon } = this;
    for (let i = 0; i < 5; i++) {
      const x = Math.round(moon.x + moon.r * (2.6 - 5.2 * along) + [0, 9, 13, 19, 22][i] + Math.sin(seconds * 0.9 + i * 2.1) * 1.5);
      const y = Math.round(moon.y - moon.r * (0.75 - 0.3 * along) + [0, -5, 4, -8, 2][i] + Math.sin(seconds * 1.3 + i * 1.7) * 2);
      const wings = BATS[Math.floor(seconds * 7 + i * 0.6) % 2];
      for (let row = 0; row < 3; row++) for (let k = 0; k < 5; k++) if (wings[row][k] === "#") field.dot(x + k - 2, y + row, 0);
    }
  }
}

/** A driving wheel: a rim, and nothing between its spokes but the night. */
const WHEEL = (() => {
  const wheel = new Field(7, 7);
  for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) {
    const far = Math.hypot(x - 3, y - 3);
    if (far < 3.6) wheel.dot(x, y, far > 2.5 ? 8 : far < 1 ? 10 : 0);
  }
  return wheel;
})();

/** An engine on its way to the right with its tender behind it, without its wheels. */
const ENGINE_ART = (() => {
  const art = new Field(ENGINE, 21, CLEAR);
  const y0 = 21;
  const box = (x: number, up: number, wide: number, high: number, ink: number) => art.rect(x, y0 - up, wide, high, ink);
  // Tender: coal on it, and a drop on its side.
  box(0, 13, 13, 10, 1);
  box(0, 13, 13, 1, 9);
  box(0, 13, 1, 9, 5);
  box(12, 13, 1, 9, 3);
  for (let x = 1; x < 12; x++) box(x, 14 + (noise(x * 7) > 0.5 ? 1 : 0), 1, 2, noise(x * 3) > 0.6 ? 5 : 2);
  box(6, 10, 1, 1, 8);
  box(5, 9, 3, 3, 8);
  art.dot(5, y0 - 8, 10);
  box(0, 4, 14, 1, 6);
  // Cab with warm windows.
  box(14, 18, 9, 14, 1);
  box(13, 19, 11, 1, 10);
  box(13, 18, 11, 1, 4);
  box(14, 17, 1, 13, 6);
  box(16, 16, 2, 4, 12);
  box(19, 16, 3, 4, 12);
  box(16, 13, 2, 1, 9);
  box(19, 13, 3, 1, 9);
  // Boiler, a light line along its back.
  box(23, 14, 18, 9, 1);
  box(23, 14, 18, 1, 10);
  box(23, 13, 18, 1, 4);
  box(23, 8, 18, 1, 7);
  for (const x of [27, 32, 36]) box(x, 13, 1, 6, 3);
  // Domes and chimney.
  box(25, 17, 4, 3, 1);
  box(25, 17, 4, 1, 10);
  box(31, 16, 2, 2, 1);
  box(31, 16, 2, 1, 9);
  box(37, 19, 4, 5, 1);
  box(37, 19, 1, 5, 7);
  box(36, 20, 6, 1, 11);
  // Front, lamp, step and cowcatcher.
  box(41, 14, 1, 9, 7);
  box(42, 13, 1, 7, 3);
  box(42, 12, 3, 3, 12);
  box(43, 11, 2, 1, 13);
  box(14, 6, 28, 1, 8);
  box(36, 6, 5, 3, 3);
  for (let k = 0; k < 5; k++) box(41, 5 - k, 1 + k, 1, k % 2 ? 6 : 9);
  return art;
})();
