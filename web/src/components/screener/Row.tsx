"use client";

import { Globe, LockOpen, Robot, TelegramLogo, WarningCircle, XLogo } from "@phosphor-icons/react";
import Link from "next/link";
import { memo } from "react";
import type { Frame } from "@/lib/market";
import { amount, dollars, percent } from "@/lib/money";
import { Price } from "../market/parts";
import {
  AvatarCornerBadge,
  avatarRingClass,
  resolveVenueMeta,
  SolMark,
  UsdcMark,
} from "../icons/BrandIcons";
import { GRID, HIDES, THEIR_GRID } from "./columns";
import type { Line } from "./lines";
import { Age, Beats, CopyMint, Face, Figure, Still, tone, Trend, Vein } from "./parts";
import { QuickBuyButton } from "./QuickBuy";
import { Star } from "./Star";

/** The height of a row, on desktop and on mobile. */
export const HIGH = 60;
export const HIGH_SMALL = 80;

/** Subtle Blood tint on columns read directly out of blocks by our node. */
export const TINT = "bg-blood/[0.065]";

type Props = {
  line: Line;
  frame: Frame;
  fresh: boolean;
  /** Whether the table shows the Blood-node block columns. */
  ours: boolean;
  /** Whether a 24h trend sparkline should be drawn beneath the active timeframe %. */
  drawn: boolean;
};

/** Re-renders memoized row blocks only when one of the watched fields changes. */
const by =
  (keys: (keyof Line)[]) =>
  (a: { line: Line; frame?: Frame; drawn?: boolean }, b: { line: Line; frame?: Frame; drawn?: boolean }) =>
    a.frame === b.frame && a.drawn === b.drawn && keys.every((key) => a.line[key] === b.line[key]);

const changeText = (n: number | null) => (n !== null && Math.abs(n) < 0.005 ? "0%" : percent(n));
const shareText = (n: number | null) =>
  n === null ? "-" : n === 0 ? "0%" : n < 0.01 ? "<.01%" : n >= 10 ? `${Math.round(n)}%` : `${Number(n.toFixed(1))}%`;
const signedCompact = (n: number | null) => {
  if (n === null || !Number.isFinite(n)) return "-";
  if (Math.abs(n) < 0.01) return "$0";
  return n > 0 ? `+${dollars(n)}` : dollars(n);
};

function auditTone(n: number | null, warn: number, bad: number): string {
  if (n === null) return "text-white/30";
  if (n >= bad) return "text-down";
  if (n >= warn) return "text-[#f59e0b]";
  if (n === 0) return "text-up/85";
  return "text-white/80";
}

/** One coin row on desktop: clean 2-line compound terminal cells + pinned Quick Buy button. */
export const Row = memo(function Row({ line, frame, fresh, ours, drawn }: Props) {
  return (
    <li
      role="row"
      className={`group relative h-[60px] border-t border-white/[0.07] bg-panel transition-colors hover:bg-[#19191c] ${
        fresh ? "animate-fresh" : ""
      }`}
    >
      <div className={`${ours ? GRID : THEIR_GRID} h-full text-right text-[14px] tabular-nums`}>
        {/* Rank number is rendered by the static overlay list in Screener.tsx */}
        <span role="cell" />
        <Who line={line} />

        {/* Blood node block columns (or standard Age on Trending/Watchlist) */}
        <Cell className={ours ? `${TINT} !pr-3` : ""}>
          <Age made={line.made} className="text-[14px] font-semibold leading-tight text-bone" />
          {ours && (
            <span
              title={line.named != null ? `${amount(line.named)} block transactions naming this coin` : undefined}
              className="mt-0.5 truncate text-[11.5px] leading-tight text-white/55"
            >
              {line.named !== null ? `${amount(line.named)} tx` : "-"}
            </span>
          )}
        </Cell>

        {ours && (
          <Cell className={`${TINT} pl-1`}>
            {line.beats !== null && <Beats bars={line.beats} className="ml-auto h-[24px] w-[78px]" />}
          </Cell>
        )}

        <MarketCells line={line} frame={frame} drawn={drawn} />

        {/* Pinned one-click Quick Buy action cell */}
        <span role="cell" className="flex items-center justify-end pr-2.5">
          <QuickBuyButton line={line} />
        </span>
      </div>
    </li>
  );
});

