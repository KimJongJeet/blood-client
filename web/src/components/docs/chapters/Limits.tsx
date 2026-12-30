import { AGREE, BURST, CALLER_NS, CALLERS_MAX, ERRANDS_MAX, FILL_NS, HANDED_MAX, HEADER_MAX, HELPERS, LANE_MAX, PACKET_MAX, PAST_MAX, PULL_EVERY, QUIET_MS, REQUEST_MAX, ROSTER_MAX, RPC_POST_MAX, RPC_SEED_MAX, seconds, SHREDS_MAX, TICKS, VISITS_MAX, WINDOW } from "@/lib/docs/facts";
import { count } from "@/lib/format";
import { Chapter, partsOf } from "../Chapter";
import { Source } from "../Code";
import { Bounds } from "../figures/Bounds";
import { Buffer } from "../figures/Buffer";
import { Sending } from "../figures/Sending";
import { Table } from "../Table";
import { C, Callout, Figures, P } from "../Text";

const Part = partsOf("limits");
/** Bytes a packet has without the headers in front of it. */
const PING = 132;
const PULL = 1174;
const QUESTION = 160;
/** Questions for shreds in a second, as our own node asked them on 30 December 2026. Every block takes them. */
const ASKED = 5400;

export function Limits() {
  return (
    <Chapter slug="limits">
      <Part id="tables">
        <Bounds />
        <Table
          label="Tables and how large they can get"
          head={["What", "At most", "When it is full"]}
          named={[1]}
          widths="250px 132px minmax(0,1fr)"
          rows={[
            ["Nodes in the roster", count(ROSTER_MAX), `New ones are turned away. A node silent for ${QUIET_MS / 60_000} minutes makes room.`],
            ["Helpers for repair", String(HELPERS), "No more are asked for shreds."],
            ["Questions on the road", count(WINDOW), "The next one waits until an answer is in or overdue."],
            ["Blocks in the lane", String(LANE_MAX), "They are left out, and the node goes on with the newest one."],
            ["Pull requests remembered", "128", "The oldest is forgotten."],
            ["Shreds in a block", count(SHREDS_MAX), "Solana lets no block be longer."],
            ["Blocks kept for the site", String(PAST_MAX), "The oldest goes."],
            ["Active QUIC leader lines", `${VISITS_MAX} lines`, `The oldest unused line is hung up on. Each line carries at most ${HANDED_MAX} transactions before rotating.`],
            ["Queued write errands", count(ERRANDS_MAX), "Completed errands are evicted first; if still full, new submissions receive 503."],
            ["Callers at the HTTP desk", count(CALLERS_MAX), `The next connection is closed. Idle callers time out after ${seconds(CALLER_NS)} seconds.`],
            ["HTTP request headers", `${count(HEADER_MAX)} bytes`, "Closed before body parsing when no \\r\\n\\r\\n terminator arrives within the cap."],
            ["Total HTTP request size", `${count(REQUEST_MAX)} bytes`, `Open RPC POST routes cap bodies at ${count(RPC_POST_MAX)} bytes; authenticated /market/rpc/seed caps at ${count(RPC_SEED_MAX)} bytes.`],
            ["Packets taken in one turn", `${BURST} a socket`, "The rest waits for the next turn."],
          ]}
        />
        <P>
          Lists and strings that come in a packet are checked against what is left of it. A record that claims a million sockets in 200 bytes is not even given
          memory.
        </P>
      </Part>

      <Part id="attacks">
        <Table
          label="What a hostile node can try, and what comes of it"
          head={["It tries", "What comes of it"]}
          widths="minmax(0,0.9fr) minmax(0,1.1fr)"
          rows={[
            ["A record with a forged signature", "It costs us one verification and changes nothing."],
            ["Our questions sent at a private address", "They never leave. A node in a private range or at a port below 1024 is not sent to."],
            ["Keys that all fall into one slot of a table", "The hash of every table has a secret key, made anew at start."],
            ["A shred of another block", "Its root does not carry the leader's signature. It is dropped, and asked for again."],
            ["An answer to a question it was not asked", "It lacks the number we gave that helper, so it is dropped."],
            ["A helper that stays silent", "It is asked less and less. When it answers less than half as often as the others, it is let go."],
            ["A huge answer", `Nothing larger than ${count(PACKET_MAX)} bytes is read.`],
          ]}
        />
        <Source name="public" />
      </Part>

      <Part id="open">
        <Callout look="open" title="Three helpers that lie together">
          As long as the node does not know yet whose turn it is, {AGREE} helpers out of {HELPERS} that say the same are enough for it to believe in a block.
          That is so in the first moments after a start. As soon as it has the list of leaders, and real blocks have shown that the list is right, it drops
          whatever another key has signed.
        </Callout>
        <Callout look="open" title="A roster full of strangers">
          Keys cost nothing. Somebody can make thousands of nodes that answer pings and take a place in the roster. Until ten minutes after they fall silent, they count
          like any other, here and on Nodes.
        </Callout>
        <Callout look="open" title="A flood">
          More than the socket can hold is lost, whoever sent it. The node answers a ping with a pong of the same size, and asks nobody for shreds who did not
          open the door to it first. So it is no use for making a flood larger.
        </Callout>
      </Part>

      <Part id="budget">
        <Sending
          bars={[
            ["Questions for shreds", ASKED * QUESTION, `about ${count(ASKED)} of ${QUESTION} bytes`, "#d3202b"],
            [`Pull requests, the first ${seconds(FILL_NS)} seconds`, TICKS * PULL, `${TICKS} of ${count(PULL)} bytes`, "#ff7f79"],
            ["Pull requests, from then on", (TICKS / PULL_EVERY) * PULL, `${TICKS / PULL_EVERY} of ${count(PULL)} bytes`, "#ff7f79"],
            ["Pings", 2 * TICKS * PING, `${2 * TICKS} of ${PING} bytes`, "#f5f5f5"],
          ]}
        />
        <P>
          Nobody is pinged more than once a minute. The questions for shreds go to {HELPERS} helpers, about 13 a second to each. No more than {count(WINDOW)} of them
          are on the road at once, so the first bar has an end too.
        </P>
      </Part>

      <Part id="cost">
        <Figures
          items={[
            ["1 core", "the node"],
            ["2 cores", "the engine"],
            ["2 cores", "accounts and RPC"],
            ["594 GB", "the database"],
          ]}
        />
        <P>
          All of it runs on one machine in Amsterdam, an AMD Ryzen 9 7950X with 124 GiB of memory and two NVMe drives. This is what it took on 30 December
          2026, with everybody&apos;s questions on top. The node held 1.2 GiB, most of it the blocks of the last minutes for those who come late. The engine held
          7 GiB, the accounts 34 GiB, and most of that is there to answer faster.
        </P>
        <P>
          The node alone needs far less. In its first days, on a small machine in Frankfurt, it read 2,207 blocks in a row without missing one, half a second
          behind the leader at most, with 31% of a core and 11 MB. 209 of them were compared with Solana&apos;s own record, and all were the same.
        </P>
        <Buffer rows={[["Linux as it comes", "208 KB", 18], ["With a wider room", "8 MB", 0]]} />
        <P>
          In a data centre a neighbour&apos;s whole answer lands at once, faster than the node reads. What does not fit into the socket&apos;s waiting room is
          thrown away by the kernel, before the node ever sees it. With a waiting room of 8 MB nothing was lost any more.
        </P>
      </Part>
    </Chapter>
  );
}
