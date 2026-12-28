import amm from "@/lib/docs/amm.json";
import { count } from "@/lib/format";
import { type Tone, TONES } from "@/lib/docs/tone";
import { Figure } from "../../Figure";

const HEAD = 88;
const ROOM = 10_240;
const EPOCH = 8;
/** An account takes its head, its data on a multiple of eight, room to grow and its rent epoch. One named twice takes 8 bytes. */
const seat = (len: number) => HEAD + Math.ceil(len / 8) * 8 + ROOM + EPOCH;
const { accounts } = amm.pool;
/** Both sides of the pool belong to the same token program, so the last account is one that was named before. */
export const INPUT = 8 + accounts.slice(0, -1).reduce((sum, len) => sum + seat(len), 0) + 8 + 8 + 17 + 32;

const REGIONS: [at: string, name: string, size: string, text: string, tone: Tone][] = [
  ["0x0_0000_0000", "Constants", "72 bytes", "Where a pool keeps the fields of side A and of side B.", "still"],
  ["0x1_0000_0000", "Code", `${count(amm.build.code)} bytes`, `${count(amm.build.code / 8)} instructions of eight bytes.`, "seal"],
  ["0x2_0000_0000", "Stack", "4 KB a call", "Whatever does not fit into ten registers.", "data"],
  ["0x3_0000_0000", "Heap", "32 KB", "Fixed places in the first 745 bytes: where each account lies, and the calls we make.", "key"],
  ["0x4_0000_0000", "Input", `${count(INPUT)} bytes`, "The accounts, the instruction and our own address. All that a swap ever sees.", "number"],
];

/** The five places a program can point to. */
export function Regions() {
  return (
    <Figure label="The memory of a program: constants, code, stack, heap and input, each at its own multiple of four gigabytes" className="grid gap-1.5">
      {REGIONS.map(([at, name, size, text, tone]) => (
        <div key={at} className="grid grid-cols-[minmax(0,1fr)] overflow-hidden rounded-[11px] bg-white/[0.045] sm:grid-cols-[176px_minmax(0,1fr)]">
          <span className="flex items-center px-4 py-2 font-mono text-[15.5px] font-semibold" style={{ background: TONES[tone].fill, color: TONES[tone].ink }}>{at}</span>
          <span className="grid gap-x-5 px-4 py-3 md:grid-cols-[104px_minmax(0,1fr)] md:items-baseline">
            <span className="text-[17px] font-semibold">{name}</span>
            <span className="text-[16.5px] leading-[1.5] text-white/70"><span className="font-semibold text-[#ffc9a8]">{size}.</span> {text}</span>
          </span>
        </div>
      ))}
    </Figure>
  );
}
