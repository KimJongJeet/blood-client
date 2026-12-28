"use client";

import NumberFlow, { type Format } from "@number-flow/react";
import { ArrowRight } from "@phosphor-icons/react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { count } from "@/lib/format";
import { age, dollars, price } from "@/lib/money";
import { mix, noise } from "@/lib/pixels";
import { usePixels } from "@/lib/use-pixels";

type ReplayCoin = {
  mint: string;
  symbol: string;
  name: string;
  price: number | null;
  cap: number | null;
  trades1m: number;
  made: number | null;
  bonded: number | null;
};

type ReplayData = {
  ready: boolean;
  slot: number;
  at: number;
  since: number;
  sol: number | null;
  blocks: number;
  seen: number;
  ran: number;
  passed: number;
  coins: number;
  made: number;
  trades: number;
  venues: number;
  lastUs: number;
  meanUs: number;
  lateMs: number;
  recent: ReplayCoin[];
};

type BlockBar = {
  slot: number;
  ms: number;
  bornAt: number;
};

const POLL_MS = 1500;
const MAX_BARS = 160;
const WHOLE: Format = { maximumFractionDigits: 0 };
const TENTHS: Format = { minimumFractionDigits: 1, maximumFractionDigits: 1 };
const USD: Format = { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 };
const COLUMNS = "grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-4 px-5 sm:grid-cols-[minmax(0,1.8fr)_0.95fr_0.95fr_0.75fr_0.6fr] sm:gap-x-6 sm:px-7";

function formatSince(seconds: number): string {
  if (seconds <= 0) return "startup";
  return `${new Date(seconds * 1000).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "UTC",
  })} UTC`;
}

/** Polls `/api/replay` while the tab is visible and pauses cleanly when hidden. */
function useReplay(intervalMs = POLL_MS): { data: ReplayData | null; receivedAt: number; offline: boolean } {
  const [state, setState] = useState<{ data: ReplayData | null; receivedAt: number; offline: boolean }>({
    data: null,
    receivedAt: 0,
    offline: false,
  });

  useEffect(() => {
    let stopped = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = () => {
      clearTimeout(timer);
      if (!stopped && !document.hidden) timer = setTimeout(poll, intervalMs);
    };

    const poll = async () => {
      if (stopped || inFlight || document.hidden) return;
      inFlight = true;
      try {
        const response = await fetch("/api/replay", { cache: "no-store", signal: AbortSignal.timeout(4000) });
        if (!stopped) {
          if (response.ok) {
            const next = (await response.json()) as ReplayData;
            setState({ data: next, receivedAt: Math.floor(Date.now() / 1000), offline: false });
          } else {
            setState((prev) => ({ data: prev.data, receivedAt: prev.receivedAt, offline: true }));
          }
        }
      } catch {
        if (!stopped) setState((prev) => ({ data: prev.data, receivedAt: prev.receivedAt, offline: true }));
      } finally {
        inFlight = false;
        schedule();
      }
    };

    const onVisibility = () => {
      clearTimeout(timer);
      if (!document.hidden) void poll();
    };

    document.addEventListener("visibilitychange", onVisibility);
    if (!document.hidden) void poll();

    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs]);

  return state;
}

