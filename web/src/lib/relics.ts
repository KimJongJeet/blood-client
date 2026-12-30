// What stands in the chambers under the castle: a thing for every kind of program that a transaction calls.

import { drawn, type Field } from "./pixels";

/** Tokens: coins in two piles. */
const COINS = `
.dddd........
cddddc.......
a9999a.......
cddddc.......
a9999a..dddd.
cddddc.cddddc
a9999a.a9999a
cddddc.cddddc
a9999a.a9999a
cddddc.cddddc`;
/** A new token account: a cabinet with drawers. */
const CABINET = `
ccccccccccb
c777777777b
c77dd7dd77b
ccccccccccb
c777777777b
c77dd7dd77b
ccccccccccb
c777777777b
c77dd7dd77b
bbbbbbbbbba`;
/** The system: a cogwheel. */
const COG = `
...cc.cc...
.cccbbbccc.
.cbbbbbbbc.
ccbb777bbcb
.cb77777bb.
.cb77777bb.
cbbb777bbbb
.cbbbbbbbb.
.bbbbbbbbb.
...bb.bb...`;
/** The budget: an hourglass. */
const GLASS = `
.ddddddddd.
..c.....c..
..c88888c..
..cb888bc..
...cb8bc...
....c8c....
...c.8.c...
..c..8..c..
..c.888.c..
.ddddddddd.`;
/** Fees: a purse. */
const PURSE = `
....c.c....
....ddd....
.....a.....
...ccccc...
..cccccbb..
.cccdcdcbb.
.ccccdccbb.
.cccdcdbbb.
.ccccbbbba.
..cbbbbba..`;
/** pump.fun: its pill. */
const PILL = `
......9998.
.....999998
....9a99988
...ddd99988
..dddddd88.
.ddddddcc..
ddddddcc...
dddddcc....
cdddcc.....
.cccc......`;
/** A message: a letter with its seal. */
const LETTER = `
...........
ddddddddddd
dcdddddddcd
ddcdddddcdd
dddcdddcddd
ddddc9cdddd
dddd999dddd
ddddd9ddddd
ddddddddddd
ccccccccccc`;
/** A trade: a cauldron over its fire. */
const CAULDRON = `
.....a...b.....
...b..9.a......
....9a..9.a....
.c.a99a99a9b.a.
cbbbbbbbbbbbbba
.89a99899a9988.
.6677777776655.
666777777766555
667777776666555
666777766665554
.6666666655554.
..66665555544..
..5..55544..4..
..5.b9.a.b9.4..
.b9a9bab9a9ab9.`;
/** Whoever looks for the best way: a signpost. */
const SIGNPOST = `
.....b.....
.dddddddd..
.d999999dd.
.dddddddd..
.....b.....
..dddddddd.
.dd999999d.
..dddddddd.
.....b.....
.....b.....
....bab....`;
/** Lighthouse, which looks after the accounts. */
const LIGHTHOUSE = `
...ddd...
..d999d..
a.dd9dd.a
..d999d..
..ddddd..
...ccc...
...888...
...ccc...
..88888..
..ccccc..
..88888..
.bbbbbbb.`;
/** Nobody knows this one: somebody in a hood. */
const HOOD = `
....666....
...66666...
..6600066..
..60a0a06..
..6000006..
..6600066..
.666666655.
66666666555
66666665555
66666665555`;
/** Where a drop ended. */
export const SKULL = `
..ddddddd..
.ddddddddd.
ddddddddddc
dd00ddd00dc
d0000d0000c
dd00ddd00dc
dddd000dddc
.dddddddcc.
..d0d0d0c..
..dcdcdcc..`;

/** What lies in the ground around the castle. */
const BONES = [
  `
..4444..
.444444.
44244244
41.41.44
44444444
.44.444.
..4242..`,
  `
44......44
444444444.
.444444444
44......44`,
  `
...4...
.44444.
...4...
4444444
...4...
.44444.
...4...
..444..`,
];

const KINDS: [RegExp, string][] = [
  [/^(SPL Token|Token-2022)/, COINS],
  [/^Associated Token/, CABINET],
  [/^System/, COG],
  [/^Compute Budget/, GLASS],
  [/ Fees$/, PURSE],
  [/^Memo/, LETTER],
  [/^pump\.fun/, PILL],
  [/^Lighthouse/, LIGHTHOUSE],
  [/Aggregator|Route|OKX|DFlow/, SIGNPOST],
  [/AMM|CPMM|CLMM|Swap|Raydium|Meteora|Orca|Phoenix|OpenBook/, CAULDRON],
];
const made = new Map<string, Field>();
const once = (art: string) => {
  if (!made.has(art)) made.set(art, drawn(art));
  return made.get(art)!;
};

/** The thing for a program, by its name and by what it did. */
export const relicArt = (name: string, did: string | null): string => KINDS.find(([kind]) => kind.test(name))?.[1] ?? (/^(Bought|Sold|Swapped)$/.test(did ?? "") ? CAULDRON : HOOD);
export const relic = (name: string, did: string | null): Field => once(relicArt(name, did));
export const skull = (): Field => once(SKULL);
export const bones = (i: number): Field => once(BONES[i % BONES.length]);

/** The blood that a transaction has for its work, in units, as every bag of blood has them: `part` of it is left. */
export function bag(part: number): string {
  const [wide, high] = [18, 21];
  const top = part > 0 ? Math.min(Math.round((1 - part) * (high - 3)) + 1, high - 3) : high;
  const row = (y: number) => {
    const corner = Math.max(2 - y, y - (high - 3), 0);
    return Array.from({ length: wide }, (_, x) => {
      const [left, right] = [x - corner, wide - 1 - corner - x];
      if (left < 0 || right < 0) return ".";
      if (left === 0 || y === 0) return "c";
      if (right === 0 || y === high - 1) return "a";
      if (y > 8 && y < 16 && x > 5 && x < 12) return y % 2 || x === 6 || x === 11 ? "d" : "7";
      if (y < top) return left === 2 && y > 2 ? "5" : "3";
      return y === top ? "b" : left < 3 ? "9" : right < 4 ? "7" : "8";
    }).join("");
  };
  const middle = (ink: string) => ".".repeat(8) + ink + ".".repeat(8);
  return [middle("cc"), ".......c..c.......", middle("cc"), ...Array.from({ length: high }, (_, y) => row(y)), middle("ca"), middle("98"), middle("98"), middle("98")].join("\n");
}