/** Makes the entire row clickable to open the coin page, while keeping buttons/links above it. */
const OPENS =
  "min-w-0 truncate font-semibold after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-white";

const Who = memo(
  function Who({ line }: { line: Line }) {
    const { mint, name, symbol, against } = line;
    const venueMeta = resolveVenueMeta(null, line.launchpad, line.bonded);
    const trimmedName = name.trim();
    const showName = trimmedName !== "" && trimmedName.toLowerCase() !== symbol.trim().toLowerCase();
    const hasWays = Boolean(line.site || line.x || line.telegram);

    return (
      <span role="cell" className="flex min-w-0 items-center gap-2.5 pr-2.5 text-left">
        <span className="relative shrink-0">
          <Face
            mint={mint}
            icon={line.icon}
            ours={line.named !== null}
            className={`size-10 rounded-[10px] ${avatarRingClass(venueMeta)}`}
          />
          <AvatarCornerBadge launchpad={line.launchpad} bonded={line.bonded} size={16} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-0.5">
            <Link
              href={`/screener/${mint}`}
              prefetch={false}
              title={showName ? `${name} (${symbol})` : symbol}
              className={`${OPENS} text-[15px] leading-[20px] text-bone`}
            >
              {symbol}
            </Link>
            {against && (
              <span
                title={`Quoted in ${against}`}
                className="ml-0.5 inline-flex max-w-[60px] shrink-0 items-center gap-1 truncate text-[12px] text-white/45"
              >
                <span className="text-white/30">/</span>
                {against === "USDC" ? (
                  <>
                    <UsdcMark size={11} className="inline-block shrink-0 align-[-1px]" />
                    <span>USDC</span>
                  </>
                ) : (
                  <span className="truncate">{against}</span>
                )}
              </span>
            )}
            <CopyMint mint={mint} className="ml-1 h-5 w-[18px] shrink-0" />
            <Star
              mint={mint}
              name={symbol}
              size={14}
              className="relative z-10 grid h-5 w-[18px] shrink-0 place-items-center text-white/40 transition-colors hover:text-white"
            />
            <Marks line={line} />
          </span>
          {(showName || hasWays) && (
            <span className="mt-0.5 flex h-[16px] items-center gap-0.5 text-[12.5px] leading-[16px]">
              {showName && <span className="mr-1 truncate text-white/50">{name}</span>}
              <Ways line={line} />
            </span>
          )}
        </span>
      </span>
    );
  },
  by([
    "mint",
    "name",
    "symbol",
    "against",
    "icon",
    "launchpad",
    "bonded",
    "site",
    "x",
    "telegram",
    "mayhem",
    "copies",
    "mintable",
    "freezable",
  ]),
);

