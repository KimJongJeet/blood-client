import { hexOf, SHRED } from "@/lib/docs/packets";
import sample from "@/lib/docs/sample.json";
import { count } from "@/lib/format";
import { ByteMap } from "../ByteMap";
import { Chapter, partsOf } from "../Chapter";
import { Source } from "../Code";
import { Flags } from "../figures/Flags";
import { Strips } from "../Strips";
import { Table } from "../Table";
import { C, P } from "../Text";

const Part = partsOf("shreds");
const [inside, part, end] = sample.flags;

export function Shreds() {
  return (
    <Chapter slug="shreds">
      <Part id="map">
        <ByteMap
          label="A data shred, 1,203 bytes"
          size={1203}
          fields={SHRED}
          bytes={hexOf(sample.shred.bytes)}
          caption={`Shred ${sample.shred.index} of slot ${count(sample.slot)}. A dot is a byte, larger the higher its value. All numbers are little-endian.`}
        />
        <P>
          Shreds are cut so that one fits into a single packet. The kind tells where the proof begins, and everything else follows from that.
        </P>
      </Part>

      <Part id="kinds">
        <Strips
          label="The two kinds of data shreds on one scale"
          strips={[
            { name: "0x96", note: "every set but the last", pieces: [["Signature", 64, "seal"], ["Head", 24, "number"], ["Data", 963, "data"], ["Root before", 32, "key"], ["Merkle proof", 120, "hash"]] },
            { name: "0xb6", note: "the last set of our block", pieces: [["Signature", 64, "seal"], ["Head", 24, "number"], ["Data", 899, "data"], ["Root before", 32, "key"], ["Merkle proof", 120, "hash"], ["Who passed it on", 64, "still"]] },
          ]}
          caption="The second kind ends in the signature of the node that passed it on. The tree does not cover it, and the node does not use it."
        />
      </Part>

      <Part id="flags">
        <Flags
          rows={[
            [inside[0], inside[1], "In the middle of a set."],
            [part[0], part[1], "The last of its set. A part of the block ends here."],
            [end[0], end[1], "The last of the block."],
          ]}
        />
        <P>
          A part is what the leader wrote in one go: the header, a batch of entries, the footer, the tick. Only the last shred of a set may end one.
        </P>
      </Part>

      <Part id="refused">
        <Table
          label="Shapes the node refuses"
          head={["Shape", "Why it cannot be"]}
          widths="260px minmax(0,1fr)"
          rows={[
            ["Another length", "A data shred has 1,203 bytes, full or not."],
            ["Another kind", "Only 0x96 and 0xb6 are left on the network."],
            ["Index 32,768 or higher", "Solana lets no block grow that long."],
            ["A set that starts in between", "Sets begin at every 32nd shred."],
            ["A parent that is not older", "Zero slots back would be the block itself."],
            ["Data that runs into the root", "The end has to lie between byte 88 and the root before."],
            ["An end in mid-set", "A part, and with it a block, ends on the last place of a set."],
          ]}
        />
        <Source name="shapes" />
        <P>
          Each check comes before any hash. What passes still has to prove that it belongs to the block, which is what its <C>Merkle proof</C> is for.
        </P>
      </Part>
    </Chapter>
  );
}
