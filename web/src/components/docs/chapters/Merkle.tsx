import sample from "@/lib/docs/sample.json";
import { count } from "@/lib/format";
import { Chapter, partsOf } from "../Chapter";
import { Source } from "../Code";
import { Proof } from "../figures/Proof";
import { Hashing } from "../Hashing";
import { Figures, P } from "../Text";

const Part = partsOf("proof");

export function Merkle() {
  return (
    <Chapter slug="proof">
      <Part id="tree">
        <Proof root={sample.roots[5]} leader={sample.leader} slot={count(sample.slot)} />
        <P>
          At every step the shred&apos;s place says on which side our hash belongs: its lowest bit for the first step, the next bit for the second. That is why
          the proof is only hashes, without a word about left and right.
        </P>
        <P>
          The other half of the leaves are coding shreds, made from the first half, so that any 32 of the 64 bring back the set. The node does not need them:
          it asks for every data shred by its index.
        </P>
      </Part>

      <Part id="hashes">
        <Hashing
          label="What is hashed for a leaf and for a branch"
          hashes={[
            { name: "A leaf", into: [["0x00", "number", "1 byte"], ["SOLANA_MERKLE_SHREDS_LEAF", "still", "25 bytes"], ["Bytes 64 to 1,082 of the shred", "data", "1,019 bytes"]], out: "32 bytes" },
            { name: "A branch", into: [["0x01", "number", "1 byte"], ["SOLANA_MERKLE_SHREDS_NODE", "still", "25 bytes"], ["Left", "seal", "20 bytes"], ["Right", "time", "20 bytes"]], out: "32 bytes, 20 go up" },
          ]}
          caption="The first byte keeps the two apart: nobody can pass a branch off as a leaf. A leaf covers all of the shred but its signature and the proof."
        />
      </Part>

      <Part id="code">
        <Source name="climb" />
      </Part>

      <Part id="cost">
        <Figures
          items={[
            ["7", "hashes for a shred"],
            [count(sample.shreds * 7), `hashes for all ${sample.shreds}`],
            [String(sample.roots.length), "signatures by the leader"],
          ]}
        />
        <P>
          Without the tree the leader would have to sign every shred, and we would have to verify {sample.shreds} signatures. With it there is one for each set,
          and a shred that comes alone can still prove where it belongs.
        </P>
      </Part>
    </Chapter>
  );
}
