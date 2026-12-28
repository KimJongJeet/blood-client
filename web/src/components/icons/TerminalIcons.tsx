import type React from "react";
import {
  describeTradeOrigin,
  ORIGIN,
  type TradeOriginCode,
  toOriginCode,
} from "@/lib/trade-origin";

function svgClass(className?: string): string {
  return className ? `inline-block shrink-0 ${className}` : "inline-block shrink-0";
}

/**
 * Crisp 24x24 geometric brand marks for every Solana trading terminal and DEX router detected by Blood SVM,
 * engineered for razor-sharp legibility at 12-14px on obsidian surfaces.
 */
export function TerminalGlyph({
  code,
  masked = false,
  size = 13,
  className = "",
}: {
  code: number;
  masked?: boolean;
  size?: number;
  className?: string;
}): React.JSX.Element | null {
  const safe = toOriginCode(code);
  if (safe === ORIGIN.NONE) return null;

  switch (safe) {
    case ORIGIN.BLOOD:
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <path
            d="M12 2.4C12 2.4 5.4 10.1 5.4 15.1C5.4 18.8 8.35 21.6 12 21.6C15.65 21.6 18.6 18.8 18.6 15.1C18.6 10.1 12 2.4 12 2.4Z"
            fill="#e02433"
            stroke="#ff6b76"
            strokeWidth="1.2"
          />
          <path d="M9.6 14.9C9.6 16.5 10.5 17.7 11.9 18.2" stroke="#ffd8dc" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );

    case ORIGIN.AXIOM:
      // Iconic split geometric prism triangle
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <path d="M12 3L20.5 19H3.5L12 3Z" fill="#e5e7eb" />
          <path d="M7.2 13.4H16.8" stroke="#101013" strokeWidth="2.4" />
        </svg>
      );

    case ORIGIN.PHOTON:
      // Electric violet dual-orbit photon sphere
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <circle cx="12" cy="12" r="8.2" stroke="#8b5cf6" strokeWidth="2" />
          <path d="M5.2 14.5C7.6 9.8 14.2 7.4 19.2 9.4" stroke="#c4b5fd" strokeWidth="2" strokeLinecap="round" />
          <circle cx="12" cy="12" r="3" fill="#e9d5ff" />
        </svg>
      );

    case ORIGIN.GMGN:
      // Signature neon-mint frog/radar crest
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <rect x="3.5" y="7" width="17" height="12.5" rx="6" fill="#22c55e" />
          <circle cx="8.2" cy="8.2" r="3.4" fill="#4ade80" stroke="#101013" strokeWidth="1.2" />
          <circle cx="15.8" cy="8.2" r="3.4" fill="#4ade80" stroke="#101013" strokeWidth="1.2" />
          <circle cx="8.2" cy="8.2" r="1.4" fill="#0b110d" />
          <circle cx="15.8" cy="8.2" r="1.4" fill="#0b110d" />
          <path d="M8.5 15.2H15.5" stroke="#0b110d" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );

    case ORIGIN.TROJAN:
      // Bright lavender-silver armored helm / horse crest (>= 4.5:1 contrast on #09090b)
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <path
            d="M17.6 20H7L8.3 13.8L5 12.6L6.6 8.4L11.4 5L12.7 3L15.6 4.7C18 6.4 19 9.2 18.4 12.7L17.6 20Z"
            fill="#c4b5fd"
          />
          <path d="M11.4 9.8L15.1 9.1" stroke="#101013" strokeWidth="2.3" strokeLinecap="round" />
        </svg>
      );

    case ORIGIN.BULLX:
      // Bright emerald-mint horned bull X crest (>= 6:1 contrast on #09090b)
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <path
            d="M3.8 5.2C5.2 8.2 7.5 9.8 12 9.8C16.5 9.8 18.8 8.2 20.2 5.2"
            stroke="#5eead4"
            strokeWidth="2.6"
            strokeLinecap="round"
          />
          <path d="M6.4 11.4L17.6 19.6M17.6 11.4L6.4 19.6" stroke="#2dd4bf" strokeWidth="2.6" strokeLinecap="round" />
        </svg>
      );

    case ORIGIN.BLOOM:
      // Rose-magenta 4-petal geometric flower
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <circle cx="12" cy="6.8" r="3.6" fill="#f472b6" />
          <circle cx="12" cy="17.2" r="3.6" fill="#ec4899" />
          <circle cx="6.8" cy="12" r="3.6" fill="#f472b6" />
          <circle cx="17.2" cy="12" r="3.6" fill="#ec4899" />
          <circle cx="12" cy="12" r="2.7" fill="#fdf2f8" />
        </svg>
      );

    case ORIGIN.PADRE:
      // Bold amber-gold Padre terminal prompt (`>_`) readable down to 11px
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <rect x="2.8" y="3.8" width="18.4" height="16.4" rx="3.4" fill="#2b2007" stroke="#fbbf24" strokeWidth="2.1" />
          <path d="M7.2 9L11.2 12L7.2 15" stroke="#fef08a" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M12.6 15.2H16.8" stroke="#fbbf24" strokeWidth="2.4" strokeLinecap="round" />
        </svg>
      );

    case ORIGIN.BONKBOT:
      // Orange-gold bonk burst emblem
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <circle cx="12" cy="12" r="8.8" fill="#ea580c" />
          <path d="M9.4 7.5V16.5H13.4C15.1 16.5 16.2 15.6 16.2 14.1C16.2 12.9 15.4 12.2 14.3 11.9C15.1 11.5 15.7 10.8 15.7 9.8C15.7 8.4 14.6 7.5 13 7.5H9.4Z" stroke="#fff7ed" strokeWidth="2" strokeLinejoin="round" />
        </svg>
      );

    case ORIGIN.MAESTRO:
      // Sky-blue sharp M emblem
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <path d="M4.2 18.8V5.8L12 13.4L19.8 5.8V18.8" stroke="#38bdf8" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );

    case ORIGIN.NOVA:
      // Electric violet 4-point supernova star
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <path d="M12 2.4L14.7 9.3L21.6 12L14.7 14.7L12 21.6L9.3 14.7L2.4 12L9.3 9.3L12 2.4Z" fill="#c084fc" />
          <circle cx="12" cy="12" r="2.2" fill="#faf5ff" />
        </svg>
      );

    case ORIGIN.BANANA:
      // Bright yellow banana crescent
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <path
            d="M17.8 4.4C18.6 10.8 14.5 16.4 6.2 18.2C8.6 20.4 13.6 20.5 17.2 17.1C20.5 13.9 21 8.4 17.8 4.4Z"
            fill="#facc15"
          />
        </svg>
      );

    case ORIGIN.PEPEBOOST:
      // Crisp emerald turbo chevron
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <path d="M13.2 2.8L5.6 13.2H11.6L10.6 21.2L18.4 10.6H12.4L13.2 2.8Z" fill="#22c55e" />
        </svg>
      );

    case ORIGIN.MEVX:
      // Cyan razor X mark
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <path d="M5 5L19 19M19 5L5 19" stroke="#22d3ee" strokeWidth="2.8" strokeLinecap="round" />
        </svg>
      );

    case ORIGIN.PHANTOM:
      // Signature lavender ghost silhouette
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <path
            d="M12 3.2C7.4 3.2 4.2 6.8 4.2 11.7V19.6L7.6 17.4L10.2 19.6L12 17.8L13.8 19.6L16.4 17.4L19.8 19.6V11.7C19.8 6.8 16.6 3.2 12 3.2Z"
            fill="#ab9ff2"
          />
          <circle cx="9.6" cy="11.2" r="1.45" fill="#101013" />
          <circle cx="14.4" cy="11.2" r="1.45" fill="#101013" />
        </svg>
      );

    case ORIGIN.OKX:
      // Signature 5-square OKX grid
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <rect x="4" y="4" width="5.3" height="5.3" rx="1" fill="#e5e7eb" />
          <rect x="14.7" y="4" width="5.3" height="5.3" rx="1" fill="#e5e7eb" />
          <rect x="9.35" y="9.35" width="5.3" height="5.3" rx="1" fill="#e5e7eb" />
          <rect x="4" y="14.7" width="5.3" height="5.3" rx="1" fill="#e5e7eb" />
          <rect x="14.7" y="14.7" width="5.3" height="5.3" rx="1" fill="#e5e7eb" />
        </svg>
      );

    case ORIGIN.JUPITER:
      // Orbital swap ring emblem
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <path d="M4.2 13.6C6.4 10.6 10.6 8.8 15.8 8.8C17.8 8.8 19.4 9.2 20.4 9.8" stroke="#34d399" strokeWidth="2.4" strokeLinecap="round" />
          <path d="M5.2 17.2C8 14.8 12.2 13.5 17.6 13.8" stroke="#6ee7b7" strokeWidth="2.2" strokeLinecap="round" />
          <path d="M6.6 8.4C9.4 6.4 13.4 5.4 17.4 6" stroke="#10b981" strokeWidth="2.2" strokeLinecap="round" />
        </svg>
      );

    case ORIGIN.DFLOW:
      // Cyan flow bars
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <path d="M4 7.5H15.5C18 7.5 19.5 9.2 19.5 12C19.5 14.8 18 16.5 15.5 16.5H4" stroke="#38bdf8" strokeWidth="2.5" strokeLinecap="round" />
          <path d="M8 12H14.5" stroke="#bae6fd" strokeWidth="2.5" strokeLinecap="round" />
        </svg>
      );

    case ORIGIN.CUSTOM_BOT:
      // Private / Custom Bot visor circuit mark (high-contrast amber when caught spoofing, bright steel when clean)
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={svgClass(className)} aria-hidden="true">
          <path d="M12 3V6.4" stroke={masked ? "#fbbf24" : "#cbd5e1"} strokeWidth="2.2" strokeLinecap="round" />
          <rect
            x="3.8"
            y="6.6"
            width="16.4"
            height="13"
            rx="3.2"
            fill={masked ? "#261b06" : "#1d222b"}
            stroke={masked ? "#fbbf24" : "#cbd5e1"}
            strokeWidth="2.1"
          />
          <circle cx="9.1" cy="13.1" r="1.7" fill={masked ? "#fde047" : "#f1f5f9"} />
          <circle cx="14.9" cy="13.1" r="1.7" fill={masked ? "#fde047" : "#f1f5f9"} />
        </svg>
      );

    default:
      return null;
  }
}

