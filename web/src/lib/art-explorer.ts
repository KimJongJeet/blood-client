// The small pictures of the explorer, a character for every pixel, as in `lib/art.ts`.

/** The wagon of a block, empty first and full last. */
export const WAGONS = Array.from({ length: 10 }, (_, level) => {
  const inside = Array.from({ length: 9 }, (_, row) => {
    const deep = row - (9 - level);
    return deep < 0 ? "111111111" : deep === 0 ? "aaaaaaaaa" : "988888887";
  });
  return ["b...........b", ...inside.map((row) => `6.${row}.6`.replaceAll(".", "1")), "6666666666666", ".bbbbbbbbbbb.", "..000...000..", "..070...070..", "..000...000.."].join("\n");
});
