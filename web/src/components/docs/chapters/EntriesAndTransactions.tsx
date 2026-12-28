import { FOOTER, HEADER, hexOf, sizeOf, TICK } from "@/lib/docs/packets";
import sample from "@/lib/docs/sample.json";
import type { Tone } from "@/lib/docs/tone";
import { count } from "@/lib/format";
import { ByteMap } from "../ByteMap";
import { Chapter, partsOf } from "../Chapter";
import { Source } from "../Code";
import { Entries, type Entry } from "../figures/Entries";
import { Flow, type FlowBox, type FlowVein } from "../Flow";
import { Hashing } from "../Hashing";
import { type Piece, Strips } from "../Strips";
import { Table } from "../Table";
import { C, Callout, P } from "../Text";

const Part = partsOf("entries");

/** The pieces of a transaction under the names that all three kinds share. */
const SHARED: Record<string, [string, Tone]> = {
  "how many signatures": ["Counts and marks", "number"],
  counts: ["Counts and marks", "number"],
  "mark and counts": ["Counts and marks", "number"],
  "mark, counts and settings": ["Counts and marks", "number"],
  "how many instructions and accounts": ["Counts and marks", "number"],
  signatures: ["Signature", "seal"],
  accounts: ["Accounts", "key"],
  "recent block hash": ["Recent block hash", "hash"],
  instructions: ["Instructions", "data"],
  "lookup tables": ["Lookup tables", "time"],
  settings: ["Settings", "still"],
};
const KINDS: Record<string, string> = { legacy: "Legacy", v0: "v0", v1: "v1" };

const batches = sample.body - [sample.header, sample.footer, sample.tick].reduce((sum, text) => sum + Buffer.from(text, "base64").length, 0);
const stages: Omit<FlowBox, "at" | "size">[] = [
  { title: "Header", lines: ["names the parent", "54 bytes"] },
  { title: "Entries", lines: [`${sample.entries.length} in 8 parts`, `${count(batches)} bytes`], look: "heart" },
  { title: "Footer", lines: ["who, when, what", "557 bytes"] },
  { title: "Tick", lines: ["one last hash", "56 bytes"] },
];

export function EntriesAndTransactions() {
  return (
    <Chapter slug="entries">
      <Part id="chain">
        <Entries entries={sample.entries as unknown as Entry[]} tick={Buffer.from(sample.tick, "base64").toString("hex", 16, 20)} />
        <P>
          Every entry carries a hash over the one before. The first builds on the last hash of the parent, so the chain runs on from block to block. Change one
          signature in the middle, and every hash after it is wrong.
        </P>
      </Part>

      <Part id="order">
        <Flow
          label="The order of a block: header, entries, footer, tick"
          wide={{
            size: [696, 146],
            boxes: stages.map((stage, i): FlowBox => ({ ...stage, at: [i * 181, 38], size: [153, 104] })),
            veins: [...[0, 1, 2].map((i): FlowVein => ({ through: [[i * 181 + 153, 90], [(i + 1) * 181 - 3, 90]] })), { through: [[300, 38], [300, 12], [214, 12], [214, 35]] }],
          }}
          tall={{
            size: [343, 520],
            boxes: stages.map((stage, i): FlowBox => ({ ...stage, at: [50, i * 138 + 2], size: [220, 100] })),
            veins: [...[0, 1, 2].map((i): FlowVein => ({ through: [[160, i * 138 + 102], [160, (i + 1) * 138 - 1]] })), { through: [[270, 214], [304, 214], [304, 166], [273, 166]] }],
          }}
          caption="Only entries may repeat. The tick stands alone in the last part. Anything out of turn, and the block is refused."
        />
      </Part>

      <Part id="entry">
        <Hashing
          label="How the hash of an entry is made"
          hashes={[
            { name: "An entry with transactions", into: [["The hash before", "key", "32 bytes"], ["Root of its signatures", "seal", "32 bytes"]], out: "its hash" },
            { name: "A tick", into: [["The hash before", "key", "32 bytes"]], out: "its hash" },
            { name: "A signature as a leaf of that root", into: [["0x00", "number", "1 byte"], ["Signature", "seal", "64 bytes"]], out: "32 bytes" },
            { name: "A branch", into: [["0x01", "number", "1 byte"], ["Left", "hash", "32 bytes"], ["Right", "hash", "32 bytes"]], out: "32 bytes" },
          ]}
          caption="The same idea as the shred tree, with other prefixes, and whole hashes go up. A branch without a partner is joined with itself."
        />
        <Source name="link" />
      </Part>

      <Part id="marks">
        <ByteMap label="The header, 54 bytes" size={sizeOf(HEADER)} columns={[27, 14]} fields={HEADER} bytes={hexOf(sample.header)} caption="The header, 54 bytes. It is all that the first set of our block carries." />
        <ByteMap label="The footer, 557 bytes" size={sizeOf(FOOTER)} fields={FOOTER} bytes={hexOf(sample.footer)} caption="The footer, 557 bytes. Its time tells how far behind the leader the node is." />
        <ByteMap label="The tick, 56 bytes" size={sizeOf(TICK)} columns={[28, 14]} fields={TICK} bytes={hexOf(sample.tick)} caption="The tick, 56 bytes, and the end of the block. The next block begins its chain with this hash." />
      </Part>

      <Part id="transactions">
        <Strips
          label="A transaction of each kind on one scale"
          strips={sample.examples.map(({ kind, pieces }) => ({
            name: `${KINDS[kind]}, one of ${sample.kinds[kind as keyof typeof sample.kinds]} in our block`,
            pieces: pieces.map(([name, bytes]): Piece => [SHARED[name as string][0], bytes as number, SHARED[name as string][1]]),
          }))}
          caption="Real transactions of the block. What is signed is the message: what stands behind the signatures, or in front of them in v1."
        />
        <Table
          label="How the three kinds differ"
          head={["Kind", "First byte", "How it goes on"]}
          named={[1]}
          widths="90px 130px minmax(0,1fr)"
          rows={[
            ["Legacy", <>1 to 127</>, "How many signatures there are. They come first, then the message."],
            ["v0", <>1 to 127</>, <>The same, but the message starts with <C>0x80</C> and may name more accounts through lookup tables.</>],
            ["v1", <C key="mark">0x81</C>, "The message comes first and the signatures last. Heads, accounts and data of all instructions stand in columns."],
          ]}
        />
        <P>
          A transaction does not say how long it is. The node has to read each one to its end to find the next, {sample.transactions} times in this block. Counts
          that cannot be, an account that is not there, a padded number: each of them ends the reading.
        </P>
      </Part>

      <Part id="flaws">
        <Table
          label="What can be wrong with a block that came in whole"
          head={["Flaw", "What it means", "Verdict"]}
          named={[2]}
          widths="150px minmax(0,1fr) 150px"
          rows={[
            ["Unreadable", "Something is cut short, or of a kind that is newer than we are.", "Put aside"],
            ["Unordered", "A part is out of turn, or a tick stands where it should not.", "Refused"],
            ["Broken chain", "An entry or a set does not follow from the one before.", "Refused"],
            ["Bad signature", "One of all the signatures on its transactions does not hold.", "Refused"],
          ]}
        />
        <Callout look="rule" title="First the leader, then the verdict">
          A shred only gets in under its leader&apos;s signature. So whatever is wrong with a block, its leader wrote it. Nobody else can get a block refused.
        </Callout>
      </Part>
    </Chapter>
  );
}
