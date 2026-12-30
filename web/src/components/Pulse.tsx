"use client";

import NumberFlow from "@number-flow/react";
import { useRef } from "react";
import { useFeed } from "@/lib/feed";
import { count, short, size, span } from "@/lib/format";
import { Heartbeat } from "@/lib/heartbeat";
import { ButtonLink } from "./Button";
import { Figures } from "./Figures";
import { Panorama } from "./Panorama";
import { BlockLink, Facts } from "./Proof";
import { Minute } from "./pulse/Minute";

/** The heart of the node: one beat for every second, as strong as its traffic. */
export function Pulse() {
  const { live } = useFeed();
  const heart = useRef<Heartbeat>(null);
  heart.current ??= new Heartbeat();
  const seen = useRef(0);
  if (live && live.at !== seen.current) {
    const fresh = seen.current ? Math.round((live.at - seen.current) / 1000) : live.rate.length;
    heart.current.hear(live.rate, Math.min(Math.max(fresh, 1), live.rate.length));
    seen.current = live.at;
  }

  const number = (value: number | undefined, suffix = "") => (value === undefined ? "…" : <NumberFlow value={value} suffix={suffix} locales="en-US" />);
  return (
    <main className="wrap pt-6 sm:pt-7">
      <Panorama title="Pulse" lead="One beat is one second of traffic." show={heart.current}>
        <ButtonLink href="/nodes">See who we talk to</ButtonLink>
      </Panorama>
      <Figures
        items={[
          [number(live?.rate.at(-1)), "packets a second"],
          [number(live?.answering), "nodes answer"],
          [number(live?.rtt, " ms"), "there and back"],
          [number(live?.verified), "valid signatures"],
        ]}
      />
      <div className="mt-5"><Minute rate={live?.rate ?? []} /></div>
      <div className="mt-5">
        <Facts
          title="Our node"
          items={[
            ["Name", live && <><span className="sm:hidden">{short(live.me, 8)}</span><span className="max-sm:hidden">{live.me}</span></>],
            ["Running for", live && span(live.up)],
            ["Came in", live && size(live.bytes)],
            ["Blocks checked", live && count(live.passed)],
            ["Newest block", live?.blocks.length ? <BlockLink slot={live.blocks.at(-1)![0]} /> : null],
          ]}
        />
      </div>
    </main>
  );
}