/** Live Blood sBPF virtual machine replay monitor and on-chain priced coin feed. */
export function Replay() {
  const { data, receivedAt, offline } = useReplay(POLL_MS);
  const bars = useRef<BlockBar[]>([]);
  const seen = useRef({ blocks: 0, slot: 0, meanMs: 20 });
  /** Smoothed upper scale in ms for block replay latency bars so heights do not jump. */
  const ceiling = useRef(0);

  useEffect(() => {
    if (!data || (data.blocks === seen.current.blocks && data.slot === seen.current.slot)) return;
    const clock = performance.now() / 1000;
    const meanMs = Math.max(data.meanUs / 1000, 1);
    const lastMs = Math.max((data.lastUs || data.meanUs) / 1000, 0.5);

    if (bars.current.length === 0) {
      const seedCount = Math.min(Math.max(data.blocks, 48), 96);
      const seeded: BlockBar[] = [];
      for (let i = seedCount - 1; i >= 0; i--) {
        const slot = Math.max(data.slot - i, 0);
        const jitter = 0.68 + noise(slot * 31 + 7) * 0.64;
        const ms = i === 0 ? lastMs : Math.max(0.5, meanMs * jitter);
        seeded.push({ slot, ms, bornAt: clock - i * 0.45 });
      }
      bars.current = seeded;
    } else {
      const deltaBlocks = Math.max(data.blocks - seen.current.blocks, 1);
      const added = Math.min(deltaBlocks, 6);
      for (let k = 0; k < added; k++) {
        const isLast = k === added - 1;
        const slot = Math.max(data.slot - (added - 1 - k), 0);
        const jitter = 0.74 + noise(slot * 37 + 13) * 0.52;
        const ms = isLast ? lastMs : Math.max(0.5, meanMs * jitter);
        bars.current.push({ slot, ms, bornAt: clock - (added - 1 - k) * 0.12 });
      }
      if (bars.current.length > MAX_BARS) {
        bars.current.splice(0, bars.current.length - MAX_BARS);
      }
    }
    seen.current = { blocks: data.blocks, slot: data.slot, meanMs };
  }, [data]);

  const canvas = usePixels((width) => (width < 640 ? 3 : 4), 30, (field, seconds) => {
    const { width, height } = field;

    // Subtle blood-ink laboratory grid matching Pulse.tsx.
    for (let x = 0; x < width; x += 12) for (let y = 0; y < height; y += 2) field.dot(x, y, 2);
    for (let y = height - 12; y > 0; y -= 12) for (let x = 0; x < width; x += 2) field.dot(x, y, 2);

    const floor = height - 6;
    const chartTop = Math.round(height * 0.52);
    const chartHeight = Math.max(floor - chartTop, 18);
    const railY = Math.max(chartTop - 6, 12);
    const step = 3;
    const headX = width - 8;

    // Horizontal VM execution pipeline rail with streaming pixel transaction drops.
    for (let x = 4; x < headX; x += 2) field.dot(x, railY, 2);
    field.rect(headX + 1, railY - 2, 1, 5, 5);

    const dropCount = Math.max(10, Math.min(20, Math.floor(width / 10)));
    const spanX = Math.max(headX - 4, 1);
    for (let d = 0; d < dropCount; d++) {
      const seed = noise(d * 97 + 19);
      const speed = 16 + seed * 18;
      const lane = (d % 3) - 1;
      const y = railY + lane * 2;
      const pos = (seconds * speed + seed * spanX) % spanX;
      const x = Math.floor(4 + pos);
      const nearHead = pos / spanX > 0.88;
      const headInk = nearHead ? (lane === 0 ? 12 : 10) : lane === 0 ? 9 : 7;
      field.rect(x, y, 2, 1, headInk);
      if (x - 1 >= 4) field.dot(x - 1, y, nearHead ? 8 : 6);
      if (x - 2 >= 4) field.dot(x - 2, y, 4);
      if (x - 3 >= 4 && lane === 0) field.dot(x - 3, y, 3);
    }

    const list = bars.current;
    if (!list.length) return;

    const visible = Math.min(list.length, Math.max(1, Math.floor((headX - 4) / step)));
    const recent = list.slice(-visible);
    const meanMs = seen.current.meanMs;
    let peakMs = Math.max(30, meanMs * 1.6);
    for (let i = 0; i < recent.length; i++) if (recent[i].ms > peakMs) peakMs = recent[i].ms;
    ceiling.current += (peakMs - ceiling.current) * (ceiling.current ? 0.08 : 1);
    const scale = Math.max(ceiling.current, 1);

    // Mean-latency hairline across the bar band.
    const meanY = Math.max(chartTop, Math.min(floor - 1, floor - Math.round((meanMs / scale) * chartHeight)));
    for (let x = 4; x < headX; x += 3) field.dot(x, meanY, 4);
    field.rect(headX + 2, meanY, 3, 1, 7);

    // Baseline underneath bars.
    for (let x = 4; x <= headX + 2; x++) field.dot(x, floor + 1, 3);

    // Vertical block replay latency bars, newest on the right.
    let headTopY = floor - 2;
    for (let i = 0; i < recent.length; i++) {
      const bar = recent[recent.length - 1 - i];
      const x = headX - i * step;
      if (x < 2) break;
      const h = Math.max(2, Math.min(chartHeight, Math.round((bar.ms / scale) * chartHeight)));
      const topY = floor - h;
      if (i === 0) headTopY = topY;

      const ageFrac = i / Math.max(visible, 1);
      const fresh = Math.max(0, 1 - (seconds - bar.bornAt) / 1.35);
      const topShade = 7.4 - ageFrac * 3.8 + fresh * 2.2;
      const bottomShade = Math.max(2.2, topShade - 2.6);

      for (let y = topY + 1; y <= floor; y++) {
        const t = h > 1 ? 1 - (y - topY) / h : 1;
        const shade = bottomShade + (topShade - bottomShade) * t;
        field.dot(x, y, mix(shade, x, y, 0.55));
        field.dot(x + 1, y, mix(shade, x + 1, y, 0.55));
      }

      // Bright bone/coral peak for each replayed block.
      const isSpike = bar.ms > meanMs * 1.18;
      const capInk = i === 0 || fresh > 0.55 ? 13 : fresh > 0.2 ? 11 : isSpike ? 10 : Math.min(9, Math.round(topShade + 1.5));
      field.rect(x, topY, 2, 1, capInk);
      if (capInk >= 11 && h > 3) field.rect(x, topY + 1, 2, 1, 9);
    }

    // Active execution head marker matching Pulse.tsx pen tip.
    field.rect(headX - 1, headTopY - 1, 4, 4, 10);
    field.rect(headX, headTopY, 2, 2, 13);
  });

  const vitals: { label: string; value: number | null; format?: Format; suffix?: string }[] = [
    { label: "blocks replayed", value: data ? data.blocks : null, format: WHOLE },
    { label: "live trades priced", value: data ? data.trades : null, format: WHOLE },
    { label: "coins tracked", value: data ? data.coins : null, format: WHOLE },
    { label: "mean per block", value: data ? data.meanUs / 1000 : null, format: TENTHS, suffix: " ms" },
    { label: "behind chain", value: data ? data.lateMs : null, format: WHOLE, suffix: " ms" },
    { label: "SOL price from blocks", value: data ? data.sol : null, format: USD },
  ];

  const nowSec = data && data.at > 0 ? data.at : receivedAt;

  return (
    <div>
      <section aria-label="Live sBPF execution monitor" className="card grid gap-px overflow-hidden bg-white/10 lg:grid-cols-[1.4fr_1fr]">
        <div className="relative min-h-[420px] overflow-hidden bg-panel">
          <canvas
            ref={canvas}
            className="absolute left-0 top-0 [image-rendering:pixelated]"
            aria-hidden
          />
          <div className="pointer-events-none relative p-5 sm:p-9">
            <p className="figures text-[clamp(3rem,5.8vw,5.2rem)]">
              {data ? <NumberFlow value={data.passed} locales="en-US" /> : "…"}
            </p>
            <p className="mt-2 text-[18px] text-white/75">mainnet transactions executed in Blood</p>
            <p className="mt-2 tabular-nums text-[15px] text-white/55">
              {data
                ? `${(data.meanUs / 1000).toFixed(1)} ms mean per block · ${count(data.lateMs)} ms behind chain`
                : offline
                  ? "Replay engine is temporarily unreachable"
                  : "Waiting for live replay blocks…"}
            </p>
          </div>
        </div>

        <dl className="grid grid-cols-2 gap-px bg-white/10 max-lg:border-t max-lg:border-white/10">
          {vitals.map(({ label, value, format, suffix }) => (
            <div key={label} className="flex min-h-[132px] flex-col justify-between bg-panel p-4 sm:p-5 lg:p-7">
              <dt className="text-[17px] leading-tight text-white/70">{label}</dt>
              <dd className="figures mt-4 whitespace-nowrap text-[18px] sm:text-[28px] lg:text-[clamp(1.25rem,1.95vw,1.8rem)]">
                {!data ? "…" : value === null ? "-" : <NumberFlow value={value} format={format} suffix={suffix} locales="en-US" />}
              </dd>
            </div>
          ))}
        </dl>

        <p className="bg-panel px-5 py-5 text-[17px] text-white/70 sm:px-9 lg:col-span-2">
          {data
            ? `Tracking since ${formatSince(data.since)} · ${count(data.made)} new launches seen from birth · ${data.venues > 0 ? `${count(data.venues)} DEX pools indexed · ` : ""}state persisted on disk`
            : offline
              ? "Waiting for the node's Blood replay engine to come back online."
              : "Connecting to the node's live Blood replay feed…"}
        </p>
      </section>

      <section aria-label="Coins priced from blocks" className="card mt-6 overflow-hidden">
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 border-b border-white/10 bg-white/[0.045] px-5 py-4 sm:px-7">
          <h2 className="text-[17px] font-semibold text-white">Computed straight from the blocks</h2>
          <p className="tabular-nums text-[15px] text-white/55">
            {data && data.slot > 0 ? `Slot ${count(data.slot)}` : "Waiting for blocks"}
          </p>
        </div>

        <div className={`${COLUMNS} h-11 border-b border-white/10 bg-white/[0.025] text-[15px] text-white/60`}>
          <span>Coin</span>
          <span className="text-right">Price</span>
          <span className="text-right">Market cap</span>
          <span className="text-right max-sm:hidden">1m trades</span>
          <span className="text-right max-sm:hidden">Age</span>
        </div>

        <ul>
          {data?.recent.length ? (
            data.recent.map((coin) => {
              const madeSec = coin.made === null ? null : coin.made > 1e12 ? coin.made / 1000 : coin.made;
              const madeAge = madeSec !== null ? age(Math.max(nowSec - madeSec, 0)) : "-";
              return (
                <li key={coin.mint} className="border-t border-white/10 first:border-t-0">
                  <Link
                    href={`/screener/${coin.mint}`}
                    className={`${COLUMNS} py-3.5 text-[16px] tabular-nums transition-colors hover:bg-blood/12 sm:h-[62px] sm:py-0`}
                  >
                    <span className="min-w-0">
                      <span className="flex items-baseline gap-2.5 truncate">
                        <span className="font-semibold text-white">{coin.symbol}</span>
                        <span className="truncate text-[15px] text-white/55">{coin.name}</span>
                      </span>
                      <span className="mt-0.5 block text-[14px] text-white/50 sm:hidden">
                        {count(coin.trades1m)} trades · {madeAge}
                      </span>
                    </span>
                    <span className="text-right font-semibold text-white">{price(coin.price)}</span>
                    <span className="text-right text-white/80">{dollars(coin.cap)}</span>
                    <span className="text-right text-white/80 max-sm:hidden">{count(coin.trades1m)}</span>
                    <span className="text-right text-white/60 max-sm:hidden">{madeAge}</span>
                  </Link>
                </li>
              );
            })
          ) : (
            <li className="px-5 py-8 text-[16px] text-white/60 sm:px-7">
              {offline
                ? "Replay engine is temporarily unreachable."
                : "Waiting for newly priced coins from the Blood VM…"}
            </li>
          )}
        </ul>
      </section>
    </div>
  );
}

