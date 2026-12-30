// Every client gets the cap colour of a real blood tube. The numbers are Solana's own.

const CAPS: Record<number, [name: string, cap: string]> = {
  0: ["Solana Labs", "#c9c9c9"],
  1: ["Jito", "#86c5e8"],
  2: ["Frankendancer", "#f4df4e"],
  3: ["Agave", "#a48ad8"],
  4: ["Paladin", "#d8453f"],
  5: ["Firedancer", "#f07a2b"],
  6: ["BAM", "#e3b23c"],
  7: ["Sig", "#8b8f94"],
  8: ["Rakurai", "#a3a8ae"],
  9: ["Harmonic Firedancer", "#4d73e0"],
  10: ["Harmonic Agave", "#4fa871"],
  11: ["Harmonic Frankendancer", "#38a39d"],
  12: ["FireBAM", "#f09bb4"],
  13: ["Raiku", "#ececec"],
  45325: ["Blood Client", "#df2f34"],
};

const OTHER: [string, string] = ["Other", "#8a7f7f"];

export const clientName = (client: number) => (CAPS[client] ?? OTHER)[0];
export const capColour = (client: number) => (CAPS[client] ?? OTHER)[1];
