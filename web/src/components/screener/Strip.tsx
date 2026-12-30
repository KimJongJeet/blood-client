"use client";

import { ArrowUpRight } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { Way } from "@/components/Way";
import { PICTURES } from "@/lib/art";
import type { Launches } from "@/lib/launches";
import { useSol } from "@/lib/market";
import { Night } from "@/lib/night";
import { usePixels } from "@/lib/use-pixels";
import { Search } from "./Search";

const FEE_POLL_MS = 8_000;

function readOracleStandard(raw: unknown): number | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const tiers = (raw as { tiers?: unknown }).tiers;
  if (!tiers || typeof tiers !== "object" || Array.isArray(tiers)) return null;
  const std = (tiers as { standard?: unknown }).standard;
  if (typeof std === "number" && Number.isFinite(std) && std >= 0) return Math.round(std);
  if (std && typeof std === "object" && !Array.isArray(std)) {
    const cu = (std as { microLamportsPerCu?: unknown }).microLamportsPerCu;
    if (typeof cu === "number" && Number.isFinite(cu) && cu >= 0) return Math.round(cu);
  }
  return null;
}

function formatFee(microLamports: number | null): string {
  if (microLamports === null || !Number.isFinite(microLamports) || microLamports < 0) return "-";
  if (microLamports >= 999_500) {
    const m = microLamports / 1_000_000;
    return `${m >= 10 ? Math.round(m) : Number(m.toFixed(1))}M µL`;
  }
  if (microLamports >= 1_000) {
    const k = microLamports / 1_000;
    return `${k >= 10 ? Math.round(k) : Number(k.toFixed(1))}k µL`;
  }
  return `${Math.round(microLamports)} µL`;
}

