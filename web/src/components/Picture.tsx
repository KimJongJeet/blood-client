"use client";

import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { DROP } from "@/lib/art";
import { useFace } from "@/lib/faces";
import { pictureOf } from "@/lib/picture";
import { Pixels } from "./Pixels";

// The picture of a coin, wherever the site shows one. All that a page has to know is which coin it is.

/** Seconds until a picture that did not come is asked for once more. That of a coin that was just made can take a moment. */
const AGAIN = [10, 10, 20, 40];

/** `eager` is for one that stands on the screen from the start. */
type Props = { mint: string; className?: string; eager?: boolean; children: ReactNode };

/** The picture, and `children` as long as there is none. `className` is the frame around them. */
export const Picture = (props: Props) => <Loading key={props.mint} {...props} />;

function Loading({ mint, className = "", eager, children }: Props) {
  const [there, setThere] = useState(false);
  const [turn, setTurn] = useState(0);
  const spot = useRef<HTMLImageElement>(null);
  const again = useRef<ReturnType<typeof setTimeout>>(undefined);

  const loaded = () => setThere(true);
  const failed = () => {
    setThere(false);
    clearTimeout(again.current);
    if (turn < AGAIN.length) again.current = setTimeout(() => setTurn(turn + 1), AGAIN[turn] * 1000);
  };
  useLayoutEffect(() => {
    // One that the browser still has is done before anybody here listens. It stands there before the page is painted.
    if (spot.current?.complete) (spot.current.naturalWidth ? loaded : failed)();
    return () => clearTimeout(again.current);
  }, []);

  return (
    <span aria-hidden className={`relative grid shrink-0 place-items-center overflow-hidden ${className}`}>
      {!there && children}
      <img key={turn} ref={spot} loading={eager ? "eager" : "lazy"} decoding="sync" src={pictureOf(mint)} alt="" onLoad={loaded} onError={failed} className={`absolute inset-0 size-full bg-black object-cover ${there ? "" : "opacity-0"}`} />
    </span>
  );
}

/** The same in a long list, where all pictures come together, and only one that moves by itself. */
export function Mini({ mint, className = "" }: { mint: string; className?: string }) {
  const face = useFace(mint);
  if (face && !face.startsWith("data:")) return <Face mint={mint} className={className} />;
  return (
    <span aria-hidden className={`relative grid shrink-0 place-items-center overflow-hidden bg-well ${className}`}>
      {face ? <img src={face} decoding="sync" alt="" className="absolute inset-0 size-full bg-black object-cover" /> : <Pixels art={DROP} className="h-[62%]" />}
    </span>
  );
}

/** The picture of a coin in a list or on its page, and a drop as long as there is none. */
export const Face = ({ mint, className = "size-9 rounded-[8px]" }: { mint: string; className?: string }) => (
  <Picture mint={mint} className={`bg-well ${className}`}>
    <Pixels art={DROP} className="h-[62%]" />
  </Picture>
);
