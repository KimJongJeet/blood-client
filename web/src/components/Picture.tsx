"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import { DROP } from "@/lib/art";
import { pictureOf } from "@/lib/picture";
import { Pixels } from "./Pixels";

// The picture of a coin, wherever the site shows one. All that a page has to know is which coin it is.

/** Seconds until a picture that did not come is asked for once more. That of a coin that was just made can take a moment. */
const AGAIN = [10, 10, 20, 40];
/** The coins whose pictures have come, so that one that is drawn again has its own at once. */
const came = new Set<string>();

type Props = { mint: string; className?: string; children: ReactNode };

/** The picture, and `children` as long as there is none. `className` is the frame around them. */
export const Picture = (props: Props) => <Loading key={props.mint} {...props} />;

function Loading({ mint, className = "", children }: Props) {
  const [there, setThere] = useState(() => came.has(mint));
  const [turn, setTurn] = useState(0);
  const spot = useRef<HTMLImageElement>(null);
  const again = useRef<ReturnType<typeof setTimeout>>(undefined);

  const loaded = () => {
    if (came.size > 3_000) came.clear();
    came.add(mint);
    setThere(true);
  };
  const failed = () => {
    came.delete(mint);
    setThere(false);
    clearTimeout(again.current);
    if (turn < AGAIN.length) again.current = setTimeout(() => setTurn(turn + 1), AGAIN[turn] * 1000);
  };
  useEffect(() => {
    // One that was in the page from the start can be done before anybody here listens.
    if (spot.current?.complete) (spot.current.naturalWidth ? loaded : failed)();
    return () => clearTimeout(again.current);
  }, []);

  return (
    <span aria-hidden className={`relative grid shrink-0 place-items-center overflow-hidden ${className}`}>
      {!there && children}
      <img key={turn} ref={spot} loading="lazy" decoding="async" src={pictureOf(mint)} alt="" onLoad={loaded} onError={failed} className={`absolute inset-0 size-full bg-black object-cover ${there ? "" : "opacity-0"}`} />
    </span>
  );
}

/** The picture of a coin in a list or on its page, and a drop as long as there is none. */
export const Face = ({ mint, className = "size-9 rounded-[8px]" }: { mint: string; className?: string }) => (
  <Picture mint={mint} className={`bg-well ${className}`}>
    <Pixels art={DROP} className="h-[62%]" />
  </Picture>
);
