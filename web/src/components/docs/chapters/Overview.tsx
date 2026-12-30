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
          At the network edge sits a single-threaded Blood P2P client with zero external dependencies. Its core state machines—<C>client.blood</C> for gossip,{" "}
          <C>ledger.blood</C> for repair and block verification, and <C>courier.blood</C> for direct QUIC transaction dispatch—never touch a socket or a clock:
          bytes go in, outbound datagrams come out, and nothing needs a lock because nothing runs concurrently.
        </P>
        <P>
          Around that verified P2P core, Blood Client runs a four-layer production stack that turns raw Solana shreds into local sBPF execution, NVMe full-chain
          account state, 0%-fee direct-QUIC and Jito MEV-Shield execution, and a Blood-first Solana JSON-RPC 2.0 + Token DAS API backed by local NVMe state with
          upstream fallback on cold paths.
        </P>
        <Table
          label="The four production layers of Blood Client"
          head={["Layer", "Language", "Primary responsibility", "Key entrypoints"]}
          named={[1, 3]}
          widths="84px 96px minmax(0,1.15fr) minmax(0,1.05fr)"
          rows={[
            [
              <C key="l1">node/</C>,
              "Blood",
              "Single-threaded zero-dependency P2P client: Gossip CRDS, Repair shred assembly, cryptographic shred and block verification, direct QUIC TPU write path, and /pipe + /tap streams.",
              <span key="e1" className="flex flex-wrap gap-x-2 gap-y-0.5"><C>node/main.blood</C> <C>node/ledger.blood</C> <C>node/courier.blood</C> <C>node/quic.blood</C></span>,
            ],
            [
              <C key="l2">svm/</C>,
              "Blood",
              "Pure-Blood sBPF runtime: local transaction and bundle simulation, live 20-slot priority fee oracle, DEX and launch-curve pricing, funding ancestry and terminal spoof forensics.",
              <span key="e2" className="flex flex-wrap gap-x-2 gap-y-0.5"><C>svm/main.blood</C> <C>svm/machine.blood</C> <C>svm/state_rpc.blood</C> <C>svm/fees.blood</C> <C>svm/funder.blood</C></span>,
            ],
            [
              <C key="l3">state/</C>,
              "Rust",
              "RocksDB NVMe full-chain state daemon: 1.25B+ mainnet accounts, 771M+ SPL tokens, 58M+ indexed signatures, 6 native Geyser WebSocket streams, and a 3.62 ms Amsterdam Jito Relay.",
              <span key="e3" className="flex flex-wrap gap-x-2 gap-y-0.5"><C>state/src/main.rs</C> <C>state/src/db.rs</C> <C>state/src/tap.rs</C> <C>state/src/ws.rs</C> <C>state/src/jito.rs</C></span>,
            ],
            [
              <C key="l4">web/</C>,
              "TypeScript",
              "Blood RPC 2.0 + Token DAS /api/rpc, 0%-fee direct-QUIC and Jito MEV-Shield DEX, Blood-first Screener, and on-chain Explorer.",
              <span key="e4" className="flex flex-wrap gap-x-2 gap-y-0.5"><C>web/src/app/api/rpc</C> <C>web/src/app/api/send/route.ts</C> <C>web/src/lib/blood-rpc.ts</C></span>,
            ],
          ]}
        />
      </Part>

      <Part id="verified">
        <Ladder
          label="What Blood Client verifies and indexes live today, and what remains on the consensus horizon"
          done={[
            ["Every shred", "Its Merkle proof leads to the root of its FEC set."],
            ["Every set", "One leader's Ed25519 signature covers each root."],
            ["The chain of sets", "Each set names the chained root of the set before it."],
            ["Every entry", "Its PoH hash follows from the entry before, the first one from the parent's last."],
            ["Every transaction", "Its wire shape is legacy, v0, or v1, and all of its Ed25519 signatures hold."],
            ["The block id", "Derived from the double-Merkle of set roots, the way the next block names it."],
            ["The chain of blocks", "Each block names the block id of the parent it builds on."],
            ["Local sBPF & state", "svm/ executes transactions and bundles locally while state/ indexes 1.25B+ mainnet accounts and 771M+ SPL tokens on NVMe."],
          ]}
          between="Full consensus validation still on the roadmap"
          open={[
            ["Whose turn it was", "Stake-weighted epoch leader schedule derived from active vote accounts."],
            ["The BLS certificate", "Stake-weighted finality certificates over consensus votes."],
            ["The bank hash", "Full-chain deterministic BankHash replay across every account on mainnet."],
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
            ["Take in", `up to ${BURST} packets from each ready UDP socket (gossip, repair, and QUIC courier).`],
            ["Gossip", `processes queued CRDS packets for ${ms(HELD_NS)} ms at most so repair never starves.`],
            [`Every ${ms(TICK_NS)} ms`, "ping two nodes, pull from one when it is time, tend the helpers and the block lane."],
            ["Ledger", `asks ${QUESTIONS} questions, or tries ${CHECKS} leader keys, or reads one block, or verifies ${CHECKS} signatures.`],
            ["Send", "flush gossip, repair, and QUIC leader packets, fan out /pipe and /tap frames, and render live JSON once a second."],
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
