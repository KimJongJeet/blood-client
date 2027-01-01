import { BURST, CHECKS, HELD_NS, ms, QUESTIONS, TICK_NS } from "@/lib/docs/facts";
import sample from "@/lib/docs/sample.json";
import { count } from "@/lib/format";
import { Cards } from "../Cards";
import { Chapter, partsOf } from "../Chapter";
import { Source } from "../Code";
import { Loop } from "../figures/Loop";
import { Machine } from "../figures/Machine";
import { Ladder } from "../Ladder";
import { Table } from "../Table";
import { A, C, Figures, P } from "../Text";

const Part = partsOf("");

export function Overview() {
  return (
    <Chapter slug="">
      <Part id="machine">
        <Machine />
        <P>
          This is the node. It talks to Solana&apos;s own network and to nobody else. Its three parts, <C>client.blood</C> for gossip,{" "}
          <C>ledger.blood</C> for the blocks and <C>courier.blood</C> for transactions, touch no socket and no clock: bytes go in, packets come out. One loop runs
          them all, one after the other. Only the signatures of transactions are checked beside it, in four threads.
        </P>
        <P>Three more programs stand on what the node reads. No other service is asked, neither for the chain nor for a price.</P>
        <Table
          label="The four parts of Blood Client"
          head={["Folder", "Written in", "What it does", "Where to start reading"]}
          named={[1, 3]}
          widths="84px 96px minmax(0,1.15fr) minmax(0,1.05fr)"
          rows={[
            [
              <C key="l1">node/</C>,
              "Blood",
              "Finds the other nodes, takes in every block shred by shred, checks it, and brings transactions to the leaders.",
              <span key="e1" className="flex flex-wrap gap-x-2 gap-y-0.5"><C>node/main.blood</C> <C>node/ledger.blood</C> <C>node/courier.blood</C> <C>node/quic.blood</C></span>,
            ],
            [
              <C key="l2">svm/</C>,
              "Blood",
              "The engine: a virtual machine that runs every transaction. Prices, candles, fees, quotes and who paid whom come out of it.",
              <span key="e2" className="flex flex-wrap gap-x-2 gap-y-0.5"><C>svm/main.blood</C> <C>svm/machine.blood</C> <C>svm/state_rpc.blood</C> <C>svm/fees.blood</C> <C>svm/funder.blood</C></span>,
            ],
            [
              <C key="l3">state/</C>,
              "Blood",
              "Every account of Solana, from the snapshots of the validators, and every block and transaction the node has read. The RPC, the WebSocket and the gRPC streams answer from it.",
              <span key="e3" className="flex flex-wrap gap-x-2 gap-y-0.5"><C>state/app/main.blood</C> <C>state/pkg/accounts/base.blood</C> <C>state/pkg/tap/exact.blood</C> <C>state/pkg/streams/ws_hub.blood</C></span>,
            ],
            [
              <C key="l4">web/</C>,
              "TypeScript",
              "This site: the swap, the screener and the explorer.",
              <span key="e4" className="flex flex-wrap gap-x-2 gap-y-0.5"><C>web/src/app/api/rpc</C> <C>web/src/app/api/send/route.ts</C> <C>web/src/lib/blood-rpc.ts</C></span>,
            ],
          ]}
        />
      </Part>

      <Part id="verified">
        <Ladder
          label="What the node checks today, and what is still open"
          done={[
            ["Every shred", "Its Merkle proof leads to the root of its FEC set."],
            ["Every set", "One leader's signature covers each root."],
            ["The chain of sets", "Each set names the chained root of the set before it."],
            ["Every entry", "Its hash follows from the entry before, the first one from the parent's last."],
            ["Every transaction", "It has the shape of one, legacy, v0 or v1, and all of its signatures hold."],
            ["The block id", "It follows from the roots of the sets, and the next block names it the same way."],
            ["The chain of blocks", "Each block names the one it builds on."],
            ["Whose turn it was", "The leaders follow from the stakes. We draw them ourselves and compare them with who signed."],
            ["The votes", "Enough of the stake has voted for the block. The signatures hold against the keys that the chain has set for the epoch."],
            ["The bank hash", "It sums up every account of Solana after a block. A program of its own runs every block in full and holds that sum against the chain's."],
          ]}
          between="Not checked yet"
          open={[
            ["How a transaction ended, as our RPC tells it", "The engine that feeds it holds only the accounts that blocks have named since it began. So a validator has to say the same, until that too comes from the program that runs every block in full."],
          ]}
        />
      </Part>

      <Part id="loop">
        <Loop
          label="One turn of the loop in six steps"
          middle="1–2 ms"
          under="of work a turn"
          steps={[
            ["Wait", "until a socket has something, or the tick or QUIC timer is due. With work in hand it only polls."],
            ["Take in", `up to ${BURST} packets from each socket that has some.`],
            ["Gossip", `reads what gossip has sent, for ${ms(HELD_NS)} ms at most, so that the blocks do not wait.`],
            [`Every ${ms(TICK_NS)} ms`, "ping two nodes, pull from one when it is time, tend the helpers and the block lane."],
            ["Ledger", `asks ${QUESTIONS} questions, or tries ${CHECKS} leader keys, or reads one block, or verifies ${CHECKS} signatures.`],
            ["Send", "whatever is due to nodes, helpers and leaders, hand blocks on to engine and accounts, and write the live page once a second."],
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
          written apart from the node, goes through all of it before a drawing is made. The blocks the node verifies right now are live on{" "}
          <A href="/verify">Verify</A>.
        </P>
      </Part>

      <Part id="next">
        <Cards except="" />
      </Part>
    </Chapter>
  );
}
