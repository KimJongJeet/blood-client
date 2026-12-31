import amm from "@/lib/docs/amm.json";
import { QUOTES } from "@/lib/docs/quotes";
import { count } from "@/lib/format";
import { ByteMap } from "../ByteMap";
import { Chapter, partsOf } from "../Chapter";
import { Code, Source } from "../Code";
import { Forms } from "../figures/amm/Forms";
import { Halves } from "../figures/amm/Halves";
import { INPUT, Regions } from "../figures/amm/Regions";
import { Road } from "../figures/amm/Road";
import { Strips } from "../Strips";
import { Table } from "../Table";
import { A, C, Callout, P } from "../Text";

const Part = partsOf("sbpf");
const { build, multiply, units } = amm;
const steps = multiply.sbpf.map((step, i) => `${String(i).padStart(2)}  ${step}`).join("\n");
const cost = (name: string, { all, own, token, token2022 }: (typeof units)["swap"]) => ({
  name,
  note: `${count(all)} units`,
  pieces: [["Our program", own, "seal"], ["Token", token, "number"], ["Token-2022", token2022, "key"]].filter(([, n]) => n) as [string, number, "seal"][],
});

export function BloodToSbpf() {
  return (
    <Chapter slug="sbpf">
      <Part id="road">
        <Road />
        <Strips
          label="What is left after each step"
          strips={[
            { name: "What Blood prints", pieces: [["LLVM code", build.ir, "data"]] },
            { name: "What the program calls", pieces: [["LLVM code", build.small, "data"]] },
            { name: "What Solana runs", pieces: [["Program", build.program, "seal"]] },
          ]}
          caption="The first bar is mostly Blood's standard library. The program reaches next to nothing of it."
        />
        <P>
          The way was found by <A href="https://github.com/arihantbansal/blood-token">blood-token</A>, a token program in Blood. We wrote the script anew for Blood 0.0.28 and for version 3 of sBPF, the only one Solana still takes for new programs. Whatever it does not expect stops the build.
        </P>
      </Part>

      <Part id="runtime">
        <Table
          label="What Blood brings along for Linux, and what becomes of it"
          head={["For Linux", "For Solana", "Why"]}
          widths="164px 180px minmax(0,1fr)"
          rows={[
            ["State of a thread", "A block of zeros", "There is one thread. If anything but the entrypoint still used that state, the build would stop."],
            ["A trap", <>A call of <C>abort</C></>, "A sum that overflows ends the transaction, and nothing has happened."],
            ["Arenas", "Gone", "The program never allocates. Its few tables have fixed places."],
            ["Crash reports", "Gone", "There is nobody to read them."],
            ["Constructors", "Gone", "Solana calls the entrypoint and nothing before it."],
            ["Gaps between functions", "Gone", "Zero bytes are an unknown instruction to Solana's verifier."],
          ]}
        />
      </Part>

      <Part id="function">
        <Forms names={["Blood", "LLVM", "sBPF"]}>
          <Code code={QUOTES.multiply.text} file={QUOTES.multiply.file} />
          <Code code={multiply.ir} file="amm.ll" lang="llvm" />
          <Code code={steps} file="amm.so" lang="asm" />
        </Forms>
        <P>
          The product of two numbers, on its whole way. It leaves as {multiply.sbpf.length} instructions. <C>r1</C> and <C>r2</C> bring the numbers in, <C>r0</C> and <C>r1</C> carry the high and the low half out.
        </P>
      </Part>

      <Part id="wide">
        <Halves />
        <P>
          Solana&apos;s machine has no 128-bit numbers. So the product is put together from halves, and the division goes bit by bit, 64 times. The square root of the first deposit tries one bit after the other as well.
        </P>
      </Part>

      <Part id="memory">
        <Regions />
        <Strips
          label="An account in the input"
          strips={[{ name: "The pool in the input", pieces: [["Flags", 8, "number"], ["Address", 32, "key"], ["Owner", 32, "hash"], ["Lamports and length", 16, "time"], ["Data", 216, "seal"], ["Room to grow", 10_240, "still"], ["Rent epoch", 8, "data"]] }]}
          caption={`A swap brings ${count(INPUT)} bytes, and nearly all of them are room that nobody uses. The program copies none of it. It notes where each account begins and reads there.`}
        />
        <Source name="input" />
      </Part>

      <Part id="calls">
        <ByteMap
          label="One instruction, eight bytes"
          size={8}
          columns={[8, 8]}
          bytes="85000000111afcb6"
          fields={[
            { name: "What to do", at: 0, size: 1, tone: "seal", note: "Call.", value: "0x85" },
            { name: "Registers", at: 1, size: 1, tone: "still", note: "Zero: a call of Solana itself. One would be a function of our own." },
            { name: "Offset", at: 2, size: 2, tone: "still", note: "Only jumps, loads and stores use it." },
            { name: "Number", at: 4, size: 4, tone: "key", note: <>Whom to call, by the hash of its name. This is <C>abort</C>.</>, value: "0xb6fc1a11" },
          ]}
        />
        <Table
          label="The three calls the program makes to Solana"
          head={["Name", "Murmur3 of it", "What for"]}
          widths="minmax(0,1.3fr) 132px minmax(0,1.2fr)"
          rows={[
            [<C key="1">sol_invoke_signed_c</C>, <C key="n">0xa22b9c85</C>, "Moves, prints and burns tokens."],
            [<C key="2">sol_try_find_program_address</C>, <C key="n">0x48504a38</C>, "Finds the authority when a pool opens."],
            [<C key="3">abort</C>, <C key="n">0xb6fc1a11</C>, "Ends it all when something overflows."],
          ]}
        />
        <P>
          The linker would normally leave names to be looked up. The script puts the numbers into the code instead, so the finished file holds no table of names.
        </P>
      </Part>

      <Part id="units">
        <Strips
          label="Compute units of every instruction"
          unit="units"
          strips={[cost("Deposit", units.deposit), cost("Withdraw", units.withdraw), cost("Swap", units.swap), cost("Collect", units.collect), cost("Open", units.open)]}
          caption="Measured with one coin of each token program. A transaction may use 1,400,000 units, so a swap takes well under one percent of that."
        />
        <Callout title="Small before fast">
          Rent is paid for every byte of a program, and a swap is far from any limit. So the build asks for the smallest code, not for the fastest.
        </Callout>
      </Part>
    </Chapter>
  );
}
