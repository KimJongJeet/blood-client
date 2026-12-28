import { ENDING, hexOf } from "@/lib/docs/packets";
import sample from "@/lib/docs/sample.json";
import { count, short } from "@/lib/format";
import { ByteMap } from "../ByteMap";
import { Chapter, partsOf } from "../Chapter";
import { Source } from "../Code";
import { IdTree } from "../figures/IdTree";
import { Walk } from "../figures/Walk";
import { Flow } from "../Flow";
import { Table } from "../Table";
import { Callout, P } from "../Text";

const Part = partsOf("block-id");
const mono = (text: string) => <tspan className="font-mono text-[15px]">{text}</tspan>;

export function BlockId() {
  const ours = ["slot", count(sample.slot)] as const;
  return (
    <Chapter slug="block-id">
      <Part id="sets">
        <Walk roots={sample.roots} fills={sample.fills} tail={sample.tail} />
        <P>
          The leader signs every root, so a set needs none of the others to be let in. Once the block is whole, the node goes along the chain, which shows that
          all sets are of the same version of it.
        </P>
      </Part>

      <Part id="gate">
        <Table
          label="What a shred has to show before it is let in"
          head={["Has to be so", "Otherwise"]}
          widths="minmax(0,1fr) minmax(0,1fr)"
          rows={[
            ["Slot and parent as in the others, version as in the network", "It is of another block, or of another network."],
            ["First of its set: the leader signed the root it leads to", "It is forged, or somebody else made it."],
            ["Any other: it leads to the root of the first", "It is forged, or of another version of the set."],
            ["Its place is still empty", "We have it already."],
            ["No set comes after the one with the end flag", "The block would go on after its end."],
            ["It names the same root before as its neighbours", "The set would have two pasts."],
          ]}
        />
        <Source name="gate" />
        <P>A set costs one signature and a proof for each shred, whichever of them comes first.</P>
      </Part>

      <Part id="id">
        <IdTree levels={[[...sample.roots, sample.endingHash], ...sample.levels]} id={sample.id} />
        <P>
          The block id is a tree over trees, with the same branches as in the <a href="/docs/proof" className="text-accent underline decoration-accent/40 underline-offset-4 hover:text-white">Merkle proof</a>.
          Fourteen leaves make seven branches. The seventh has no partner on the next level, so it is joined with itself: the double line.
        </P>
      </Part>

      <Part id="ending">
        <ByteMap label="What the last leaf is made of, 44 bytes" size={44} columns={[22, 11]} fields={ENDING} bytes={hexOf(sample.ending)} caption="The last leaf is the SHA-256 of these 44 bytes, without a prefix." />
      </Part>

      <Part id="heir">
        <Flow
          label="The next block names our block id as its parent"
          wide={{
            size: [696, 176],
            boxes: [
              { at: [0, 22], size: [286, 132], title: "Our block", lines: [ours.join(" "), <>made by {mono(short(sample.leader, 4))}</>, <>id {mono(short(sample.id, 5))}</>], look: "heart" },
              { at: [410, 22], size: [286, 132], title: "The next block", lines: [`slot ${count(sample.nextSlot)}`, <>made by {mono(short(sample.next, 4))}</>, <>parent id {mono(short(sample.id, 5))}</>] },
            ],
            veins: [{ through: [[410, 88], [290, 88]], label: "builds on", labelAt: [348, 74] }],
          }}
          tall={{
            size: [343, 344],
            boxes: [
              { at: [20, 2], size: [303, 132], title: "The next block", lines: [`slot ${count(sample.nextSlot)}`, <>made by {mono(short(sample.next, 4))}</>, <>parent id {mono(short(sample.id, 5))}</>] },
              { at: [20, 208], size: [303, 132], title: "Our block", lines: [ours.join(" "), <>made by {mono(short(sample.leader, 4))}</>, <>id {mono(short(sample.id, 5))}</>], look: "heart" },
            ],
            veins: [{ through: [[171, 134], [171, 204]], label: "builds on", labelAt: [184, 176], anchor: "start" }],
          }}
        />
        <P>
          The first shred of a block holds its header, and the header names the parent&apos;s id. If that is the id we worked out ourselves, another leader has
          signed that it builds on the very block we verified.
        </P>
        <Callout title="The run">
          Blocks that pass one after the other, each naming the one before, make a run. A block that is missed or refused ends it, and the next one that passes
          starts a new one.
        </Callout>
      </Part>
    </Chapter>
  );
}
