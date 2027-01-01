import {
  AT_ONCE,
  AWAKE_NS,
  DATAGRAM,
  ERRANDS_MAX,
  FANOUT_MAX,
  FLIGHTS_MAX,
  FLYING_MAX,
  FORGET_MS,
  HANDED_MAX,
  HASH_BLOCKS,
  LOST_MAX,
  OPENING_NS,
  PACKET_MAX,
  PROBES_MAX,
  SCHEDULE_MAX,
  seconds,
  SHUT_MAX,
  SHUT_NS,
  SOCKET_DOOR,
  SOCKET_DOOR_FORWARD,
  TALK_MAX,
  TURN,
  UPCOMING_MAX,
  VISITS_MAX,
} from "@/lib/docs/facts";
import { count } from "@/lib/format";
import { Chapter, partsOf } from "../Chapter";
import { Source } from "../Code";
import { Table } from "../Table";
import { A, C, Callout, Figures, P } from "../Text";

const Part = partsOf("quic");

export function QuicWritePath() {
  return (
    <Chapter slug="quic">
      <Part id="architecture">
        <P>
          A transaction lands when it reaches the validator that makes blocks at that moment, the leader. Most apps hand it to an RPC company, and that passes
          it on. Here our own node brings it to the leader itself, over QUIC, the protocol in which validators take transactions.
        </P>
        <Table
          label="The ways a swap can go"
          head={["Way", "How it goes", "When"]}
          widths="170px minmax(0,1.2fr) minmax(0,1fr)"
          rows={[
            [
              "Straight to the leader",
              "The site hands the signed transaction to our node. The node has lines open to the leader and to the next ones, and sends it down those.",
              "Every swap without the shield.",
            ],
            [
              "Over our RPC",
              <>
                The site calls <C>sendTransaction</C> on our own server, and that does the same.
              </>,
              "If the first way is closed, or you send more than ten in a minute.",
            ],
            [
              "Through Jito",
              "It goes to Jito as a bundle and to nobody else.",
              <>
                With the <A href="/docs/jito-mev">MEV Shield</A>.
              </>,
            ],
          ]}
        />
        <P>
          Before the node takes a transaction it looks at it: {count(PACKET_MAX)} bytes at most, the shape of a transaction, and every signature on it has to
          hold. Then it goes out at once.
        </P>
      </Part>

      <Part id="handshake">
        <P>
          QUIC runs over TLS 1.3. All of it is written in Blood, in <C>handshake.blood</C>, <C>certificate.blood</C>, <C>protect.blood</C> and{" "}
          <C>aes.blood</C>, with no other library. The node offers the one set of methods that every Solana validator speaks: <C>TLS_AES_128_GCM_SHA256</C>,
          <C> X25519</C> for the keys, <C>Ed25519</C> for the certificate, and <C>solana-tpu</C> as the name of the protocol.
        </P>
        <Source name="hello" />
        <P>
          No authority signs these certificates. Each side makes its own around its Ed25519 key. So the node has to know by another way whom it is talking to:
          the validator&apos;s address stands in its gossip record, and that record is signed.
        </P>
        <P>
          The key at that address may be another one than the validator&apos;s. Many leaders let a program of a block builder or a proxy stand at their door. The
          node accepts that, as Solana&apos;s own client does.
        </P>
        <P>
          The keys come out of HKDF-SHA-256, packets are sealed with AES-128-GCM, and their headers are hidden with AES as well. That AES never looks anything
          up by a secret, so the time it takes tells nothing.
        </P>
      </Part>

      <Part id="schedule">
        <P>
          Who leads follows from the stakes. A leader has {TURN} slots in a row, and an epoch has 108,000 such turns. The stakes of an epoch stand in the
          snapshots that validators hand out. Our server reads them there and checks that the sums agree. Then it draws the turns the way Solana does, with
          ChaCha20 and by weight, in <C>state/pkg/leaders/schedule.blood</C>.
        </P>
        <P>
          The node gets the next turns from there, up to {SCHEDULE_MAX} at a time. At first it does not rely on them. Only when the leaders of four turns have
          turned out right, by the signatures on their blocks, does it drop every shred that another key has signed. A single wrong one, and it stops relying on
          the list.
        </P>
        <P>
          Lines to a leader take a moment to open. So as long as somebody is about to swap, the node keeps them open to the leader of now and to the turns after
          it, {UPCOMING_MAX} in all. {seconds(AWAKE_NS)} seconds after the last question it lets them go. A leader&apos;s address comes from its gossip
          record: tag {SOCKET_DOOR}, or tag {SOCKET_DOOR_FORWARD} if it names no other. Private addresses and ports below 1024 are never called.
        </P>
        <P>
          A transaction that has not shown up in a block goes to the next leader too, and down up to {FANOUT_MAX} more open lines. That goes on until it is in a
          block or {HASH_BLOCKS} blocks have passed, for then no leader takes it any more.
        </P>
        <P>
          The node reads every block, so it sees by itself where a transaction has landed. <C>/sent/&lt;signature&gt;</C> says the slot and how long it took.
          If that block is left behind on a fork, the transaction goes out again.
        </P>
      </Part>

      <Part id="packet">
        <P>
          A line is a machine of its own in <C>quic.blood</C>: packets go in, packets come out, and it touches no socket. Its first packets are filled up to{" "}
          {count(DATAGRAM)} bytes, as QUIC wants it.
        </P>
        <P>
          Solana takes one transaction per stream. The streams of a client have the numbers 2, 6, 10 and so on. A transaction that does not fit into what is
          left of a packet is cut, and the last piece says that it is the last. The other side may open no stream to us at all.
        </P>
        <Source name="parcels" />
        <P>
          What has not been confirmed is sent again, and only that. A packet counts as lost when three later ones have been confirmed, or when it takes longer
          than an eighth over the usual time.
        </P>
        <Table
          label="How large it can all get"
          head={["What", "At most", "When it is full"]}
          named={[1]}
          widths="230px 150px minmax(0,1fr)"
          rows={[
            ["Lines to leaders", String(VISITS_MAX), `The one that was used longest ago is closed. A line carries ${count(HANDED_MAX)} transactions, then a new one is opened.`],
            ["Transactions on their way", count(ERRANDS_MAX), "Those that have landed go first, then the oldest. If nothing can go, the new one is turned away."],
            ["Packets on the road", `${FLYING_MAX} a line`, `${AT_ONCE} go out at once at most, and ${FLIGHTS_MAX} are remembered.`],
            ["The other side's handshake", `${count(TALK_MAX)} bytes`, "The line is closed."],
            ["Lost packets", `${LOST_MAX}, ${PROBES_MAX} tries`, `A line that is not open after ${seconds(OPENING_NS)} seconds, or silent for ${FORGET_MS / 1000}, is closed.`],
            ["Keys that did not fit", count(SHUT_MAX), `They are not called again for ${seconds(SHUT_NS) / 60} minutes. This counts only when the node wants the validator's own key.`],
          ]}
        />
      </Part>

      <Part id="telemetry">
        <Figures
          items={[
            [String(UPCOMING_MAX), "turns with a line open"],
            ["108,000", "turns in an epoch"],
            ["4", "right ones before it counts"],
            [String(HASH_BLOCKS), "blocks to land in"],
          ]}
        />
        <P>
          All of it can be read. <C>/live</C> says under <C>prophet</C> whether the list of leaders counts at the moment, how many turns were right and how many
          lines are open. <C>/schedule</C> names the next leaders, and <C>/state/schedule</C> on our server says which stakes they were drawn from.
        </P>
        <Callout look="rule" title="What it never does">
          It sends nothing whose signatures do not hold. It calls no private address. It trusts its own list of leaders only after real blocks have shown that it
          is right. And a swap with the shield never comes here.
        </Callout>
        <P>
          The methods for programs are in <A href="/docs/rpc-api">Blood RPC</A>, every other bound is in <A href="/docs/limits">Limits</A>.
        </P>
      </Part>
    </Chapter>
  );
}
