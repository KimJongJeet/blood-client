import sample from "@/lib/docs/sample.json";
import { short } from "@/lib/format";
import { Chapter, partsOf } from "../Chapter";
import { Source } from "../Code";
import { Checks } from "../figures/Checks";
import { Suspects } from "../figures/Suspects";
import { Hashing } from "../Hashing";
import { Strips } from "../Strips";
import { Table } from "../Table";
import { A, C, Callout, P } from "../Text";

const Part = partsOf("leader");

export function Leader() {
  return (
    <Chapter slug="leader">
      <Part id="whose">
        <Suspects />
        <P>
          Whose turn it is follows from the stakes, and our server <A href="/docs/quic#schedule">draws the list</A> for every epoch. Until the node has it, after a
          start or alone on a PC, it finds the leader without: the leader signed the first set of its block, and its key is in the roster. So the node tries the keys
          of all nodes that take in blocks, and begins with those it saw lead most often. The one that fits holds for all four slots of the turn.
        </P>
        <Source name="suspects" />
      </Part>

      <Part id="order">
        <Checks sets={sample.roots.length} signatures={sample.signatures} />
        <P>
          Signatures are the heavy part of a block. The node verifies eight of them, looks after its sockets, and goes on with the next eight. Our block has{" "}
          {sample.roots.length + sample.signatures}, and the whole chain takes about 1,900 a second.
        </P>
      </Part>

      <Part id="covers">
        <Table
          label="What each signature covers"
          head={["Signed by", "Over", "In our block"]}
          named={[2]}
          widths="190px minmax(0,1fr) 110px"
          rows={[
            ["The leader", "The 32-byte root of one set of shreds.", String(sample.roots.length)],
            ["Those who pay and act", "The message of a transaction: all of it but the signatures.", String(sample.signatures)],
            ["A node, in gossip", "Its own record, byte for byte.", "none"],
            ["A node, for a ping", "A token of 32 bytes, or its hash in the pong.", "none"],
            ["We, for repair", <>The tag, and everything behind the signature. The peer drops it if not.</>, "none"],
          ]}
        />
        <Callout look="rule" title="A bad seal is not yet a bad block">
          If the signature of a set does not hold, a helper may have bent it on the way. The node then drops this one shred and asks for it again, but it calls no
          block bad for it.
        </Callout>
      </Part>

      <Part id="strict">
        <Strips
          label="A signature in 64 bytes"
          strips={[{ name: "A signature", note: "64 bytes", pieces: [["R, a point", 32, "seal"], ["S, a number", 32, "key"]] }]}
        />
        <Hashing
          label="How the challenge k is made"
          how="SHA-512"
          hashes={[{ name: "The challenge k", into: [["R", "seal", "32 bytes"], ["The key A", "key", "32 bytes"], ["What was signed", "data", "the root, or a message"]], out: "64 bytes, then mod L" }]}
          caption={<>The signature holds when <C>S·B = R + k·A</C>. B is the base point of Ed25519, L the order of its group.</>}
        />
        <Table
          label="What has to be so"
          head={["Rule", "What it keeps out"]}
          widths="250px minmax(0,1fr)"
          rows={[
            [<>S is below L</>, "Without it, every signature would have a second form that also holds."],
            ["R and the key in one form", "A point has one way to be written. Any other is refused."],
            ["The key has prime order", "Keys of small order can sign things nobody meant. They are refused, and so is the identity."],
            ["The equation is exact", "No cofactor. A point of small order added to R does not pass."],
          ]}
        />
      </Part>

      <Part id="open">
        <Callout look="open" title="The stakes are not our own">
          That the leader signed every set shows that one node made the block, and that nobody changed it. That it was this node&apos;s turn follows from the
          stakes. We take those from the snapshots of the validators. To work them out ourselves, every transaction would have to run here.
        </Callout>
        <P>
          Our block was made by <span className="font-mono text-[#ffc9a8]">{short(sample.leader, 6)}</span>, and the next one by{" "}
          <span className="font-mono text-[#ffc9a8]">{short(sample.next, 6)}</span>. Both keys were found this way, not looked up.
        </P>
      </Part>
    </Chapter>
  );
}
