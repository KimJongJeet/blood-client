"use client";

import { CaretRight } from "@phosphor-icons/react";
import { plain } from "@/lib/format";
import { amount, dollars, percent } from "@/lib/money";
import type { WalletPosition } from "@/lib/position";

/** Compact SOL formatter that fits tightly inside a 4-column terminal strip. */
function solDigits(n: number | null, signed = false): string {
  if (n === null || !Number.isFinite(n)) return "-";
  const abs = Math.abs(n);
  if (abs < 1e-9) return "0";
  const prefix = signed ? (n > 0 ? "+" : "-") : n < 0 ? "-" : "";
  if (abs < 0.001) return `${prefix}<0.001`;
  if (abs < 0.1) return `${prefix}${abs.toFixed(3)}`;
  if (abs < 100) return `${prefix}${abs.toFixed(2)}`;
  if (abs < 1_000) return `${prefix}${abs.toFixed(1)}`;
  return `${prefix}${amount(abs)}`;
}

/** Compact 4-column live position and PnL strip designed to sit directly beneath the TradeBox. */
export function PositionStrip({
  position,
  symbol,
  connected,
  onConnect,
  onOpenPosition,
}: {
  position: WalletPosition;
  symbol: string;
  connected: boolean;
  onConnect?: () => void;
  onOpenPosition?: () => void;
}) {
  const ticker = plain(symbol, 12);

  if (!connected) {
    return (
      <div className="border-t border-white/10 bg-panel px-3.5 py-2 text-center text-[12px] text-white/45">
        Live cost basis &amp; PnL appear here once connected
      </div>
    );
  }

  const hasCostBasis = position.boughtUsd > 0;
  const flatPnl = hasCostBasis && Math.abs(position.totalPnlUsd) < 0.005;
  const pnlTone = !hasCostBasis
    ? "text-white/40"
    : flatPnl
      ? "text-white/55"
      : position.totalPnlUsd > 0
        ? "text-up"
        : "text-down";

  const boughtValue = solDigits(position.boughtSol);
  const soldValue = solDigits(position.soldSol);

  const holdingPrimary =
    position.holdingSol !== null
      ? { value: solDigits(position.holdingSol), unit: "SOL" }
      : position.holdingUsd > 0
        ? { value: dollars(position.holdingUsd), unit: "" }
        : position.holdingTokens === 0
          ? { value: "0", unit: "SOL" }
          : { value: "-", unit: "" };

  const holdingSub = position.holdingTokens > 0 ? amount(position.holdingTokens) : "0";

  const pnlPrimary = !hasCostBasis
    ? { value: "-", unit: "" }
    : flatPnl
      ? position.totalPnlSol !== null
        ? { value: "0.00", unit: "SOL" }
        : { value: "$0", unit: "" }
      : position.totalPnlSol !== null
        ? { value: solDigits(position.totalPnlSol, true), unit: "SOL" }
        : {
            value: `${position.totalPnlUsd > 0 ? "+" : ""}${dollars(position.totalPnlUsd)}`,
            unit: "",
          };

  const pnlSub = hasCostBasis
    ? flatPnl
      ? "0%"
      : percent(position.pnlPct)
    : "-";

  const holdingTitle = ticker
    ? `${holdingSub} ${ticker} (${dollars(position.holdingUsd)})`
    : dollars(position.holdingUsd);

  const pnlTitle = hasCostBasis
    ? `Total PnL ${position.totalPnlUsd > 0 ? "+" : ""}${dollars(position.totalPnlUsd)} (Realized ${position.realizedUsd > 0 ? "+" : ""}${dollars(position.realizedUsd)}, Unrealized ${position.unrealizedUsd > 0 ? "+" : ""}${dollars(position.unrealizedUsd)})`
    : "No buy trades recorded for cost basis";

  const cellHover = onOpenPosition ? "transition-colors group-hover:bg-[#131316]" : "";

  const cells = (
    <span className="grid grid-cols-4 gap-px border-t border-white/10 bg-white/10">
      <Cell
        label="Bought"
        value={boughtValue}
        unit="SOL"
        sub={dollars(position.boughtUsd)}
        tone={position.boughtUsd > 0 ? "text-bone" : "text-white/45"}
        title={`Bought ${dollars(position.boughtUsd)}`}
        className={cellHover}
      />
      <Cell
        label="Sold"
        value={soldValue}
        unit="SOL"
        sub={dollars(position.soldUsd)}
        tone={position.soldUsd > 0 ? "text-bone" : "text-white/45"}
        title={`Sold ${dollars(position.soldUsd)}`}
        className={cellHover}
      />
      <Cell
        label="Holding"
        value={holdingPrimary.value}
        unit={holdingPrimary.unit}
        sub={holdingSub}
        tone={position.holdingTokens > 0 ? "text-bone" : "text-white/45"}
        title={holdingTitle}
        className={cellHover}
      />
      <Cell
        label="PnL"
        value={pnlPrimary.value}
        unit={pnlPrimary.unit}
        sub={pnlSub}
        tone={pnlTone}
        subTone={hasCostBasis ? pnlTone : "text-white/35"}
        title={pnlTitle}
        trailing={onOpenPosition ? <CaretRight size={11} weight="bold" aria-hidden className="shrink-0 text-white/30 transition-colors group-hover:text-white/75" /> : undefined}
        className={cellHover}
      />
    </span>
  );

  if (onOpenPosition) {
    return (
      <button
        type="button"
        onClick={onOpenPosition}
        aria-label={ticker ? `Open ${ticker} position details` : "Open position details"}
        className="group block w-full text-left focus-visible:-outline-offset-2"
      >
        {cells}
      </button>
    );
  }

  return (
    <div role="region" aria-label={ticker ? `${ticker} position` : "Wallet position"}>
      {cells}
    </div>
  );
}

function Cell({
  label,
  value,
  unit,
  sub,
  tone,
  subTone = "text-white/45",
  title,
  trailing,
  className = "",
}: {
  label: string;
  value: string;
  unit: string;
  sub: string;
  tone: string;
  subTone?: string;
  title?: string;
  trailing?: React.ReactNode;
  className?: string;
}) {
  return (
    <span title={title} className={`flex min-w-0 flex-col bg-panel px-2 py-2 ${className}`}>
      <span className="flex items-center justify-between gap-1 text-[11px] leading-tight text-white/50">
        <span className="truncate">{label}</span>
        {trailing}
      </span>
      <span className={`mt-1 flex min-w-0 items-baseline gap-0.5 truncate text-[12.5px] font-semibold leading-tight tabular-nums ${tone}`}>
        <span className="truncate">{value}</span>
        {unit && value !== "-" && (
          <span className="shrink-0 text-[10px] font-medium text-white/45">{unit}</span>
        )}
      </span>
      <span className={`mt-0.5 truncate text-[11px] leading-tight tabular-nums ${subTone}`}>
        {sub}
      </span>
    </span>
  );
}
