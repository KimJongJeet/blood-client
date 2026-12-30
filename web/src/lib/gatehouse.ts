// What stands still in the night of /verify-rpc (`lib/bridge.ts`): the bank on this side with a post, the moat, and the
// gatehouse with its arch on the other side.

import { type Field, mix, noise, wavy } from "./pixels";

/** Where everything stands, in pixels of the picture. The bridge hangs in `hinge` and lies on `edge` when it is down. */
export type Site = { ground: number; edge: number; hinge: number; long: number; post: number; chain: number; top: number };
/** The opening of the gate, from its left jamb. */
export const ARCH = { from: 7, wide: 21, high: 31 };

/** Walls in courses of stone, with light from the upper left. */
function stones(still: Field, x: number, y: number, wide: number, high: number, seed: number) {
  for (let j = 0; j < high; j++) {
    const row = Math.floor(j / 5);
    for (let i = 0; i < wide; i++) {
      const at = i + (row % 2) * 5;
      const seam = j % 5 === 4 || at % 10 === 9;
      const stone = noise(row * 71 + Math.floor(at / 10) * 13 + seed);
      still.dot(x + i, y + j, i === 0 ? 6 : seam ? 1 : j % 5 === 0 && stone > 0.55 ? 4 : stone > 0.8 ? 3 : 2);
    }
  }
}

function battlements(still: Field, x: number, y: number, wide: number) {
  still.rect(x - 1, y - 1, wide + 2, 2, 5);
  for (let i = -1; i < wide; i += 6) {
    still.rect(x + i, y - 5, 4, 5, 2);
    still.rect(x + i, y - 5, 4, 1, 7);
    still.rect(x + i, y - 5, 1, 5, 6);
  }
}

function roof(still: Field, x: number, y: number, wide: number, high: number) {
  for (let j = 0; j < high; j++) {
    const half = ((wide + 3) / 2) * (1 - j / high);
    const [from, to] = [Math.round(x + (wide - 1) / 2 - half), Math.round(x + (wide - 1) / 2 + half)];
    still.rect(from, y - 1 - j, to - from + 1, 1, 1);
    still.dot(from, y - 1 - j, 8);
    if (j < high - 2) still.dot(from + 1, y - 1 - j, 5);
  }
  still.rect(x + ((wide - 1) >> 1), y - high - 4, 1, 5, 2);
}

/** Paints the gatehouse and gives back its windows. */
export function gatehouse(still: Field, { hinge, ground }: Site): [x: number, y: number][] {
  const wall = ground - 57;
  const panes: [number, number][] = [];
  const tower = (x: number, wide: number, high: number, point: number) => {
    stones(still, x, wall - high, wide, high + 4, x);
    still.rect(x - 1, wall - high, wide + 2, 2, 5);
    roof(still, x, wall - high, wide, point);
    panes.push([x + (wide >> 1), wall - high + 7]);
  };
  tower(hinge + 30, 15, 23, 19);
  tower(hinge + 3, 12, 13, 15);
  stones(still, hinge, wall, still.width - hinge, still.height - wall, 3);
  battlements(still, hinge, wall, still.width - hinge);
  // The jambs and the round of the arch, a stone each.
  const { from, wide, high } = ARCH;
  for (let y = -high - 3; y < 0; y++) {
    for (let x = -3; x < wide + 3; x++) {
      if (inside(x, y + 1, 3) && !inside(x, y + 1, 0)) still.dot(hinge + from + x, ground + y, (Math.floor((y + 40) / 4) + (x < wide / 2 ? 0 : 1)) % 2 ? 5 : 4);
    }
  }
  for (const [x, y] of [[hinge + 15, wall + 8], [hinge + 34, wall + 22], [hinge + 42, wall + 22]] as const) panes.push([x, y]);
  return panes;
}

/** Whether a pixel lies in the arch, counted from its left jamb and the ground, `more` pixels wider on every side. */
export function inside(x: number, y: number, more = 0): boolean {
  const { wide, high } = ARCH;
  if (x < -more || x >= wide + more || y > 0) return false;
  const [half, spring] = [wide / 2, high - wide / 2];
  return -y <= spring || Math.hypot(x + 0.5 - half, -y - spring) <= half + more;
}

/** The bank on this side: earth, a wall where it ends, and the post that carries the chain. */
export function bank(still: Field, { ground, edge, post, chain, top }: Site) {
  for (let x = 0; x < edge; x++) {
    const tuft = noise(x * 3 + 5) > 0.72 ? 1 : 0;
    for (let y = ground - tuft; y < still.height; y++) {
      const down = y - ground;
      still.dot(x, y, down <= 0 ? 6 : down === 1 ? 4 : mix(2.6 - Math.min(down / 14, 1.2) + (noise((x >> 1) * 31 + (y >> 1) * 977) > 0.9 ? 1 : 0), x, y));
    }
  }
  stones(still, edge - 9, ground, 9, still.height - ground, 17);
  still.rect(edge - 10, ground - 1, 11, 2, 7);
  // The post, its arm and a brace between them.
  const timber = (x: number, y: number, wide: number, high: number) => {
    still.rect(x, y, wide, high, 3);
    if (high > wide) (still.rect(x, y, 1, high, 7), still.rect(x + wide - 1, y, 1, high, 1));
    else (still.rect(x, y, wide, 1, 7), still.rect(x, y + high - 1, wide, 1, 1));
  };
  timber(post, top - 7, 5, ground - top + 9);
  timber(post - 3, top - 8, chain - post + 6, 4);
  still.rect(post - 3, ground - 3, 11, 4, 2);
  still.rect(post - 3, ground - 3, 11, 1, 6);
  for (const y of [top + 24, top + 50]) still.rect(post, y, 5, 2, 1);
  // The rope: down beside the post, and along the ground to the edge.
  still.rect(chain - 10, top - 4, 1, ground - top, 6);
  still.rect(chain - 10, ground - 3, edge - 3 - chain + 10, 1, 6);
  for (const x of [chain - 9, edge - 4]) {
    still.rect(x - 1, ground - 4, 4, 4, 6);
    still.rect(x, ground - 3, 2, 2, 10);
  }
}

/** Far hills, so that the night does not end at the moat. */
export function ridge(still: Field, foot: number) {
  for (let x = 0; x < still.width; x++) {
    const near = Math.round(foot - 7 * wavy(x / 38, 12) - 3 * wavy(x / 8, 13));
    const far = Math.round(foot - 7 - 11 * wavy(x / 57, 21) - 3 * wavy(x / 11, 22));
    for (let y = Math.min(far, near); y < still.height; y++) still.dot(x, y, y < near ? (y === far ? 5 : mix(3.2, x, y)) : y === near ? 4 : 1);
  }
}
