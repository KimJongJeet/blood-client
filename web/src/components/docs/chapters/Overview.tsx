import { BURST, CHECKS, HELD_NS, ms, QUESTIONS, TICK_NS } from "@/lib/docs/facts";
import sample from "@/lib/docs/sample.json";
import { count } from "@/lib/format";
import { Cards } from "../Cards";
import { Chapter, partsOf } from "../Chapter";
import { Source } from "../Code";
import { Loop } from "../figures/Loop";
import { Machine } from "../figures/Machine";
import { Ladder } from "../Ladder";
import { A, C, Figures, P } from "../Text";

const Part = partsOf("");

export function Overview() {
  return (
    <Chapter slug="">
      <Part id="machine">
        <Machine />
        <P>
          Two files make every decision, <C>client.blood</C> and <C>ledger.blood</C>. Neither touches a socket or a clock: a packet goes in, letters
          come out. Nothing is locked, because nothing runs side by side.
        </P>
      </Part>

      <Part id="verified">
        <Ladder
          label="What the node verifies in a block, and what it cannot verify without replay"
          done={[
            ["Every shred", "Its Merkle proof leads to the root of its set."],
            ["Every set", "One leader's signature covers each root."],
            ["The chain of sets", "Each names the root before it."],
            ["Every entry", "Its hash follows from the entry before, the first one from the parent's last."],
            ["Every transaction", "Its shape is one of three, and all its signatures hold."],
            ["The block id", "Worked out from the roots, the way the next block names it."],
            ["The chain of blocks", "Each names the id of the one it is built on."],
          ]}
          between="This takes the accounts, so it waits for replay"
          open={[
            ["Whose turn it was", "The leader schedule follows from the stakes."],
            ["The BLS certificate", "The votes for the block, weighed by those stakes."],
            ["The bank hash", "The state of every account after the block."],
          ]}
        />
      </Part>

      <Part id="loop">
        <Loop
          label="One turn of the loop in six steps"
          middle="1–2 ms"
          under="of work a turn"
          steps={[
            ["Wait", "until a socket has something, or the tick is due. With work in hand it only looks."],
            ["Take in", `up to ${BURST} packets from each socket that is ready.`],
            ["Gossip", `reads what came in, for ${ms(HELD_NS)} ms at most.`],
            [`Every ${ms(TICK_NS)} ms`, "ping two nodes, pull from one when it is time, look after the helpers and the lane."],
            ["Ledger", `asks ${QUESTIONS} questions, or tries ${CHECKS} keys, or reads one block, or verifies ${CHECKS} signatures.`],
            ["Send", "what both of them wrote. Once a second, render the feed as well."],
          ]}
        />
        <Source name="work" />
      </Part>

      <Part id="block">
        <Figures
          items={[
            [count(sample.slot), "slot"],
            [String(sample.roots.length), "sets"],
            [String(sample.shreds), "shreds"],
            [String(sample.transactions), "transactions"],
            [String(sample.signatures), "signatures on them"],
          ]}
        />
        <P>
          Where these pages draw a block, they draw this one, made on 26 December 2026. Its bytes are the ones that came off the network. A second reader,
          written apart from the node, goes through all of it before a drawing is made. The blocks the node works on right now are on{" "}
          <A href="/verify">Verify</A>.
        </P>
      </Part>

      <Part id="next">
        <Cards except="" />
      </Part>
    </Chapter>
  );
}