const MarketCells = memo(
  function MarketCells({ line, frame, drawn }: { line: Line; frame: Frame; drawn: boolean }) {
    const { buys, sells, bonded, curve, net, top, dev, snipers, insiders, mintable, freezable } = line;
    const frameChange = line[frame];
    const hasTrades = buys !== null || sells !== null;
    const buyCount = buys ?? 0;
    const sellCount = sells ?? 0;
    const totalTx = buyCount + sellCount;
    const netTone =
      net === null ? "text-white/30" : Math.abs(net) < 0.01 ? "text-white/45" : net > 0 ? "text-up" : "text-down";
    const hasAuthorityDanger = mintable === true || freezable === true;

    return (
      <>
        {/* Mcap / Liq */}
        <Cell title={line.price !== null ? `Price: $${line.price}` : undefined}>
          <Figure n={line.cap} text={dollars(line.cap)} className="text-[14.5px] font-semibold leading-tight text-bone" />
          <span className="mt-0.5 truncate text-[11.5px] leading-tight text-white/55">
            Liq <Still n={line.liquidity} text={dollars(line.liquidity)} className="text-white/75" />
          </span>
        </Cell>

        {/* Active frame % change + Trend sparkline (or compact price on New) */}
        <Cell>
          <span className={`text-[14px] font-semibold leading-tight ${tone(frameChange)}`}>
            {changeText(frameChange)}
          </span>
          {drawn ? (
            <span className="mt-0.5 flex h-[16px] items-center justify-end">
              <Trend line={line} change={frameChange} className="h-[15px] w-[54px]" />
            </span>
          ) : (
            <span className="mt-0.5 truncate text-[11.5px] leading-tight text-white/55">
              <Price of={line.price} />
            </span>
          )}
        </Cell>

        {/* Volume / Signed Net Flow */}
        <Cell>
          <Still n={line.volume} text={dollars(line.volume)} className="text-[14px] font-semibold leading-tight text-bone" />
          <span className={`mt-0.5 truncate text-[11.5px] leading-tight ${netTone}`}>
            {net !== null ? `Net ${signedCompact(net)}` : "-"}
          </span>
        </Cell>

        {/* Txns (Buys / Sells + split bar) */}
        <Cell className={HIDES.txs}>
          <span
            title={hasTrades ? `${amount(buyCount)} buys, ${amount(sellCount)} sells` : undefined}
            className="text-[13px] font-semibold leading-tight"
          >
            {hasTrades ? (
              <>
                <span className="text-up">{amount(buyCount)}</span>
                <span className="mx-0.5 font-normal text-white/30">/</span>
                <span className="text-down">{amount(sellCount)}</span>
              </>
            ) : (
              <span className="text-white/30">-</span>
            )}
          </span>
          <span aria-hidden className="mt-1.5 ml-auto flex h-[3px] w-full max-w-[66px] gap-px">
            {totalTx > 0 ? (
              <>
                {buyCount > 0 && <span className="bg-up" style={{ flexGrow: buyCount }} />}
                {sellCount > 0 && <span className="bg-down" style={{ flexGrow: sellCount }} />}
              </>
            ) : (
              <span className="flex-1 bg-white/10" />
            )}
          </span>
        </Cell>

        {/* Holders + Active Traders / Fees */}
        <Cell className={HIDES.holders}>
          <Still n={line.holders} text={amount(line.holders)} className="text-[14px] font-semibold leading-tight text-bone" />
          <span className="mt-0.5 truncate text-[11.5px] leading-tight text-white/55">
            {line.traders !== null ? (
              <>{amount(line.traders)} trd</>
            ) : line.fees !== null ? (
              <span title={`${amount(line.fees)} SOL paid in fees`} className="inline-flex items-center justify-end gap-1">
                <SolMark size={10} className="shrink-0" />
                {amount(line.fees)}
              </span>
            ) : (
              "-"
            )}
          </span>
        </Cell>

        {/* Fixed 2x2 bare monospace Audit / Holder Risk grid (zero horizontal jitter, zero pill chrome) */}
        <Cell className={`${HIDES.audit} font-mono`}>
          <span
            title={`Top 10: ${shareText(top)} · Dev: ${shareText(dev)}`}
            className="grid grid-cols-[64px_50px] justify-end gap-x-2 text-[11.5px] leading-tight"
          >
            <span className="inline-flex items-baseline justify-between gap-1 text-white/55">
              <span>T10</span>
              <span className={`font-semibold ${auditTone(top, 35, 55)}`}>{shareText(top)}</span>
            </span>
            <span className="inline-flex items-baseline justify-between gap-1 text-white/55">
              <span>D</span>
              <span className={`font-semibold ${auditTone(dev, 5, 15)}`}>{shareText(dev)}</span>
            </span>
          </span>
          <span
            title={
              hasAuthorityDanger
                ? `${mintable ? "Mint authority active" : ""}${mintable && freezable ? " · " : ""}${freezable ? "Freeze authority active" : ""}`
                : `Snipers: ${shareText(snipers)} · Insiders: ${shareText(insiders)}`
            }
            className="mt-1 grid grid-cols-[64px_50px] justify-end gap-x-2 text-[11.5px] leading-tight"
          >
            {hasAuthorityDanger ? (
              <span className="col-span-2 font-semibold text-down">
                {mintable && freezable ? "Mint & Freeze!" : mintable ? "Mint active!" : "Freeze active!"}
              </span>
            ) : (
              <>
                <span className="inline-flex items-baseline justify-between gap-1 text-white/50">
                  <span>S</span>
                  <span className={`font-medium ${auditTone(snipers, 10, 25)}`}>{shareText(snipers)}</span>
                </span>
                <span className="inline-flex items-baseline justify-between gap-1 text-white/50">
                  <span>I</span>
                  <span className={`font-medium ${auditTone(insiders, 8, 20)}`}>{shareText(insiders)}</span>
                </span>
              </>
            )}
          </span>
        </Cell>

        {/* Bonding Curve / Graduated */}
        <Cell className={HIDES.curve}>
          <span className="text-[13px] leading-tight">
            {bonded !== null ? (
              <span className="font-semibold text-[#e8be59]">Bonded</span>
            ) : (
              <Still n={curve} text={shareText(curve)} className="font-medium text-white/85" />
            )}
          </span>
          <span className="mt-1.5 flex justify-end">
            {curve !== null || bonded !== null ? (
              <Vein share={bonded === null ? curve! : 100} className="!w-[56px]" />
            ) : (
              <span className="block h-[6px] w-[56px] bg-white/[0.06]" />
            )}
          </span>
        </Cell>
      </>
    );
  },
  by([
    "price",
    "buys",
    "sells",
    "volume",
    "net",
    "traders",
    "5m",
    "1h",
    "6h",
    "24h",
    "liquidity",
    "cap",
    "holders",
    "top",
    "dev",
    "snipers",
    "insiders",
    "fees",
    "mintable",
    "freezable",
    "bonded",
    "curve",
  ]),
);

