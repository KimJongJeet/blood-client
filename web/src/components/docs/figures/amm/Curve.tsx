"use client";

import { useState } from "react";
import { Tank } from "@/components/pools/Tank";
import { FEE, SOL, USDC } from "@/lib/docs/pool";
import { Figure } from "../../Figure";

/** The pool of the docs as a body of blood that can be pushed along its curve. */
export function Curve() {
  const [at, setAt] = useState(1);
  return (
    <Figure
      label="A pool with 500 SOL and 30,000 USDC, drawn as wide as its SOL and as high as its USDC. A swap moves its corner along the curve x times y equals k."
      caption="Every pool on this site is drawn like this. k only ever grows, by the part of the fee that stays."
    >
      <Tank a={SOL} b={USDC} fee={FEE} at={at} onAt={setAt} />
    </Figure>
  );
}
