"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import type { Market } from "@/lib/market";
import { age, amount, dollars, percent } from "@/lib/money";
import { type SafetyReport, useAbout, useBanner, useMaker } from "@/lib/more";
import { mix } from "@/lib/pixels";
import { usePixels } from "@/lib/use-pixels";
import { AddressRow, Face, many, Quiet, safe, useNow } from "./parts";
import type { Place } from "./pool";

/** The day, with the hour for what was made this year and the year for what is older. */
function day(at: number, now: number): string {
  const [then, today] = [new Date(at), new Date(now)];
  const more: Intl.DateTimeFormatOptions =
    then.getFullYear() === today.getFullYear()
      ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
      : { year: "numeric" };
  return then.toLocaleString("en-US", { month: "short", day: "numeric", ...more });
}

const part = (n: number | null | undefined) =>
  n === 0 ? "0%" : n != null && n < 0.01 ? "<0.01%" : percent(n, false);

function metricTone(value: number | null, warn: number, bad: number): string {
  if (value === null) return "";
  if (value >= bad) return "text-down";
  if (value >= warn) return "text-accent";
  return "";
}

/** Where the coin comes from, supply distribution matrix, and canonical on-chain addresses. */
export function Info({
  mint,
  market,
  place,
  safety = null,
}: {
  mint: string;
  market: Market | null;
  place: Place | null;
  safety?: SafetyReport | null;
}) {
  const now = useNow();
  const ago = (at: number) => `${age((now - at) / 1000)} ago`;
  const own = useBanner(market && !market.banner ? market.mint : null);
  const banner = safe(market?.banner ?? own);

  const top10 = market?.top ?? safety?.top10Pct ?? null;
  const dev = market?.dev ?? safety?.devPct ?? null;
  const snipers = market?.snipers ?? safety?.snipersPct ?? null;
  const insiders = market?.insiders ?? null;
  const transferFeePct =
    safety?.transferFeePct != null && safety.transferFeePct > 0 ? safety.transferFeePct : null;

  const matrix: {
    key: string;
    label: string;
    value: number | null;
    says: string;
    tone: string;
  }[] = [
    {
      key: "top",
      label: "Top 10",
      value: top10,
      says: "Share held by the ten largest non-pool wallets",
      tone: metricTone(top10, 35, 55),
    },
    {
      key: "dev",
      label: "Dev",
      value: dev,
      says: "Share still held by the creator wallet",
      tone: metricTone(dev, 5, 15),
    },
    {
      key: "snipers",
      label: "Snipers",
      value: snipers,
      says: "Wallets that bought in the opening launch window",
      tone: metricTone(snipers, 10, 25),
    },
    {
      key: "insiders",
      label: "Insiders",
      value: insiders,
      says: "Wallets linked to the creator or team",
      tone: metricTone(insiders, 8, 20),
    },
  ];

  return (
    <section aria-label="About the coin" className="card overflow-hidden">
      {banner && <WideBanner key={banner} url={banner} />}
      <div className="px-4 pb-3.5 pt-3">
        <CurveLine market={market} now={now} />
      </div>

      {/* 4-cell hairline supply distribution strip (non-duplicated with Safety) */}
      <dl className="grid grid-cols-4 gap-px border-t border-white/10 bg-white/10">
        {matrix.map(({ key, label, value, says, tone }) => (
          <div key={key} title={says} className="bg-panel px-2 py-2.5 text-center">
            <dt className="text-[11.5px] text-white/55">{label}</dt>
            <dd className={`mt-0.5 text-[14px] font-semibold tabular-nums ${tone}`}>
              <Quiet>{part(value)}</Quiet>
            </dd>
          </div>
        ))}
      </dl>

      <dl className="border-t border-white/10 px-4 py-1.5">
        {transferFeePct !== null && (
          <Line name="Transfer tax">
            <span className={transferFeePct > 5 ? "text-down" : "text-accent"}>
              {percent(transferFeePct, false)}
            </span>
          </Line>
        )}
        <Line name="Made">
          {market?.made != null && (
            <>
              {day(market.made, now)}{" "}
              <span className="font-normal text-white/60">{ago(market.made)}</span>
            </>
          )}
        </Line>
      </dl>

      <dl className="border-t border-white/10 py-2 pl-4 pr-1.5">
        <AddressRow name="Coin" address={mint} />
        <AddressRow
          name={place?.curve && !market?.pool ? "Curve" : "Pool"}
          address={market?.pool ?? place?.pool ?? null}
        />
        <AddressRow name="Creator" address={market?.maker ?? null} />
      </dl>
    </section>
  );
}

/** A fact with its name in front. */
function Line({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-8 items-center justify-between gap-4 text-[14px]">
      <dt className="shrink-0 text-white/60">{name}</dt>
      <dd className="text-right font-semibold tabular-nums">
        {children || <span className="font-normal text-white/40">-</span>}
      </dd>
    </div>
  );
}

