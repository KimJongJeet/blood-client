"use client";

import { useEffect, useState } from "react";
import type { Slug } from "@/lib/docs/chapters";
import { SCENES, type Scene } from "@/lib/docs/scenes";
import { useFeed } from "@/lib/feed";
import type { Show } from "@/lib/panorama";
import { Panorama } from "../Panorama";

/** The night, until its picture is there. */
const NIGHT: Show = { build() {}, paint() {} };
const now = () => performance.now() / 1000;

/** The top of a chapter: its title and its first sentence in the living picture of what it is about. */
export function Top({ slug, title, lead }: { slug: Slug; title: string; lead: string }) {
  const [scene, setScene] = useState<Scene | null>(null);

  useEffect(() => {
    let gone = false;
    let round: ReturnType<typeof setTimeout>;
    let clocks: (typeof round)[] = [];
    void SCENES[slug]().then((scene) => {
      if (gone) return;
      scene.show.stale = true;
      setScene(scene);
      const { play = [], again } = scene;
      const begin = () => {
        clocks = play.map(([after, run]) => setTimeout(() => run(now()), after * 1000));
        if (again) clocks.push(setTimeout(begin, again * 1000));
      };
      begin();
      const { asks } = scene;
      const ask = async () => {
        if (!asks) return;
        const answer = document.hidden || asks.wants?.() === false ? null : await fetch(asks.at, { signal: AbortSignal.timeout(4_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
        if (gone) return;
        if (answer) asks.take(answer, now());
        round = setTimeout(ask, asks.every * 1000);
      };
      void ask();
    });
    return () => {
      gone = true;
      clearTimeout(round);
      clocks.forEach(clearTimeout);
    };
  }, [slug]);

  return (
    // The words of a chapter are longer than those of a page.
    <div className="[&_h1+p]:max-w-[30ch] [&_h1+p]:pb-4 [&_h1+p]:text-[17px] sm:[&_h1+p]:text-[18px] [&_h1]:text-[clamp(2.1rem,3.6vw,3rem)] [&_h1]:leading-[1.06]">
      {scene?.hear && <Ear hear={scene.hear} />}
      <Panorama title={title} lead={lead} show={scene?.show ?? NIGHT} high="lg:min-h-[500px]" />
    </div>
  );
}

/** Tells a picture what the node hears. */
function Ear({ hear }: { hear: NonNullable<Scene["hear"]> }) {
  const { live, nodes } = useFeed();
  useEffect(() => {
    if (live) hear(live, nodes, now());
  }, [hear, live, nodes]);
  return null;
}