function Cell({ className = "", title, children }: { className?: string; title?: string; children: React.ReactNode }) {
  return (
    <span role="cell" title={title} className={`flex min-w-0 flex-col justify-center whitespace-nowrap pr-2.5 ${className}`}>
      {children}
    </span>
  );
}

const WAYS = [
  ["site", Globe, "Website"],
  ["x", XLogo, "X"],
  ["telegram", TelegramLogo, "Telegram"],
] as const;

function Ways({ line }: { line: Line }) {
  return WAYS.map(
    ([key, Icon, where]) =>
      line[key] && (
        <a
          key={key}
          href={line[key]}
          target="_blank"
          rel="noreferrer nofollow"
          title={where}
          aria-label={`${line.symbol} on ${where === "Website" ? "its website" : where}`}
          className="relative z-10 grid h-[16px] w-[17px] shrink-0 place-items-center text-white/50 transition-colors hover:text-white"
        >
          <Icon size={12.5} weight="bold" />
        </a>
      ),
  );
}

function Marks({ line, className = "" }: { line: Line; className?: string }) {
  return (
    <>
      {line.copies && (
        <Link
          href={`/screener/${line.mint}`}
          prefetch={false}
          tabIndex={-1}
          title="Impersonates another coin"
          aria-label="Impersonates another coin"
          className={`relative z-10 grid h-[17px] w-[17px] shrink-0 place-items-center text-accent ${className}`}
        >
          <WarningCircle size={13} weight="fill" />
        </Link>
      )}
      {(line.mintable === true || line.freezable === true) && (
        <Link
          href={`/screener/${line.mint}`}
          prefetch={false}
          tabIndex={-1}
          title={line.mintable ? "Mint authority active" : "Freeze authority active"}
          aria-label={line.mintable ? "Mint authority active" : "Freeze authority active"}
          className={`relative z-10 grid h-[17px] w-[17px] shrink-0 place-items-center text-down ${className}`}
        >
          <LockOpen size={12.5} weight="bold" />
        </Link>
      )}
      {line.mayhem && (
        <Link
          href={`/screener/${line.mint}`}
          prefetch={false}
          tabIndex={-1}
          title="Launched in mayhem mode"
          aria-label="Launched in mayhem mode"
          className={`relative z-10 grid h-[17px] w-[17px] shrink-0 place-items-center text-white/50 ${className}`}
        >
          <Robot size={12.5} weight="bold" />
        </Link>
      )}
    </>
  );
}

