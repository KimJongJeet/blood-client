"use client";

import { useEffect, useRef, useState } from "react";
import { LOCK } from "@/lib/art-launchpad";
import { DOWN } from "@/lib/glyphs";
import { useLaunchpad, useOpen } from "@/lib/launchpad";
import { Liftoff } from "@/lib/liftoff";
import { pictureOf } from "@/lib/picture";
import { Button } from "../Button";
import { Panorama } from "../Panorama";
import { Pixels } from "../Pixels";
import { Coins } from "./Coins";

const LARGE = "h-[54px] rounded-[13px] text-[19px] sm:px-6";

/** So many pictures of coins fly in the rockets, one after the other. */
const FLYING = 24;

/** The scene of the page. It is told of every coin, and one that comes while somebody watches takes off at once. */
function useScene(): Liftoff {
  const [scene] = useState(() => new Liftoff());
  const page = useLaunchpad();
  const known = useRef<Set<string>>(null);
  useEffect(() => {
    if (!page) return;
    const first = !known.current;
    const had = (known.current ??= new Set());
    scene.landed = page.coins.length;
    const all = [...(page.ours ? [page.ours] : []), ...page.coins].filter(({ mint }) => !had.has(mint));
    for (const { mint } of all) had.add(mint);
    for (const { mint } of all.slice(0, FLYING)) {
      const image = new Image();
      image.onload = () => (first ? scene.next(image) : scene.lift(image));
      image.src = pictureOf(mint);
    }
  }, [scene, page]);
  return scene;
}

const toCoins = () => document.getElementById("coins")?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });

export function Launchpad() {
  const open = useOpen();
  const scene = useScene();
  return (
    <>
      <Panorama title="Launchpad" lead="Every coin here is paired with $BLOOD." show={scene} whole high="lg:h-[clamp(340px,calc(100dvh-311px),540px)]">
        <div className="flex gap-3">
          {open ? (
            <Button onClick={() => {}} className={LARGE}>Launch</Button>
          ) : (
            <button type="button" aria-disabled="true" className={`inline-flex shrink-0 cursor-default items-center justify-center gap-3 bg-[#7a1420] px-[18px] font-[650] text-white/70 ${LARGE}`}>
              Launch <Pixels art={LOCK} className="size-[18px] opacity-75" />
            </button>
          )}
          <Button look="quiet" onClick={toCoins} className={LARGE}>Explore coins <Pixels art={DOWN} className="h-[10px] w-[14px]" /></Button>
        </div>
      </Panorama>
      <Coins />
    </>
  );
}
