import { type Field, mix } from "@/lib/pixels";

type Place = { x: number; y: number; w: number; h: number };
type Look = {
  /** How much blood is in it, 0 to 1. */
  share?: number;
  /** Moves the blood. */
  seconds?: number;
  /** A full one that hangs behind another. */
  behind?: boolean;
  /** Something else lies on it in place of the cross. */
  bare?: boolean;
};

/** A blood bag in large pixels, straight on. It hangs from `rail`; its ports stand five pixels out below its place. */
export function bloodBag(field: Field, { x, y, w, h }: Place, rail: number, { share = 0, seconds = 0, behind = false, bare = false }: Look) {
  const [skin, edge] = behind ? [6, 5] : [12, 11];
  const middle = x + (w >> 1);
  field.rect(middle, rail, 1, y - rail + 2, edge);
  // Two sheets of plastic with cut corners, a slit to hang it by, and the pocket.
  field.rect(x + 1, y, w - 2, h, skin);
  field.rect(x, y + 1, w, h - 4, skin);
  field.rect(x + w - 1, y + 1, 1, h - 4, edge);
  field.rect(x + 2, y + h - 1, w - 4, 1, edge);
  field.rect(middle - 4, y + 2, 9, 2, behind ? 2 : 6);
  const [px, py, pw, ph] = [x + 2, y + 6, w - 4, h - 9];
  field.rect(px, py, pw, ph, 1);
  if (behind) return field.rect(px, py, pw, ph, 5);

  if (share > 0.001) {
    const top = py + ph * (1 - Math.max(share, 0.05) * 0.94);
    for (let i = 0; i < pw; i++) {
      const level = Math.round(top + Math.sin(i / 5 + seconds * 1.9) * 0.9 + Math.sin(i / 2.6 - seconds * 1.3) * 0.4);
      for (let j = Math.max(level, py); j < py + ph; j++) field.dot(px + i, j, j === level ? 10 : j === level + 1 ? 9 : mix(8 - 2.2 * ((j - level) / ph) - (i > pw - 4 ? 1 : 0), px + i, j));
    }
  }
  field.rect(px + 1, py + 2, 1, ph - 12, 12);
  field.rect(px + 1, py + ph - 8, 1, 3, 12);
  if (!bare) {
    const [lw, lh] = [Math.round(w * 0.56) | 1, Math.round(w * 0.5)];
    const [lx, ly] = [middle - (lw >> 1), py + Math.round(ph * 0.16)];
    field.rect(lx, ly, lw, lh, 13);
    field.rect(lx, ly + lh - 1, lw, 1, 11);
    const arm = Math.max(Math.round(w * 0.15), 3);
    field.rect(middle - (arm >> 1), ly + 3, arm, lh - 7, 8);
    field.rect(middle - (lh >> 1) + 4, ly + ((lh - arm) >> 1) - 1, ((lh >> 1) - 4) * 2 + 1, arm, 8);
  }
  // Ports, two of them closed.
  for (const side of [-1, 1]) {
    const at = middle + side * Math.round(w * 0.26);
    field.rect(at - 1, y + h, 3, 3, 11);
    field.rect(at - 2, y + h + 3, 5, 2, 13);
  }
  field.rect(middle - 3, y + h - 1, 7, 3, 11);
}
