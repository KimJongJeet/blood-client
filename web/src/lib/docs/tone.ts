// What the colours in the drawings stand for. Every drawing of the docs takes its colours from here.

export const TONES = {
  /** Signatures. */
  seal: { fill: "#d3202b", ink: "#ffffff" },
  /** Hashes that lead to a signed root. */
  hash: { fill: "#8c1822", ink: "#ffffff" },
  /** Keys, and hashes that name something else. */
  key: { fill: "#ff7f79", ink: "#1b0305" },
  /** Numbers: tags, sizes, places. */
  number: { fill: "#efe7e4", ink: "#0b0b0c" },
  /** Clocks. */
  time: { fill: "#ffc9a8", ink: "#1f0f06" },
  /** What is carried. */
  data: { fill: "#55555c", ink: "#ffffff" },
  /** Always the same, or not read by us. */
  still: { fill: "#29292d", ink: "#e9e9ea" },
} as const;

export type Tone = keyof typeof TONES;
