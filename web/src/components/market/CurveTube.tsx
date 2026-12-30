"use client";

import { useRef } from "react";
import { part } from "@/lib/forensics/words";
import { hasLeft } from "@/lib/left-curve";
import type { Market } from "@/lib/market";
import { age } from "@/lib/money";
import { mix } from "@/lib/pixels";
import { usePixels } from "@/lib/use-pixels";
import { resolveVenueMeta, VenueMark } from "../icons/BrandIcons";
import { useNow } from "./parts";
import type { Place } from "./pool";

/** How far a coin is on the curve that it was launched on, and when it has left that. */
export function CurveTube({ mint, market, place }: { mint: string; market: Market | null; place: Place | null }) {
  const now = useNow();
  const curveShare = market?.curve == null ? null : Math.min(Math.max(market.curve / 100, 0), 1);
  const bonded = market?.bonded ?? null;
  const left = hasLeft(market, place);
  const took = bonded && market?.made ? age((bonded - market.made) / 1000) : null;
  const tubeShare = curveShare ?? 0;
  const tubeBare = curveShare === null;
  const curveVenue = resolveVenueMeta(place?.dex, market?.launchpad, market?.bonded);
  return (
    <div>
      <div className="flex items-center justify-between gap-2 text-[12px] leading-tight">
        <span className="inline-flex min-w-0 items-center gap-1.5 text-white/65">
          {curveVenue.id !== "solana" && (
            <VenueMark
              venue={place?.dex}
              launchpad={market?.launchpad}
              bonded={market?.bonded}
              size={13}
              className="shrink-0"
            />
          )}
          <span className={`truncate ${left ? "font-medium text-[#e8be59]" : ""}`}>
            {left
              ? "Left the curve"
              : market?.launchpad
                ? `Curve on ${market.launchpad}`
                : "Curve"}
          </span>
        </span>
        <span className="shrink-0 font-semibold tabular-nums text-white">
          {bonded ? (
            <>
              {age((now - bonded) / 1000)} ago
              {took && <span className="font-normal text-white/65"> after {took}</span>}
            </>
          ) : left ? (
            <span className="font-normal text-white/65">{place?.dex}</span>
          ) : curveShare !== null ? (
            `${part(curveShare * 100)} full`
          ) : market && !market.launchpad ? (
            <span className="font-normal text-white/65">Launched without one</span>
          ) : (
            <span className="font-normal text-white/45">-</span>
          )}
        </span>
      </div>
      {left ? (
        <div
          aria-hidden
          className="relative mt-1 h-[10px] overflow-hidden border border-[#d4a843]/45 bg-[#1b1507] p-[2px]"
        >
          <div className="size-full bg-gradient-to-r from-[#9e7318] via-[#d4a843] to-[#f5cf6e]" />
        </div>
      ) : (
        <CompactTube key={mint} share={tubeShare} bare={tubeBare} known={market !== null} />
      )}
    </div>
  );
}

/** A glass tube of pixels with as much blood in it as the curve is full. */
function CompactTube({ share, bare, known }: { share: number; bare: boolean; known: boolean }) {
  const at = useRef(share);
  const wasKnown = useRef(known);

  const canvas = usePixels(3, 8, (field, now) => {
    const { width, height } = field;
    if (!wasKnown.current && known) {
      wasKnown.current = true;
      at.current = share;
    } else if (share >= 1 && at.current < 1) {
      at.current = 1;
    } else {
      at.current =
        Math.abs(share - at.current) < 0.002 ? share : at.current + (share - at.current) * 0.24;
    }

    const glass = bare ? 3 : 4;
    for (let x = 1; x < width - 1; x++) for (const y of [0, height - 1]) field.dot(x, y, glass);
    for (let y = 1; y < height - 1; y++) for (const x of [0, width - 1]) field.dot(x, y, glass);

    // Subtle 1px quarter notches along the bottom glass rim.
    if (!bare && height >= 4) {
      for (const quarter of [1, 2, 3]) {
        field.dot(Math.round((width * quarter) / 4), height - 2, 4);
      }
    }

    if (at.current <= 0 || width <= 4 || height <= 2) return;
    const innerW = width - 2;
    const full = at.current * innerW;
    const span = Math.max(height - 3, 1);

    for (let y = 1; y < height - 1; y++) {
      const edge = at.current < 1 ? full + 0.8 * Math.sin(y * 1.1 + now * 2.2) : full + 1;
      for (let x = 0; x < Math.min(edge, innerW); x++) {
        field.dot(
          x + 1,
          y,
          at.current < 1 && x > edge - 1.4
            ? 10
            : at.current < 1 && x > edge - 2.6
              ? 9
              : mix(8 - (3.4 * (y - 1)) / span, x, y),
        );
      }
    }
  });

  return (
    <div aria-hidden className="relative mt-1 h-[18px] overflow-hidden">
      <canvas ref={canvas} className="absolute left-0 top-0 [image-rendering:pixelated]" />
    </div>
  );
}
