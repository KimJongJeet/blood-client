import { AWAY_NS, HELPERS, HELPERS_NEAR, HELPERS_NEW, HELPERS_WARM, KNOCKS, LANE_MAX, ms, PATIENCE_NS, PLAN_NS, seconds, SHIFT_NS, SILENT_NS, SLOT_US, WINDOW } from "@/lib/docs/facts";
import { hexOf, REQUEST } from "@/lib/docs/packets";
import sample from "@/lib/docs/sample.json";
import { ByteMap } from "../ByteMap";
import { Chapter, partsOf } from "../Chapter";
import { Source } from "../Code";
import { Claims } from "../figures/Claims";
import { Filling } from "../figures/Filling";
import { Slots } from "../figures/Slots";
import { Table } from "../Table";
import { A, Callout, P } from "../Text";

const Part = partsOf("repair");

export function Repair() {
  return (
    <Chapter slug="repair">
      <Part id="slot">
        <Slots />
        <P>
          A leader makes four blocks in a row, one every {SLOT_US / 1000} ms. Each has its place in the lane, and blocks leave it in the order of the chain. The
          next three places are always open, so that the first shred of a block is asked for the moment it is out.
        </P>
        <P>
          The lane holds {LANE_MAX} blocks, seven seconds of the chain. When it is full, the line or the machine is too slow. The node then leaves those blocks out
          and lands on the newest one. At the start it lands the same way: it reads an old block, and the time in it tells how far the chain has come since.
        </P>
        <Source name="landing" />
      </Part>

      <Part id="first">
        <Claims root={sample.roots[0]} />
        <P>
          One helper alone could make a block up. So three are asked at a time until three agree, and each has one voice. Who signed the set is then looked
          for <A href="/docs/leader">among the keys of the roster</A>, once for all four slots. From there on the signature decides, and one helper is enough for
          a shred.
        </P>
      </Part>

      <Part id="helpers">
        <Table
          label="How helpers are chosen, asked and let go"
          head={["Rule", "How it goes"]}
          widths="170px minmax(0,1fr)"
          rows={[
            ["Chosen", `Drawn at random from the ${HELPERS_NEAR} nearest nodes, ${HELPERS_NEW} every tick, until there are ${HELPERS}.`],
            ["Warmed up", `A newcomer first pings us and wants a pong. We knock ${KNOCKS} times at most. ${HELPERS_WARM} must be through with that before we begin.`],
            ["Asked", "Once a tick at most, but again at once when its answer is in. That makes about 13 questions a second each. Of two drawn at random, the one that answers more often gets the question."],
            ["Heard", "Only a helper is listened to, and only with the number we gave it."],
            ["Let go", `When it answers less than half as often as the others, is too far away, or has served for ${seconds(SHIFT_NS) / 60} minutes. If our own line loses the answers, only ${seconds(SILENT_NS)} seconds of silence count against it. For ${seconds(AWAY_NS) / 60} minutes it is not asked again.`],
          ]}
        />
      </Part>

      <Part id="request">
        <ByteMap label="A repair request, 160 bytes" size={160} fields={REQUEST} bytes={hexOf(sample.request)} />
        <P>
          The answer is the shred itself, 1,203 bytes, and the four bytes of the nonce behind it. That makes 1,207 bytes. Anything longer or shorter is not
          looked at. The nonce tells who was asked and when, so an answer also shows how long it took.
        </P>
      </Part>

      <Part id="filling">
        <Filling />
        <P>
          Every {ms(PLAN_NS)} ms the node looks for what is missing, in the oldest block first. No more than {WINDOW} questions are on the road at once. The next
          one leaves when an answer is in or overdue, so the node never asks for more than the line carries.
        </P>
        <Source name="overdue" />
        <P>
          An answer may take as long as the road, and as much longer as answers have needed lately. After that it counts as lost, and the second time two helpers
          are asked. A block of which nothing new has come in for {seconds(PATIENCE_NS)} seconds is given up.
        </P>
        <Callout title="Skipped or missed">
          A slot is skipped when a later block is built on an earlier one: the network went on without it. A block is missed when it was there and we did not get
          all of it.
        </Callout>
      </Part>
    </Chapter>
  );
}
