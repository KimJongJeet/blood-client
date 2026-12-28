import { BITS, PARTS, TICKS } from "@/lib/docs/facts";
import { hexOf, PING, PULL, RECORD, RECORD_BYTES, sizeOf } from "@/lib/docs/packets";
import sample from "@/lib/docs/sample.json";
import { ByteMap } from "../ByteMap";
import { Chapter, partsOf } from "../Chapter";
import { Source } from "../Code";
import { Exchange } from "../Exchange";
import { Bloom } from "../figures/Bloom";
import { Second } from "../figures/Second";
import { Sieve } from "../figures/Sieve";
import { Table } from "../Table";
import { A, Callout, P } from "../Text";

const Part = partsOf("gossip");

export function Gossip() {
  return (
    <Chapter slug="gossip">
      <Part id="first-talk">
        <Exchange
          label="The first talk with a node that does not know us"
          left="Blood Client"
          right="A stranger"
          messages={[
            { from: "left", name: "Pull request", bytes: "1,174 bytes", says: "What we hold, as a filter, and who is asking." },
            { from: "right", name: "Ping", bytes: "132 bytes", says: "Is this address really yours? Then sign my token." },
            { from: "left", name: "Pong", bytes: "132 bytes", says: "The hash of the token, signed." },
            { from: "left", name: "Pull request", bytes: "1,174 bytes", says: "Asked again at once, for the next part." },
            { from: "right", name: "Pull response", bytes: "up to 1,232 bytes a packet", says: "Signed records that we lack." },
          ]}
          caption="Agave then answers us for 1,280 seconds without another ping. The node counts on 1,200."
        />
      </Part>

      <Part id="packets">
        <Table
          label="The packets of gossip"
          head={["Packet", "Tag", "What the node does with it"]}
          named={[1]}
          widths="170px 60px minmax(0,1fr)"
          rows={[
            ["Pull request", "0", "Sends them, and answers none."],
            ["Pull response", "1", "Reads its records one by one."],
            ["Push", "2", "Reads it the same way."],
            ["Ping", "4", "Checks the signature, sends a pong."],
            ["Pong", "5", "Takes it only for the token this node was sent."],
          ]}
        />
        <P>Any other tag is ignored. A packet holds at most 1,232 bytes, because that much gets over every IPv6 line in one piece.</P>
      </Part>

      <Part id="pull">
        <ByteMap label="A pull request, 1,174 bytes" size={sizeOf(PULL)} fields={PULL} bytes={hexOf(sample.pull)} />
      </Part>

      <Part id="filter">
        <Bloom />
        <P>
          The hash of every record we hold is put through FNV-1a with eight keys, and each result sets one of {BITS.toLocaleString("en-US")} bits. The peer does
          the same with its records and sends those that miss a bit. With 3,800 nodes one part holds about 60 contacts and at most as many snapshot records.
        </P>
        <P>
          One request covers one of {PARTS} parts of all hashes, and the next request the next part. So the node goes once around in {PARTS / TICKS} seconds
          while it is new, and in {(PARTS * 4) / TICKS} later.
        </P>
        <Source name="filter" />
      </Part>

      <Part id="ping">
        <ByteMap label="A ping, 132 bytes" size={132} fields={PING} bytes={hexOf(sample.ping)} columns={[33, 11]} />
        <Source name="pong" />
        <P>
          The time between the two is the round trip you see on <A href="/reach">Reach</A>. A quicker one counts at once. A slower one says more about a busy
          machine than about the distance, so it moves the number by an eighth.
        </P>
        <Source name="steady" />
      </Part>

      <Part id="contact">
        <ByteMap label="A contact record, byte by byte" size={sizeOf(RECORD)} fields={RECORD} bytes={RECORD_BYTES} />
        <P>
          Numbers whose length varies are varints: seven bits a byte, and the top bit says that more follow. Every number has exactly one way to be written.
          A longer way is refused, as Agave does. The last record that came in is on <A href="/record">Signed record</A>.
        </P>
      </Part>

      <Part id="sieve">
        <Sieve />
        <P>
          Six kinds of records can be read, and two are kept: contacts, and the snapshot hashes that tell how far the network is. Votes, epoch slots, lowest slots
          and duplicate shreds are read to their end, because the next record begins there.
        </P>
      </Part>

      <Part id="budget">
        <Second />
        <P>
          No node is pinged more than once a minute. As long as it knows fewer than 64 others, the node asks an entrypoint. Later it asks any of them,
          and prefers one that took a pong from us.
        </P>
        <Callout look="rule" title="Only to public addresses">
          A record can name any address it likes. Before anything is sent there, private networks, this machine and ports below 1024 are ruled out.
        </Callout>
      </Part>
    </Chapter>
  );
}
