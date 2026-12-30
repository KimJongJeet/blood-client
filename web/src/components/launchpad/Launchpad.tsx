"use client";

import dynamic from "next/dynamic";
import { useEffect, useRef, useState } from "react";
import { LOCK } from "@/lib/art-launchpad";
import { useLaunchpad, useOpen } from "@/lib/launchpad";
import { Liftoff } from "@/lib/liftoff";
import { pictureOf } from "@/lib/picture";
import { Button } from "../Button";
import { Panorama } from "../Panorama";
import { Pixels } from "../Pixels";
import { Coins } from "./Coins";

/** It brings the whole of the launch code along, so it comes only once the launchpad is open. */
const Form = dynamic(() => import("./Form").then((file) => file.Form), { ssr: false });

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
    scene.landed = page.coins.length + (page.ours ? 1 : 0);
    if (first) scene.next(null);
    const all = page.coins.filter(({ mint }) => !had.has(mint));
    for (const { mint } of all) had.add(mint);
    for (const { mint } of all.slice(0, FLYING)) {
      const image = new Image();
      image.onload = () => (first ? scene.next(image) : scene.lift(image));
      image.src = pictureOf(mint);
    }
  }, [scene, page]);
  return scene;
}

export function Launchpad() {
  const open = useOpen();
  const scene = useScene();
  const [launching, setLaunching] = useState(false);
  return (
    <>
      {/* The picture is only so high that the coins under it are in sight. On a phone the moon stands beside the button for that. */}
      <Panorama title="Launchpad" lead="Launch on pump.fun, paired with $BLOOD or any coin it takes." show={scene} whole high="max-[479px]:[&>:last-child]:h-[174px] lg:h-[clamp(340px,calc(100dvh-311px),540px)]">
        {open ? (
          <Button onClick={() => setLaunching(true)} className={LARGE}>Launch</Button>
        ) : (
          <button type="button" aria-disabled="true" className={`inline-flex shrink-0 cursor-default items-center justify-center gap-3 bg-[#7a1420] px-[18px] font-[650] text-white/70 ${LARGE}`}>
            Launch <Pixels art={LOCK} className="size-[18px] opacity-75" />
          </button>
        )}
      </Panorama>
      <Coins />
      {open && <Form open={launching} onClose={() => setLaunching(false)} />}
    </>
  );
}
