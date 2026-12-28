import { type Field, mix, noise, wavy } from "./pixels";

/** A bank of cloud from `x0` to `x1` that stands on `base`, in steps of two pixels. */
export function bank(field: Field, x0: number, x1: number, base: number, high: number, seed: number, [rim, light, body, deep]: [number, number, number, number]) {
  const puffs: [x: number, y: number, r: number][] = [];
  for (let x = x0, i = 0; x < x1; i++) {
    const r = 5 + noise(seed * 101 + i) * high * 0.36;
    const lift = noise(seed * 103 + i) ** 1.4 * (high - r) * Math.sin((Math.PI * Math.min(Math.max((x - x0) / (x1 - x0), 0.06), 0.94)) ** 0.9);
    puffs.push([x + r, base - lift, r]);
    x += r * (0.9 + 0.5 * noise(seed * 107 + i));
  }
  for (let x = Math.floor(x0 / 2) * 2; x < x1; x++) {
    const at = Math.floor(x / 2) * 2 + 1;
    let top = base;
    for (const [px, py, r] of puffs) {
      const off = at - px;
      if (Math.abs(off) < r) top = Math.min(top, py - Math.sqrt(r * r - off * off));
    }
    top = Math.round(top / 2) * 2;
    for (let y = top; y < base; y++) {
      const depth = y - top;
      const t = depth / Math.max(high * 0.62, 1);
      field.dot(x, y, depth < 2 ? rim : depth < 4 + 2 * Math.round(wavy(x / 5, seed)) ? light : mix(body - (body - deep) * Math.min(t * 1.6 - 0.3, 1) - 0.2, x, y, 0.8));
    }
  }
}