/** The top of the page: its name, what goes on right now, and the way to any other coin. */
export function Strip({ launches }: { launches: Launches | null }) {
  const sol = useSol();
  const sseFeeStd = launches?.liveFeeStd ?? null;
  const [polledFeeStd, setPolledFeeStd] = useState<number | null>(null);
  const hasSseFee = useRef(sseFeeStd !== null);
  hasSseFee.current = sseFeeStd !== null;

  useEffect(() => {
    let gone = false;
    let timer: ReturnType<typeof setTimeout>;
    let first = true;

    const ask = async () => {
      if (!gone && !document.hidden && (first || !hasSseFee.current)) {
        try {
          const answer = await fetch("/api/fees", { signal: AbortSignal.timeout(5_000) });
          if (answer.ok) {
            const fee = readOracleStandard(await answer.json());
            if (fee !== null && !gone) setPolledFeeStd(fee);
          }
        } catch {
          // Silent fallback; retries on the next 8s tick when SSE has no fee.
        }
      }
      first = false;
      if (!gone) timer = setTimeout(ask, FEE_POLL_MS);
    };

    void ask();
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, []);

  const night = useRef<Night>(null);
  night.current ??= new Night();
  const frame = useRef<HTMLDivElement>(null);
  const spot = useRef<HTMLSpanElement>(null);
  const words = useRef<HTMLDListElement>(null);
  const wide = useRef(0);
  const canvas = usePixels(3, 12, (field, seconds, size) => {
    // The figures get wider when they come: no drop may fall across them.
    if (!night.current!.fits(field) || Math.abs(words.current!.offsetWidth - wide.current) > 8) {
      wide.current = words.current!.offsetWidth;
      const [panel, room, text] = [frame, spot, words].map((one) => one.current!.getBoundingClientRect());
      night.current!.build(field, { art: PICTURES.screener }, {
        x: Math.round((room.left + room.width / 2 - panel.left) / size),
        y: Math.round((room.top + room.height / 2 - panel.top) / size),
        r: Math.floor(room.width / 2 / size),
        words: { top: 7, right: Math.ceil((text.right - panel.left) / size) },
      });
    }
    night.current!.paint(field, seconds);
  });

  const figures: [string, string, string?][] = [
    [launches && launches.minute > 0 ? String(launches.minute) : "-", "new in a minute"],
    ["0%", "swap fee", "0% Blood platform swap fee · On-chain pool and Solana network fees only"],
    [launches ? launches.coins.length.toLocaleString("en-US") : "-", "followed"],
    [sol === null ? "-" : `$${sol.toFixed(2)}`, "SOL"],
  ];
  const pushLive = Boolean(launches?.pushLive);
  const feeStd = sseFeeStd ?? polledFeeStd;
  const feeTitle = pushLive
    ? "Live Blood-first SVM priority fee (p50) · Native push active · Click to open Blood RPC & WebSocket workbench"
    : "Live Blood-first SVM priority fee (p50) · Click to open Blood RPC & WebSocket workbench";

  return (
    <header className="relative z-[25]">
      <div ref={frame} aria-hidden className="absolute inset-0 overflow-hidden rounded-[16px] bg-black max-lg:bottom-auto max-lg:h-[76px]">
        <canvas ref={canvas} className="absolute left-0 top-0 [image-rendering:pixelated]" />
      </div>
      <div className="relative flex items-center gap-x-5 lg:h-[84px] lg:pl-3 lg:pr-4 xl:gap-x-7 min-[90rem]:gap-x-10 max-lg:flex-wrap max-lg:gap-y-3">
        <div className="flex items-center gap-4 max-lg:h-[76px] max-lg:w-full max-lg:pl-2">
          <span ref={spot} aria-hidden className="size-[78px] shrink-0" />
          <h1 className="font-display text-[30px] leading-none">Screener</h1>
        </div>
        <dl ref={words} className="flex items-center gap-x-4 max-sm:grid max-sm:w-full max-sm:grid-cols-2 max-sm:gap-x-6 max-sm:gap-y-2.5 sm:max-lg:w-full sm:max-lg:justify-between sm:max-lg:gap-x-4 lg:rounded-[10px] lg:bg-black/65 lg:px-3 lg:py-1.5 lg:backdrop-blur-[2px] xl:gap-x-7 xl:px-3.5 min-[90rem]:gap-x-8">
          {figures.map(([figure, what, tip]) => (
            <div key={what} title={tip} className={`flex flex-col-reverse whitespace-nowrap ${what === "followed" ? "max-sm:hidden lg:max-[84rem]:hidden" : ""}`}>
              <dt className="mt-1 text-[12px] leading-[1.2] tracking-[-0.01em] text-white/65 sm:text-[13px]">{what === "followed" && <span className="max-sm:hidden">coins </span>}{what}</dt>
              <dd className="figures text-[17px] sm:min-w-[3.25em] sm:text-[23px] lg:text-[21px] xl:text-[23px]">{figure}</dd>
            </div>
          ))}
          <div title={feeTitle} className="group relative flex flex-col-reverse whitespace-nowrap">
            <dt className="mt-1 inline-flex items-center gap-0.5 text-[12px] leading-[1.2] tracking-[-0.01em] text-white/65 transition-colors group-hover:text-white sm:text-[13px]">
              <span>fee / CU</span>
              <ArrowUpRight
                size={11}
                weight="bold"
                aria-hidden
                className="shrink-0 opacity-60 transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-accent group-hover:opacity-100"
              />
            </dt>
            <dd className="figures tabular-nums text-[17px] sm:min-w-[3.25em] sm:text-[23px] lg:text-[21px] xl:text-[23px]">
              <Way
                href="/rpc"
                title={feeTitle}
                className="transition-colors hover:text-accent group-hover:text-accent focus-visible:text-accent after:absolute after:inset-0"
              >
                {formatFee(feeStd)}
              </Way>
            </dd>
          </div>
        </dl>
        <Search className="max-lg:w-full lg:ml-auto lg:w-[260px] xl:w-[340px] min-[90rem]:w-[400px]" />
      </div>
    </header>
  );
}
