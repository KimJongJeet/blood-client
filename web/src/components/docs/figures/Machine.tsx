"use client";

import { HELPERS } from "@/lib/docs/facts";
import { useFeed } from "@/lib/feed";
import { count } from "@/lib/format";
import { Flow, type FlowBox, type FlowVein } from "../Flow";

const file = (name: string) => <tspan className="font-mono text-[14.5px]">{name}</tspan>;

/** The whole node, with the numbers it has right now. */
export function Machine() {
  const { live } = useFeed();
  const known = live ? `${count(live.nodes)} known` : "known by key";
  const helpers = live ? `${count(live.helpers)} answer` : `up to ${HELPERS}`;

  /** Three rows: what is outside, the queue, who works on it and what that keeps. */
  const rows = (tops: readonly [number, number, number], high: number, x: { out: number; in: number; end: number }, wide: { out: number; in: number }): FlowBox[] => [
    { at: [x.out, tops[0]], size: [wide.out, high], title: "Nodes", lines: [known, "UDP"] },
    { at: [x.out, tops[1]], size: [wide.out, high], title: "Helpers", lines: [helpers, "UDP"] },
    { at: [x.out, tops[2]], size: [wide.out, high], title: "This site", lines: ["any browser", "HTTP"] },
    { at: [x.in, tops[0]], size: [wide.in, high], title: "Gossip", lines: [file("client.blood")] },
    { at: [x.in, tops[1]], size: [wide.in, high], title: "Ledger", lines: [file("ledger.blood")] },
    { at: [x.in, tops[2]], size: [wide.in, high], title: "Feed", lines: [file("web.blood")] },
  ];
  /** There and back between what is outside and the queue. */
  const roads = (tops: readonly number[], high: number, from: number, to: number): FlowVein[] =>
    tops.flatMap((top, i): FlowVein[] => [
      { through: [[from, top + high * 0.3], [to, top + high * 0.3]], drops: 2, time: [1.6, 1.1, 2.4][i] },
      { through: [[to, top + high * 0.7], [from, top + high * 0.7]], drops: 2, time: [2.1, 1.4, 2.4][i] },
    ]);

  const tops = [74, 210, 346] as const;
  const small = [150, 290, 430] as const;
  return (
    <Flow
      label="The node: packets from other nodes, from helpers and from this site wake one queue, which hands them to gossip, ledger and feed. All of it runs in one thread."
      wide={{
        size: [696, 456],
        boxes: [
          { at: [208, 4], size: [486, 448], title: "One thread", look: "frame" },
          { at: [0, 4], size: [148, 48], title: "Entrypoint" },
          { at: [226, 74], size: [98, 362], title: "Queue", lines: ["a packet", "or 50 ms", "wakes it"], look: "heart" },
          ...rows(tops, 90, { out: 0, in: 366, end: 0 }, { out: 148, in: 140 }),
          { at: [548, 74], size: [128, 90], title: "Roster", lines: [live ? `${count(live.nodes)} nodes` : "who is there"] },
          { at: [548, 210], size: [128, 90], title: "Lane", lines: [live ? `${live.lane.length} blocks` : "every block"] },
          { at: [548, 346], size: [128, 90], title: "Two pages", lines: ["of JSON"] },
        ],
        veins: [
          { through: [[148, 28], [206, 28]], dashed: true, label: "TCP", labelAt: [177, 18] },
          ...roads(tops, 90, 148, 226),
          ...tops.map((top): FlowVein => ({ through: [[324, top + 45], [364, top + 45]] })),
          ...tops.map((top): FlowVein => ({ through: [[506, top + 45], [546, top + 45]] })),
          { through: [[612, 164], [612, 187], [436, 187], [436, 208]], label: "whom to ask", labelAt: [524, 180] },
          { through: [[612, 300], [612, 323], [436, 323], [436, 344]], label: "what to show", labelAt: [524, 316] },
        ],
      }}
      tall={{
        size: [343, 548],
        boxes: [
          { at: [132, 84], size: [210, 460], title: "One thread", look: "frame" },
          { at: [0, 2], size: [118, 46], title: "Entrypoint" },
          { at: [144, 134], size: [70, 396], title: "Queue", look: "heart" },
          ...rows(small, 92, { out: 0, in: 240, end: 0 }, { out: 104, in: 94 }).map((box, i) => (i < 3 ? box : { ...box, lines: undefined })),
        ],
        veins: [
          { through: [[118, 25], [237, 25], [237, 82]], dashed: true, label: "TCP, once", labelAt: [180, 50] },
          ...roads(small, 92, 104, 144),
          ...small.map((top): FlowVein => ({ through: [[214, top + 46], [238, top + 46]] })),
          { through: [[287, 242], [287, 288]] },
          { through: [[287, 382], [287, 428]] },
        ],
      }}
      caption="Red veins are the network, thin ones stay inside. The numbers are live."
    />
  );
}