/** One coin card on mobile: crisp 2-line layout + one-tap Quick Buy button on the right. */
export const SmallRow = memo(function SmallRow({ line, frame, fresh }: Props) {
  const { mint, name, symbol, against, made, named, cap, volume, dev, top, curve, bonded } = line;
  const venueMeta = resolveVenueMeta(null, line.launchpad, bonded);
  const trimmedName = name.trim();
  const showName = trimmedName !== "" && trimmedName.toLowerCase() !== symbol.trim().toLowerCase();

  return (
    <li
      className={`relative h-[80px] border-t border-white/[0.07] bg-panel active:bg-white/[0.06] ${
        fresh ? "border-l-2 border-l-accent bg-blood/[0.06]" : ""
      }`}
    >
      <div className="grid h-full grid-cols-[40px_minmax(0,1fr)_auto] items-center gap-x-2.5 px-3 text-[14px] tabular-nums">
        <span className="relative shrink-0">
          <Face
            mint={mint}
            icon={line.icon}
            ours={line.named !== null}
            className={`size-10 rounded-[10px] ${avatarRingClass(venueMeta)}`}
          />
          <AvatarCornerBadge launchpad={line.launchpad} bonded={bonded} size={16} />
        </span>

        <span className="min-w-0">
          <span className="flex items-center gap-1.5">
            <Link href={`/screener/${mint}`} prefetch={false} className={`${OPENS} max-w-[54%] shrink-0 text-[15px] text-bone`}>
              {symbol}
            </Link>
            {against && (
              <span className="inline-flex shrink-0 items-center gap-1 text-[12px] text-white/50">
                <span>/</span>
                {against === "USDC" && <UsdcMark size={11} className="inline-block shrink-0 align-[-1px]" />}
                <span>{against}</span>
              </span>
            )}
            <Age made={made} className="shrink-0 text-[12.5px] font-semibold text-accent" />
            <Star
              mint={mint}
              name={symbol}
              size={14}
              className="relative z-10 -mx-1.5 -my-1.5 grid size-7 shrink-0 place-items-center text-white/45"
            />
            <Marks line={line} className="-mx-0.5" />
          </span>

          <span className="mt-1 flex items-center gap-2 text-[12.5px] text-white/60">
            <Figure n={cap} text={dollars(cap)} className="font-semibold text-bone" />
            <span className={`font-semibold ${tone(line[frame])}`}>{changeText(line[frame])}</span>
            <span className="truncate">
              Vol <Still n={volume} text={dollars(volume)} className="text-white/85" />
            </span>
          </span>

          <span className="mt-0.5 flex items-center gap-2 text-[11.5px] text-white/55">
            {named !== null ? (
              <span className="shrink-0">{amount(named)} tx</span>
            ) : showName ? (
              <span className="max-w-[96px] truncate">{name}</span>
            ) : null}
            {bonded !== null ? (
              <span className="shrink-0 font-semibold text-[#e8be59]">Bonded</span>
            ) : curve !== null ? (
              <span className="shrink-0">{shareText(curve)}</span>
            ) : null}
            {top !== null && (
              <span className="font-mono">
                T10 <span className={auditTone(top, 35, 55)}>{shareText(top)}</span>
              </span>
            )}
            {dev !== null && (
              <span className="font-mono">
                D <span className={auditTone(dev, 5, 15)}>{shareText(dev)}</span>
              </span>
            )}
          </span>
        </span>

        <div className="flex shrink-0 items-center">
          <QuickBuyButton line={line} compact />
        </div>
      </div>
    </li>
  );
});