/** What its makers say about it. */
export function About({ mint, name }: { mint: string; name: string }) {
  const says = useAbout(mint);
  const [open, setOpen] = useState(false);
  if (!says) return null;
  return (
    <section aria-label="What its makers say" className="card px-4 py-3.5">
      <h2 className="text-[16px] font-semibold">About {name || "it"}</h2>
      <p
        className={`mt-1.5 whitespace-pre-line break-words text-[14px] leading-relaxed text-white/75 ${
          open ? "" : "line-clamp-5"
        }`}
      >
        {says}
      </p>
      {says.length > 220 && (
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          className="mt-1 h-8 text-[14px] font-semibold text-accent transition-colors hover:text-white"
        >
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </section>
  );
}

/** What the same wallet has launched before. */
export function Before({ mint, maker }: { mint: string; maker: string | null }) {
  const all = useMaker(maker);
  const others = all?.coins.filter((coin) => coin.mint !== mint).slice(0, 4) ?? [];
  if (!all || all.made < 2) return null;
  return (
    <section aria-label="Other coins of the creator" className="card overflow-hidden">
      <header className="px-4 pb-2.5 pt-3">
        <h2 className="text-[16px] font-semibold">The creator's other coins</h2>
        <p className="mt-0.5 text-[14px] text-white/60">
          <span className="font-semibold tabular-nums text-white">{many(all.made)}</span> made,{" "}
          <span className="font-semibold tabular-nums text-white">{many(all.bonded)}</span> left
          the curve
          {all.week > 1 && (
            <>
              , <span className="font-semibold tabular-nums text-white">{many(all.week)}</span>{" "}
              this week
            </>
          )}
        </p>
      </header>
      <ul>
        {others.map((coin) => (
          <li key={coin.mint} className="border-t border-white/[0.07]">
            <Link
              href={`/screener/${coin.mint}`}
              prefetch={false}
              className="flex h-[52px] items-center gap-3 px-4 transition-colors hover:bg-white/[0.05] focus-visible:-outline-offset-2"
            >
              <Face sources={[coin.icon]} className="size-8 rounded-[8px]" />
              <span className="min-w-0 flex-1 leading-tight">
                <span className="block truncate text-[15px] font-semibold">{coin.symbol}</span>
                <span className="block truncate text-[13px] text-white/55">{coin.name}</span>
              </span>
              <span className="text-right leading-tight tabular-nums">
                <span className="block text-[15px] font-semibold">
                  <Quiet>{dollars(coin.cap)}</Quiet>
                </span>
                <span className="block text-[13px] text-white/55">
                  {coin.bonded
                    ? "Bonded"
                    : coin.curve !== null
                      ? `${percent(coin.curve, false)} of the curve`
                      : "Market cap"}
                </span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** How far the coin is on its launchpad's curve, or when it left it. */
function CurveLine({ market, now }: { market: Market | null; now: number }) {
  const [share, bonded] = [
    market?.curve == null ? null : Math.min(Math.max(market.curve / 100, 0), 1),
    market?.bonded ?? null,
  ];
  const took = bonded && market?.made ? age((bonded - market.made) / 1000) : null;
  return (
    <>
      <div className="flex min-h-7 items-center justify-between gap-4 text-[14px]">
        <span className="text-white/60">
          {bonded
            ? "Left the curve"
            : market?.launchpad
              ? `Curve on ${market.launchpad}`
              : "Curve"}
        </span>
        <span className="font-semibold tabular-nums">
          {bonded ? (
            <>
              {age((now - bonded) / 1000)} ago
              {took && <span className="font-normal text-white/60"> after {took}</span>}
            </>
          ) : share !== null ? (
            `${part(share * 100)} full`
          ) : market && !market.launchpad ? (
            <span className="font-normal text-white/60">Launched without one</span>
          ) : (
            <span className="font-normal text-white/40">-</span>
          )}
        </span>
      </div>
      <Tube share={bonded ? 1 : (share ?? 0)} bare={share === null} />
    </>
  );
}

/** Optional wide coin banner tucked cleanly inside the Info card so execution stays above the fold. */
function WideBanner({ url }: { url: string }) {
  const [state, setState] = useState<"wait" | "there" | "gone">("wait");
  if (state === "gone") return null;
  return (
    <div className="aspect-[3.5/1] overflow-hidden border-b border-white/10 bg-well">
      <img
        src={url}
        alt=""
        referrerPolicy="no-referrer"
        onLoad={() => setState("there")}
        onError={() => setState("gone")}
        className={`size-full object-cover transition-opacity duration-300 ${state === "there" ? "" : "opacity-0"}`}
      />
    </div>
  );
}

/** A glass that lies on its side and fills with blood, in large pixels. A `bare` one has no marks and stays empty. */
function Tube({ share, bare }: { share: number; bare: boolean }) {
  const at = useRef(share);
  const canvas = usePixels(3, 14, (field, now) => {
    const { width, height } = field;
    at.current =
      Math.abs(share - at.current) < 0.002 ? share : at.current + (share - at.current) * 0.14;
    const glass = bare ? 3 : 4;
    for (let x = 1; x < width - 1; x++) for (const y of [0, height - 1]) field.dot(x, y, glass);
    for (let y = 1; y < height - 1; y++) for (const x of [0, width - 1]) field.dot(x, y, glass);
    // A notch at every quarter.
    if (!bare) {
      for (const quarter of [1, 2, 3]) field.rect(Math.round((width * quarter) / 4), height - 3, 1, 2, 4);
    }
    if (at.current <= 0) return;
    const full = at.current * (width - 4);
    for (let y = 2; y < height - 2; y++) {
      const edge = at.current < 1 ? full + 0.9 * Math.sin(y * 0.9 + now * 2.2) : full + 1;
      for (let x = 0; x < Math.min(edge, width - 4); x++) {
        field.dot(
          x + 2,
          y,
          at.current < 1 && x > edge - 1.5
            ? 10
            : at.current < 1 && x > edge - 3
              ? 9
              : mix(8 - (3.4 * (y - 2)) / (height - 4), x, y),
        );
      }
    }
  });
  return (
    <div aria-hidden className="relative mt-1.5 h-[30px] overflow-hidden">
      <canvas ref={canvas} className="absolute left-0 top-0 [image-rendering:pixelated]" />
    </div>
  );
}
