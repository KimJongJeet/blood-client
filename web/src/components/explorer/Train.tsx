"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Panorama } from "@/components/Panorama";
import { useFeed } from "@/lib/feed";
import { count } from "@/lib/format";
import { type Block, HIGH, Viaduct } from "@/lib/viaduct";

/** Seconds a wagon stays lit after a finger was on it. */
const TOUCH = 5;

/** The top of the explorer: every block that passes is a wagon of the train. One can be picked while it rolls. */
export function Train({ children }: { children: ReactNode }) {
  const { past } = useFeed();
  const router = useRouter();
  const [viaduct] = useState(() => new Viaduct());
  const [picked, setPicked] = useState<Block | null>(null);
  const frame = useRef<HTMLDivElement>(null);
  const tag = useRef<HTMLAnchorElement>(null);
  const touched = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    if (past.length < 2) return;
    const [first, last] = [past[0], past[past.length - 1]];
    viaduct.couple(past.map((row) => ({ slot: row[0], transactions: row[4] })), ((last[0] - first[0]) * 1000) / Math.max(last[6] - first[6], 1));
  }, [viaduct, past]);

  /** CSS pixels in a pixel of the picture. */
  const size = () => Math.max(Math.round(frame.current!.clientWidth / Math.max(viaduct.width, 1)), 1);
  const pick = (block: Block | null) => {
    viaduct.picked = block?.slot ?? 0;
    viaduct.held = block !== null;
    setPicked((had) => (had?.slot === block?.slot ? had : block));
  };
  const point = (event: React.PointerEvent) => {
    const target = event.target as HTMLElement;
    if (target.closest("a")) return;
    const box = frame.current!.getBoundingClientRect();
    const [x, y] = [(event.clientX - box.left) / size(), (event.clientY - box.top) / size()];
    const near = !target.closest("form, ul") && y > viaduct.rails - HIGH - 8 && y < viaduct.rails + 8 && x > viaduct.mouth;
    const block = near ? viaduct.wagonAt(x) : null;
    clearTimeout(touched.current);
    if (block && event.pointerType !== "mouse") touched.current = setTimeout(() => pick(null), TOUCH * 1000);
    pick(block);
  };
  useEffect(() => () => clearTimeout(touched.current), []);

  // The number goes along with its wagon.
  useEffect(() => {
    if (!picked) return;
    let next = 0;
    const follow = () => {
      const x = viaduct.where(picked.slot);
      if (x === null || !tag.current) return pick(null);
      const [half, wide] = [tag.current.offsetWidth / 2, frame.current!.clientWidth];
      tag.current.style.transform = `translate(${Math.min(Math.max(x * size(), half + 8), wide - half - 8) - half}px, ${(viaduct.rails - HIGH - 4) * size() - tag.current.offsetHeight}px)`;
      next = requestAnimationFrame(follow);
    };
    follow();
    return () => cancelAnimationFrame(next);
  }, [viaduct, picked]);

  return (
    <div
      ref={frame}
      className={`relative ${picked ? "cursor-pointer" : ""}`}
      onPointerMove={(event) => event.pointerType === "mouse" && point(event)}
      onPointerDown={(event) => event.pointerType !== "mouse" && point(event)}
      onPointerLeave={(event) => event.pointerType === "mouse" && pick(null)}
      onClick={(event) => {
        if (picked && picked.transactions >= 0 && (event.nativeEvent as PointerEvent).pointerType === "mouse" && !(event.target as HTMLElement).closest("a, form, ul")) router.push(`/explorer/block/${picked.slot}`);
      }}
    >
      <Panorama title="Explorer" lead="Every wagon is a block of Solana, filled as it came." show={viaduct} high="lg:min-h-[640px]" pace={40}>
        {children}
      </Panorama>
      {picked && (
        <Link ref={tag} href={`/explorer/block/${picked.slot}`} prefetch={false} className="absolute left-0 top-0 rounded-[13px] border border-white/20 bg-black/85 px-4 py-3 text-center">
          <span className="figures block text-[26px]">{count(picked.slot)}</span>
          <span className="mt-1 block whitespace-nowrap text-[17px] text-white/75">{picked.transactions < 0 ? "no block was made" : `${count(picked.transactions)} transactions`}</span>
        </Link>
      )}
    </div>
  );
}
