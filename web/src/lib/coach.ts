// What stands at both ends of the road of /roadmap: the coach that lights the lanterns, and the ship it came with.

import { CLEAR, drawn, Field, noise } from "./pixels";

const HORSE = {
  stands: `
...........c....
..........dcc...
.........dccc7..
........ddcccccc
.......ddcc..ccb
8..cccccdcc.....
8ccccccccc......
8ccccccccb......
.ccccccccb......
.cb..bb.cb......
.c...b..c.......
.c...b..c.......
.b...b..b.......`,
  nods: `
................
...........c....
..........dcc...
.........dccc7..
........ddcccccc
8..cccccdcc..ccb
8ccccccccc......
8ccccccccb......
.ccccccccb......
.cb..bb.cb......
.c...b..c.......
.c...b..c.......
.b...b..b.......`,
  runs: `
...........c....
..........dcc...
.........dccc7..
88......ddcccccc
..8....ddcc..ccb
..8ccccccccc....
..ccccccccc.....
..cccccccccc....
.ccb.....bccc...
.cb.......b.cc..
cb.........b..c.
c...........b...
................`,
  gathers: `
................
...........c....
..........dcc...
88.......dccc7..
..8.....ddcccccc
..8cccccdcc..ccb
..ccccccccc.....
..ccccccccb.....
...cccccccb.....
...bcc.bccc.....
....cc.bc.......
...cc...cc......
................`,
};
const BOX = `
.................55
...............555.
.......1111....4c4.
...22222222222..44.
..211111111111244..
.777777777777744...
..8111181111814444.
..81bb18bb118.44...
..81bb18bb118......
..81111811118......
..88888888888......
...877777778.......`;

/** The coach on its way to the right: two pale horses before a red box. `beat` is one of two pictures. */
export function coach(beat: number, stands: boolean): Field {
  const field = new Field(48, 19);
  field.lay(drawn(BOX), 0, 1);
  for (const [x, y, r] of [[5, 14, 4], [13, 15, 3]] as const) {
    for (let k = 0; k < 24; k++) field.dot(Math.round(x + r * Math.cos((k * Math.PI) / 12)), Math.round(y + r * Math.sin((k * Math.PI) / 12)), 10);
    for (let k = 0; k < 2; k++) {
      const turn = (k * Math.PI) / 2 + (beat && !stands ? Math.PI / 4 : 0);
      field.line(Math.round(x - (r - 1) * Math.cos(turn)), Math.round(y - (r - 1) * Math.sin(turn)), Math.round(x + (r - 1) * Math.cos(turn)), Math.round(y + (r - 1) * Math.sin(turn)), 6);
    }
    field.dot(x, y, 12);
  }
  field.line(15, 12, 26, 10, 5);
  field.line(18, 6, 34, 8, 6);
  const [first, second] = stands ? [HORSE.stands, beat ? HORSE.nods : HORSE.stands] : beat ? [HORSE.runs, HORSE.gathers] : [HORSE.gathers, HORSE.runs];
  // The far one a shade darker, and a thin shadow of the near one on it.
  const [away, near] = [drawn(first), drawn(second)];
  for (let i = 0; i < away.at.length; i++) if (away.at[i] !== CLEAR) away.at[i] = Math.max(away.at[i] - 2, 6);
  field.lay(away, 32, 4);
  for (let y = 0; y < near.height; y++) for (let x = 0; x < near.width; x++) if (near.at[y * near.width + x] !== CLEAR) for (const [dx, dy] of [[1, 0], [-1, 0], [0, -1]]) if (field.at[(y + 6 + dy) * field.width + x + 24 + dx] < CLEAR) field.dot(x + 24 + dx, y + 6 + dy, 2);
  field.lay(near, 24, 6);
  return field;
}

/** The same picture to the other side. */
export function turned(field: Field): Field {
  const other = new Field(field.width, field.height);
  for (let y = 0; y < field.height; y++) for (let x = 0; x < field.width; x++) other.at[y * field.width + field.width - 1 - x] = field.at[y * field.width + x];
  return other;
}

/** The ship at the pier, its sails rolled up. `flag` is one of the two pictures of its pennant. */
export function moored(flag: number): Field {
  const ship = new Field(52, 46);
  for (const [x0, y0, x1, y1] of [[17, 3, 2, 29], [17, 3, 32, 6], [32, 5, 50, 25], [17, 5, 9, 31], [17, 5, 25, 31], [32, 7, 26, 31], [32, 7, 39, 31]]) ship.line(x0, y0, x1, y1, 2);
  ship.rect(17, 1, 2, 32, 0);
  ship.rect(32, 4, 2, 29, 0);
  ship.line(40, 32, 51, 25, 0);
  for (const [mast, y, half] of [[17, 9, 7], [17, 18, 10], [32, 11, 6], [32, 19, 9]] as const) {
    ship.rect(mast - half, y, half * 2 + 2, 1, 0);
    // A sail rolled up under its yard.
    for (let k = -half + 1; k <= half; k++) {
      ship.dot(mast + k, y + 1, noise(k + mast * y) > 0.3 ? 12 : 11);
      if (noise(k * 3 + mast * y) > 0.25) ship.dot(mast + k, y + 2, (k + half) % 5 === 0 ? 8 : 10);
    }
  }
  for (let k = 0; k < 8; k++) ship.rect(19 + k, 1 + ((k + flag * 2) % 4 > 1 ? 1 : 0), 1, 3 - Math.floor(k / 4), 8);
  ship.poly([[1, 28], [9, 28], [10, 32], [32, 33], [44, 29], [42, 35], [37, 43], [6, 43], [2, 37]], 1);
  ship.line(1, 28, 9, 28, 8);
  ship.line(10, 32, 32, 33, 8);
  ship.line(32, 33, 43, 29, 8);
  ship.line(4, 37, 40, 37, 3);
  for (const x of [11, 17, 23, 29, 35]) {
    ship.rect(x, 35, 2, 2, 11);
    ship.dot(x + 1, 36, 9);
  }
  ship.rect(4, 31, 2, 2, 12);
  return ship;
}
