// The roadmap: its steps, and the vein they stand along. Blood has come past the last step that is done.
import { CLEAR, type Field, mix, noise } from "./pixels";

export const STEPS: { name: string; says: string; done?: boolean }[] = [
  { name: "Gossip", says: "Finds every other node by itself.", done: true },
  { name: "Verification", says: "Verifies every signature in a block.", done: true },
  { name: "AMM", says: "Swap and pools, written in Blood.", done: true },
  { name: "Every block", says: "Reads the whole chain live, without an RPC.", done: true },
  { name: "Screener", says: "New coins and trades, straight from the blocks.", done: true },
  { name: "Replay", says: "Runs every transaction, so it knows every price and balance." },
  { name: "RPC-free DEX", says: "Your swap goes from our node straight to the leader." },
  { name: "Turbine", says: "Shreds come in without asking for them." },
  { name: "Vote", says: "Votes on blocks like any validator." },
];

/** Half of the vein's thickness and of a station's, in pixels. */
const HALF = 4;
const BEAD = 8;
/** Blood cells: how far apart they are, and how many pixels they move in a second. */
const GAP = 13;
const SPEED = 10;
const CHECK = ["......#", ".....##", "#...##.", "##.##..", ".###...", "..#...."];

/** Paints the vein into the middle of `field`, down where that is higher than wide, with a station at each of the places. */
export function paintRoad(field: Field, seconds: number, stations: number[]) {
  const down = field.height > field.width;
  const [long, mid] = down ? [field.height, field.width >> 1] : [field.width, field.height >> 1];
  const dot = (u: number, v: number, ink: number) => (down ? field.dot(mid + v, u, ink) : field.dot(u, mid + v, ink));
  const done = STEPS.filter((step) => step.done).length;
  const now = seconds % 1.3;
  const beat = Math.exp(-(((now - 0.15) / 0.08) ** 2)) + 0.6 * Math.exp(-(((now - 0.42) / 0.09) ** 2));
  const front = (stations[done - 1] + stations[done]) / 2 + 3 * beat;

  for (let u = 0; u < long; u++) {
    for (let v = -HALF; v <= HALF; v++) {
      const rest = front - (v * v) / 5 - u;
      if (Math.abs(v) === HALF) dot(u, v, u < front ? 6 : 4);
      else dot(u, v, rest <= 0 ? 1 : rest < 1.5 ? 10 : v === 1 - HALF ? 9 : mix(8.3 - (v + HALF) * 0.22, u, v + HALF));
    }
  }
  for (let n = Math.floor((-seconds * SPEED) / GAP) - 1; n * GAP + seconds * SPEED < front - 6; n++) {
    const [u, v] = [Math.floor(n * GAP + seconds * SPEED + noise(n) * 6), Math.floor(noise(n + 5000) * 4) - 2];
    if (u < front - 6) for (let i = 0; i < 3; i++) for (let j = 0; j < 2; j++) dot(u + i, v + j, 11);
  }

  stations.forEach((at, i) => {
    const [x, y] = down ? [mid, at] : [at, mid];
    for (let dy = -BEAD - 1; dy <= BEAD + 1; dy++) {
      for (let dx = -BEAD - 1; dx <= BEAD + 1; dx++) {
        const r = Math.hypot(dx, dy);
        const lit = dx + dy < 0;
        if (r > BEAD + 1.5) continue;
        if (r > BEAD + 0.4) field.dot(x + dx, y + dy, CLEAR);
        else if (r > BEAD - 1) field.dot(x + dx, y + dy, i < done ? (lit ? 13 : 11) : i === done ? (beat > 0.4 ? 10 : 8) : 5);
        else field.dot(x + dx, y + dy, i < done ? mix(8 - (dx + dy) / 9, x + dx, y + dy) : i === done ? 2 : 1);
      }
    }
    if (i < done) CHECK.forEach((row, dy) => [...row].forEach((ink, dx) => ink === "#" && field.dot(x + dx - 3, y + dy - 3, 13)));
  });
}
