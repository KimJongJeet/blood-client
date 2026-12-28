import { BURST, CALLER_NS, CALLERS_MAX, FILL_NS, HELPERS, LANE_MAX, PACKET_MAX, PAST_MAX, PULL_EVERY, QUIET_MS, REQUEST_MAX, ROSTER_MAX, seconds, SHREDS_MAX, TICKS, WINDOW } from "@/lib/docs/facts";
import { count } from "@/lib/format";
import { Chapter, partsOf } from "../Chapter";
import { Source } from "../Code";
import { Bounds } from "../figures/Bounds";
import { Buffer } from "../figures/Buffer";
import { Sending } from "../figures/Sending";
import { Table } from "../Table";
import { Callout, Figures, P } from "../Text";

const Part = partsOf("limits");
/** Bytes a packet has without the headers in front of it. */
const PING = 132;
const PULL = 1174;
const QUESTION = 160;
/** Questions for shreds in a second, as measured. Every block takes them. */
const ASKED = 3200;

export function Limits() {
  return (
    <Chapter slug="limits">
      <Part id="tables">
        <Bounds />
        <Table
          label="Tables and how large they can get"
          head={["What", "At most", "When it is full"]}
          named={[1]}
          widths="250px 110px minmax(0,1fr)"
          rows={[
            ["Nodes in the roster", count(ROSTER_MAX), `New ones are turned away. A node silent for ${QUIET_MS / 60_000} minutes makes room.`],
            ["Helpers for repair", String(HELPERS), "No more are asked for shreds."],
            ["Questions on the road", String(WINDOW), "The next one waits until an answer is in or overdue."],
            ["Blocks in the lane", String(LANE_MAX), "They are left out, and the node goes on with the newest one."],
            ["Pull requests remembered", "128", "The oldest is forgotten."],
            ["Shreds in a block", count(SHREDS_MAX), "Solana lets no block be longer."],
            ["Blocks kept for the site", String(PAST_MAX), "The oldest goes."],
            ["Browsers at the feed", String(CALLERS_MAX), `The next one is hung up on. Each has ${seconds(CALLER_NS)} seconds.`],
            ["A question to the feed", `${count(REQUEST_MAX)} bytes`, "Anything longer is closed."],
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
          Three of the {HELPERS} helpers that agree, with a signing key of their own in the roster, could show us a block they made themselves. It would pass, because
          nobody verifies yet whose turn it was. With the leader schedule, after replay, this is over.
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
          Nobody is pinged more than once a minute. The questions for shreds go to {HELPERS} helpers, about eight a second to each. No more than {WINDOW} of them
          are on the road at once, so the first bar has an end too.
        </P>
      </Part>

      <Part id="cost">
        <Figures
          items={[
            ["0.28 s", "behind the leader, median"],
            ["31%", "of one core"],
            ["11 MB", "of memory"],
            ["209", "of 209 blocks as on Solana"],
          ]}
        />
        <P>
          Measured on 27 December 2026, on the machine behind this site, in a data centre in Frankfurt. Its first 2,207 blocks came in a row, none left out. 209 of
          them were held against Solana&apos;s own record: all had the parent, the leader and the number of transactions that it has. The slowest was done 0.49 s
          after its leader&apos;s timestamp. About 4.2 MB came in every second.
        </P>
        <Buffer rows={[["Linux as it comes", "208 KB", 18], ["With a wider room", "8 MB", 0]]} />
        <P>
          In a data centre a neighbour&apos;s whole answer lands at once, faster than the node reads. What does not fit into the socket&apos;s waiting room is
          thrown away by the kernel, before the node ever sees it. On a machine in Frankfurt a wider room was all it took.
        </P>
      </Part>
    </Chapter>
  );
}