/** High-contrast amber anti-masking spoof-caught slash mark with dark knockout stroke (never collides with crimson sells). */
export function MaskCaughtGlyph({
  size = 13,
  className = "",
}: {
  size?: number;
  className?: string;
}): React.JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={svgClass(className)} aria-hidden="true">
      <circle cx="8" cy="8" r="6" stroke="#fbbf24" strokeWidth="1.65" fill="#261b06" />
      <path d="M4.2 11.8L11.8 4.2" stroke="#101013" strokeWidth="3.2" strokeLinecap="round" />
      <path d="M4.2 11.8L11.8 4.2" stroke="#fbbf24" strokeWidth="1.75" strokeLinecap="round" />
    </svg>
  );
}

/** Renders the spoofed decoy terminal's own logo dimmed underneath a crisp amber diagonal slash with dark knockout. */
export function SpoofedTerminalMark({
  decoyCode,
  size = 13,
  className = "",
}: {
  decoyCode: number;
  size?: number;
  className?: string;
}): React.JSX.Element {
  return (
    <span
      className={`relative inline-flex shrink-0 items-center justify-center ${className}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <span className="inline-flex opacity-60">
        <TerminalGlyph code={decoyCode} size={size} />
      </span>
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        className="pointer-events-none absolute inset-0"
      >
        <path d="M2.2 13.8L13.8 2.2" stroke="#101013" strokeWidth="3.4" strokeLinecap="round" />
        <path d="M2.2 13.8L13.8 2.2" stroke="#fbbf24" strokeWidth="1.9" strokeLinecap="round" />
      </svg>
    </span>
  );
}

/**
 * Compact inline terminal attribution mark rendered beside trader wallets in LiveTape, Trades, and WalletHoverCard.
 * Displays the verified real terminal icon; when masking/spoofing was caught, pairs it with the spoofed terminal's
 * own icon struck through in high-contrast amber (`#fbbf24`) so both real and fake terminals read at a glance.
 */
export function TerminalOriginMark({
  origin,
  masked,
  maskKind,
  size = 13,
  showSpoofGlyph = false,
  className = "",
}: {
  origin?: number | null;
  masked?: number | null;
  maskKind?: number | null;
  size?: number;
  showSpoofGlyph?: boolean;
  className?: string;
}): React.JSX.Element | null {
  const desc = describeTradeOrigin(origin, masked, maskKind);
  if (!desc) return null;

  const title = `${desc.summary} — ${desc.proof}`;

  return (
    <span
      title={title}
      aria-label={desc.summary}
      className={`relative inline-flex shrink-0 items-center gap-1 ${className}`}
    >
      <span className="relative inline-flex items-center justify-center">
        <TerminalGlyph code={desc.real.code as TradeOriginCode} masked={desc.isMasked} size={size} />
        {desc.isMasked && !showSpoofGlyph && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -right-[2px] -top-[2px] size-[6px] rounded-full bg-[#fbbf24] ring-[1.5px] ring-[#101013]"
          />
        )}
      </span>
      {desc.isMasked && showSpoofGlyph && desc.masked ? (
        <SpoofedTerminalMark decoyCode={desc.masked.code} size={size} />
      ) : desc.isMasked && showSpoofGlyph ? (
        <MaskCaughtGlyph size={size} />
      ) : null}
    </span>
  );
}
