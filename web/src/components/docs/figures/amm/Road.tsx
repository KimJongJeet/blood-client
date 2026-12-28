import amm from "@/lib/docs/amm.json";
import { count, size } from "@/lib/format";
import { Flow, type FlowBox } from "../../Flow";

const { build, lines } = amm;
const all = Object.values(lines);

/** What each step takes in and hands on, in order. */
const STEPS: Omit<FlowBox, "at" | "size">[] = [
  { title: "Blood", lines: [`${all.length} files,`, `${all.reduce((a, b) => a + b, 0)} lines`], look: "heart" },
  { title: "blood build", lines: ["LLVM code for Linux", `${build.pieces} files, ${size(build.ir)}`] },
  { title: "patch", lines: ["Blood's runtime out", `one file, ${size(build.linked)}`] },
  { title: "opt", lines: ["what nobody calls, out", size(build.small)] },
  { title: "clang", lines: ["Solana's LLVM, sBPF v3", size(build.object)] },
  { title: "ld.lld", lines: ["a program", `${count(build.program)} bytes`], look: "heart" },
];

/** From the source to a file that Solana runs. */
export function Road() {
  const wide = [[0, 4], [246, 4], [492, 4], [492, 164], [246, 164], [0, 164]] as const;
  return (
    <Flow
      label="Six steps from Blood to a Solana program: Blood prints LLVM code, a script takes the Linux runtime out, opt drops what is not called, Solana's clang makes sBPF of it, and the linker writes the program."
      wide={{
        size: [696, 268],
        boxes: STEPS.map((step, i) => ({ ...step, at: wide[i], size: [204, 100] as const })),
        veins: [
          { through: [[204, 54], [246, 54]], drops: 1, time: 1 },
          { through: [[450, 54], [492, 54]], drops: 1, time: 1 },
          { through: [[594, 104], [594, 164]], drops: 1, time: 1 },
          { through: [[492, 214], [450, 214]], drops: 1, time: 1 },
          { through: [[246, 214], [204, 214]], drops: 1, time: 1 },
        ],
      }}
      tall={{
        size: [343, 676],
        boxes: STEPS.map((step, i) => ({ ...step, at: [56, 2 + i * 116] as const, size: [232, 88] as const })),
        veins: STEPS.slice(1).map((_, i) => ({ through: [[172, 90 + i * 116], [172, 118 + i * 116]] as const, drops: 1, time: 1 })),
      }}
    />
  );
}