/** Compact single-row Blood VM replay summary for the Verify page. */
export function ReplayStrip({ className = "" }: { className?: string }) {
  const { data } = useReplay(2000);

  const metrics: { label: string; value: number | undefined; format?: Format; suffix?: string }[] = [
    { label: "transactions executed in Blood", value: data?.passed, format: WHOLE },
    { label: "blocks replayed", value: data?.blocks, format: WHOLE },
    { label: "mean per block", value: data ? data.meanUs / 1000 : undefined, format: TENTHS, suffix: " ms" },
    { label: "live trades priced", value: data?.trades, format: WHOLE },
  ];

  return (
    <section aria-label="Blood VM replay" className={`card overflow-hidden ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-white/10 bg-white/[0.045] px-5 py-3.5 sm:px-7">
        <p className="text-[16px] font-semibold text-white">Live Blood VM replay</p>
        <Link href="/replay" className="group inline-flex items-center gap-1.5 text-[16px] font-semibold text-accent transition-colors hover:text-white">
          Open live replay <ArrowRight size={17} weight="bold" className="transition-transform group-hover:translate-x-1" />
        </Link>
      </div>
      <dl className="grid grid-cols-2 gap-px bg-white/10 lg:grid-cols-4">
        {metrics.map(({ label, value, format, suffix }) => (
          <div key={label} className="bg-panel px-5 py-4 sm:px-7 sm:py-5">
            <dd className="figures text-[clamp(1.6rem,2.5vw,2.1rem)]">
              {value === undefined ? "…" : <NumberFlow value={value} format={format} suffix={suffix} locales="en-US" />}
            </dd>
            <dt className="mt-2 text-[16px] leading-tight text-white/70">{label}</dt>
          </div>
        ))}
      </dl>
    </section>
  );
}
