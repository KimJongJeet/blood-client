"use client";

import type React from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  describeTradeOrigin,
  ORIGIN,
  type TradeOriginCode,
  type TradeOriginDescription,
  toOriginCode,
} from "@/lib/trade-origin";

function useSvgId(prefix: string): string {
  const raw = useId();
  return `${prefix}-${raw.replace(/[^a-zA-Z0-9_-]/g, "")}`;
}

function svgClass(className?: string): string {
  return className ? `inline-block shrink-0 ${className}` : "inline-block shrink-0";
}

/**
 * Crisp 24x24 geometric brand marks for every Solana trading terminal, bot, and DEX router
 * detected by Blood SVM, engineered for unmistakable silhouette legibility at 14-18px on `#0d0d10`.
 */
export function TerminalGlyph({
  code,
  masked = false,
  size = 15,
  className = "",
}: {
  code: number;
  masked?: boolean;
  size?: number;
  className?: string;
}): React.JSX.Element | null {
  // Retained for backward compatibility; masking is rendered explicitly via SpoofMaskMark.
  void masked;

  const safe = toOriginCode(code);
  if (safe === ORIGIN.NONE) return null;

  switch (safe) {
    case ORIGIN.BLOOD:
      // Signature crimson Blood drop with bright rim and liquid specular highlight
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <path
            d="M12 2.2C12 2.2 4.8 10.2 4.8 15.1C4.8 19.05 8.02 22 12 22C15.98 22 19.2 19.05 19.2 15.1C19.2 10.2 12 2.2 12 2.2Z"
            fill="#e02433"
            stroke="#ff6b76"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <path
            d="M8.8 14.8C8.8 16.8 10 18.2 11.8 18.7"
            stroke="#ffd8dc"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      );

    case ORIGIN.AXIOM:
      // Iconic ice-white + electric-sky split-prism triangle with bold dark slice and A-notch
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <path d="M12 2.4L17.2 12H6.8L12 2.4Z" fill="#f8fafc" />
          <path d="M12 2.4L17.2 12H13.4L12 7.2V2.4Z" fill="#38bdf8" />
          <path
            d="M5.4 14.6H18.6L21.6 20.4H14.8L12 17.1L9.2 20.4H2.4L5.4 14.6Z"
            fill="#f8fafc"
          />
        </svg>
      );

    case ORIGIN.PHOTON:
      // Vivid electric-violet orb with neon-cyan orbital sweep and radiant photon spark core
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="9" fill="#1b0e33" stroke="#a855f7" strokeWidth="2.4" />
          <path
            d="M4.4 15.2C6.8 9.8 13.8 7.2 19.6 8.8"
            stroke="#22d3ee"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
          <path
            d="M12 7L13.5 10.5L17 12L13.5 13.5L12 17L10.5 13.5L7 12L10.5 10.5L12 7Z"
            fill="#f8fafc"
          />
        </svg>
      );

    case ORIGIN.GMGN:
      // Bright neon-lime frog head silhouette with oversized white sclera eyes and bold dark pupils
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <rect x="2.6" y="8.2" width="18.8" height="12.6" rx="6.2" fill="#4ade80" />
          <circle cx="8" cy="8.2" r="4.6" fill="#4ade80" />
          <circle cx="16" cy="8.2" r="4.6" fill="#4ade80" />
          <circle cx="8" cy="8.2" r="3.1" fill="#ffffff" />
          <circle cx="16" cy="8.2" r="3.1" fill="#ffffff" />
          <circle cx="8.6" cy="8.2" r="1.55" fill="#09090b" />
          <circle cx="16.6" cy="8.2" r="1.55" fill="#09090b" />
          <path
            d="M7.6 16.2C9.4 17.5 14.6 17.5 16.4 16.2"
            stroke="#09090b"
            strokeWidth="2.1"
            strokeLinecap="round"
          />
        </svg>
      );

    case ORIGIN.TROJAN:
      // Luminous lavender-white Trojan horse / Spartan chess knight silhouette on pedestal
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <path
            d="M6 18.4C6.2 15.8 7.6 13.8 9.8 12.2L6.2 13.2C4.7 13.5 3.8 12.1 4.5 10.7L7.8 6.4L10.8 4.8L12.2 2.4L13.8 4.4C17.6 5.2 19.6 8.8 18.8 13.8L18 18.4H6Z"
            fill="#ddd6fe"
          />
          <path
            d="M14.8 6.4C16.8 8.4 17.1 11.8 16 15.8"
            stroke="#8b5cf6"
            strokeWidth="1.9"
            strokeLinecap="round"
          />
          <circle cx="10.2" cy="8.2" r="1.35" fill="#09090b" />
          <rect x="5" y="19.2" width="14" height="2.4" rx="1.1" fill="#a78bfa" />
        </svg>
      );

    case ORIGIN.BULLX:
      // Bright emerald-teal upward-sweeping bull horns crowning a crisp bold X
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <path
            d="M3.2 3.8C3.8 8.2 7.2 10.6 12 10.6C16.8 10.6 20.2 8.2 20.8 3.8"
            stroke="#5eead4"
            strokeWidth="2.9"
            strokeLinecap="round"
          />
          <path
            d="M6.6 12.8L17.4 20.6M17.4 12.8L6.6 20.6"
            stroke="#2dd4bf"
            strokeWidth="2.9"
            strokeLinecap="round"
          />
        </svg>
      );

    case ORIGIN.BLOOM:
      // Vibrant hot-pink/magenta 4-petal bloom with crisp white core
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <circle cx="12" cy="6.4" r="4.2" fill="#f472b6" />
          <circle cx="12" cy="17.6" r="4.2" fill="#ec4899" />
          <circle cx="6.4" cy="12" r="4.2" fill="#f472b6" />
          <circle cx="17.6" cy="12" r="4.2" fill="#ec4899" />
          <circle cx="12" cy="12" r="3.1" fill="#ffffff" stroke="#be185d" strokeWidth="1.2" />
        </svg>
      );

    case ORIGIN.PADRE:
      // Unmistakable warm-gold Padre faceted shield crest with bold ivory P monogram
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <path
            d="M6.6 2.4H17.4L21 6V14.4L12 21.6L3 14.4V6L6.6 2.4Z"
            fill="#1c1607"
            stroke="#fbbf24"
            strokeWidth="2.1"
            strokeLinejoin="round"
          />
          <path
            d="M9 16.4V6.4H13.3C15.05 6.4 16.2 7.5 16.2 9.1C16.2 10.7 15.05 11.8 13.3 11.8H9"
            stroke="#fef9c3"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case ORIGIN.BONKBOT:
      // Vivid orange BONKbot medallion with thick crisp white B monogram
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="9.4" fill="#f97316" stroke="#fdba74" strokeWidth="1.1" />
          <path
            d="M8.6 6.8V17.2H13.6C15.4 17.2 16.6 16.1 16.6 14.5C16.6 13.1 15.6 12.2 14.2 11.9C15.3 11.5 16.1 10.6 16.1 9.4C16.1 7.9 14.9 6.8 13.1 6.8H8.6Z"
            stroke="#fff7ed"
            strokeWidth="2.3"
            strokeLinejoin="round"
          />
          <path d="M8.6 12H13.8" stroke="#fff7ed" strokeWidth="2.1" strokeLinecap="round" />
        </svg>
      );

    case ORIGIN.MAESTRO:
      // Electric sky-blue sharp M emblem with bright lower conductor diamond
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <path
            d="M3.6 19.2V5.2L12 13.4L20.4 5.2V19.2"
            stroke="#38bdf8"
            strokeWidth="3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d="M12 16.8L13.8 19.2H10.2L12 16.8Z" fill="#bae6fd" />
        </svg>
      );

    case ORIGIN.NOVA:
      // Vivid electric-purple 4-point supernova star with bright white core
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <path
            d="M12 1.8L15 8.8L22.2 12L15 15.2L12 22.2L9 15.2L1.8 12L9 8.8L12 1.8Z"
            fill="#c084fc"
            stroke="#e9d5ff"
            strokeWidth="0.9"
            strokeLinejoin="round"
          />
          <circle cx="12" cy="12" r="2.6" fill="#ffffff" />
        </svg>
      );

    case ORIGIN.BANANA:
      // Bright yellow banana crescent with warm stem tip and specular curve
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <path
            d="M17.4 4.2C18.8 10.6 14.4 16.6 5.4 18.2C8.2 21.1 14.2 21.2 18.1 17.4C21.6 13.9 21.6 7.8 17.4 4.2Z"
            fill="#facc15"
          />
          <path d="M17.2 4.2L18.8 2.4" stroke="#d97706" strokeWidth="2.4" strokeLinecap="round" />
          <path
            d="M17.4 9.6C16.8 13.4 14.2 16.2 10.4 17.5"
            stroke="#fef9c3"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      );

    case ORIGIN.PEPEBOOST:
      // High-voltage emerald turbo lightning bolt with crisp lime edge
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <path
            d="M14.2 2L4.6 13.4H11.4L9.8 22L19.4 10.6H12.6L14.2 2Z"
            fill="#22c55e"
            stroke="#86efac"
            strokeWidth="1.2"
            strokeLinejoin="round"
          />
        </svg>
      );

    case ORIGIN.MEVX:
      // Futuristic dual-blade neon-cyan razor X with crisp white flash diamond center
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <path d="M4.2 4.2L19.8 19.8" stroke="#22d3ee" strokeWidth="3.2" strokeLinecap="round" />
          <path d="M19.8 4.2L4.2 19.8" stroke="#67e8f9" strokeWidth="3.2" strokeLinecap="round" />
          <path
            d="M12 9.4L14.6 12L12 14.6L9.4 12L12 9.4Z"
            fill="#ffffff"
            stroke="#09090b"
            strokeWidth="1.2"
          />
        </svg>
      );

    case ORIGIN.PHANTOM:
      // Iconic Phantom lavender ghost silhouette with bold dark vertical oval eyes
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <path
            d="M12 2.6C6.9 2.6 3.6 6.4 3.6 11.8V19.8L7.4 17.3L10.2 19.8L12 18L13.8 19.8L16.6 17.3L20.4 19.8V11.8C20.4 6.4 17.1 2.6 12 2.6Z"
            fill="#ab9ff2"
          />
          <ellipse cx="10.2" cy="11.2" rx="1.5" ry="2.2" fill="#09090b" />
          <ellipse cx="15.2" cy="11.2" rx="1.5" ry="2.2" fill="#09090b" />
        </svg>
      );

    case ORIGIN.OKX:
      // Iconic bright ice-white 5-square OKX checkerboard grid
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <rect x="3.2" y="3.2" width="5.8" height="5.8" rx="1.1" fill="#f8fafc" />
          <rect x="15" y="3.2" width="5.8" height="5.8" rx="1.1" fill="#f8fafc" />
          <rect x="9.1" y="9.1" width="5.8" height="5.8" rx="1.1" fill="#f8fafc" />
          <rect x="3.2" y="15" width="5.8" height="5.8" rx="1.1" fill="#f8fafc" />
          <rect x="15" y="15" width="5.8" height="5.8" rx="1.1" fill="#f8fafc" />
        </svg>
      );

    case ORIGIN.JUPITER:
      // Signature tri-tone lime-to-mint-to-cyan Jupiter planetary orbital stripes
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <path
            d="M5.6 7.8C9 4.6 14.6 3.6 19.2 5.4"
            stroke="#a3e635"
            strokeWidth="2.8"
            strokeLinecap="round"
          />
          <path
            d="M3.4 13C7.4 9.6 13.8 8.4 20.6 10.4"
            stroke="#34d399"
            strokeWidth="3"
            strokeLinecap="round"
          />
          <path
            d="M5.2 18.2C9 15.4 14.4 14.6 19.4 16"
            stroke="#22d3ee"
            strokeWidth="2.7"
            strokeLinecap="round"
          />
        </svg>
      );

    case ORIGIN.DFLOW:
      // Crisp sky-blue D-flow channel with inner bright directional stream bar
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <path
            d="M4.2 5.4H13.4C17.4 5.4 20.2 8.2 20.2 12C20.2 15.8 17.4 18.6 13.4 18.6H4.2"
            stroke="#38bdf8"
            strokeWidth="2.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d="M4.2 12H14.6" stroke="#bae6fd" strokeWidth="2.7" strokeLinecap="round" />
        </svg>
      );

    case ORIGIN.CUSTOM_BOT:
      // Cool steel-silver / cyan Robot Head (antenna + ear bolts + dark visor + glowing cyan-white eyes)
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={svgClass(className)}
          aria-hidden="true"
        >
          <circle cx="12" cy="3.2" r="1.7" fill="#38bdf8" />
          <path d="M12 4.9V7.2" stroke="#cbd5e1" strokeWidth="2.1" strokeLinecap="round" />
          <rect x="1.8" y="11.2" width="2.2" height="5.2" rx="1.1" fill="#94a3b8" />
          <rect x="20" y="11.2" width="2.2" height="5.2" rx="1.1" fill="#94a3b8" />
          <rect
            x="4"
            y="7.2"
            width="16"
            height="13.4"
            rx="3.8"
            fill="#17202e"
            stroke="#cbd5e1"
            strokeWidth="2"
          />
          <rect x="6.2" y="10.2" width="11.6" height="5.6" rx="2.4" fill="#090d14" />
          <circle cx="9.2" cy="13" r="1.8" fill="#38bdf8" />
          <circle cx="14.8" cy="13" r="1.8" fill="#38bdf8" />
          <circle cx="9.2" cy="13" r="0.75" fill="#e2e8f0" />
          <circle cx="14.8" cy="13" r="0.75" fill="#e2e8f0" />
          <path d="M9.4 17.8H14.6" stroke="#94a3b8" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );

    default:
      return null;
  }
}

/**
 * Dedicated, unmistakable Anti-Masking / Spoof-Caught Venetian masquerade domino mask mark.
 * Vivid amber-gold mask with crisp dark knockout contour, brow glints, obsidian eye cutouts,
 * and hot crimson alert pupils staring through the disguise.
 */
export function SpoofMaskMark({
  size = 15,
  animate = false,
  className = "",
}: {
  size?: number;
  animate?: boolean;
  className?: string;
}): React.JSX.Element {
  const goldGradId = useSvgId("spoof-mask-gold");

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={svgClass(className)}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={goldGradId} x1="12" y1="4.5" x2="12" y2="19.5" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#fde047" />
          <stop offset="52%" stopColor="#fbbf24" />
          <stop offset="100%" stopColor="#f59e0b" />
        </linearGradient>
      </defs>
      <path
        d="M12 7.2C14.7 4.7 18.9 4.5 22.6 6.1C22.8 11.7 21 16.9 17.1 18.2C14.9 18.9 13.4 17.4 12 15.6C10.6 17.4 9.1 18.9 6.9 18.2C3 16.9 1.2 11.7 1.4 6.1C5.1 4.5 9.3 4.7 12 7.2Z"
        fill={`url(#${goldGradId})`}
        stroke="#09090b"
        strokeWidth="1.6"
        strokeLinejoin="round"
        paintOrder="stroke"
      />
      <path
        d="M3.8 7.3C6.1 6.3 8.8 6.6 10.6 7.9"
        stroke="#fef08a"
        strokeWidth="1.25"
        strokeLinecap="round"
      />
      <path
        d="M20.2 7.3C17.9 6.3 15.2 6.6 13.4 7.9"
        stroke="#fef08a"
        strokeWidth="1.25"
        strokeLinecap="round"
      />
      <path
        d="M3.9 10C6.1 9 9 10 10.6 12.1C9 14.5 6 14.7 4.1 12.5C3.5 11.8 3.4 10.5 3.9 10Z"
        fill="#09090b"
      />
      <path
        d="M20.1 10C17.9 9 15 10 13.4 12.1C15 14.5 18 14.7 19.9 12.5C20.5 11.8 20.6 10.5 20.1 10Z"
        fill="#09090b"
      />
      <g className={animate ? "animate-mask-pupil motion-reduce:animate-none" : undefined}>
        <circle cx="7.4" cy="11.9" r="1.75" fill="#ff2d46" />
        <circle cx="16.6" cy="11.9" r="1.75" fill="#ff2d46" />
        <circle cx="7.9" cy="11.35" r="0.55" fill="#ffe4e8" />
        <circle cx="17.1" cy="11.35" r="0.55" fill="#ffe4e8" />
      </g>
    </svg>
  );
}

/** Backward-compatible wrapper delegating directly to the dedicated SpoofMaskMark. */
export function MaskCaughtGlyph({
  size = 15,
  animate = false,
  className = "",
}: {
  size?: number;
  animate?: boolean;
  className?: string;
}): React.JSX.Element {
  return <SpoofMaskMark size={size} animate={animate} className={className} />;
}

/** Renders the spoofed decoy terminal's logo dimmed underneath a crisp amber diagonal slash with dark knockout. */
export function SpoofedTerminalMark({
  decoyCode,
  size = 15,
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
      <span className="inline-flex opacity-65">
        <TerminalGlyph code={decoyCode} size={size} />
      </span>
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="pointer-events-none absolute inset-0"
      >
        <path d="M3.2 20.8L20.8 3.2" stroke="#09090b" strokeWidth="5.2" strokeLinecap="round" />
        <path d="M3.2 20.8L20.8 3.2" stroke="#fbbf24" strokeWidth="2.8" strokeLinecap="round" />
      </svg>
    </span>
  );
}

interface AnchorRect {
  left: number;
  top: number;
  bottom: number;
  width: number;
}

const TOOLTIP_GAP = 7;
const TOOLTIP_PAD = 10;

function OriginPortalTooltip({
  anchor,
  desc,
}: {
  anchor: AnchorRect;
  desc: TradeOriginDescription;
}): React.JSX.Element | null {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; ready: boolean }>({
    left: anchor.left,
    top: anchor.top - 56,
    ready: false,
  });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const centeredLeft = anchor.left + anchor.width / 2 - rect.width / 2;
    const left = Math.max(TOOLTIP_PAD, Math.min(centeredLeft, vw - rect.width - TOOLTIP_PAD));

    const aboveTop = anchor.top - rect.height - TOOLTIP_GAP;
    const belowTop = anchor.bottom + TOOLTIP_GAP;
    const rawTop = aboveTop >= TOOLTIP_PAD ? aboveTop : belowTop;
    const top = Math.max(TOOLTIP_PAD, Math.min(rawTop, vh - rect.height - TOOLTIP_PAD));

    setPos({ left, top, ready: true });
  }, [anchor]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={ref}
      role="tooltip"
      style={{
        left: pos.left,
        top: pos.top,
        opacity: pos.ready ? 1 : 0,
      }}
      className="pointer-events-none fixed z-[90] max-w-[290px] rounded-[9px] border border-white/15 bg-[#101014] px-2.5 py-2 text-left shadow-[0_12px_32px_rgba(0,0,0,0.75)]"
    >
      {desc.isMasked ? (
        <>
          <div className="flex items-center gap-1.5">
            <SpoofMaskMark size={18} animate />
            <span className="text-[11px] font-bold tracking-[0.04em] text-[#fbbf24]">
              MASKING CAUGHT
            </span>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11.5px] leading-tight">
            <span className="inline-flex items-center gap-1">
              <TerminalGlyph code={desc.real.code} masked size={15} />
              <span className="text-white/55">Real:</span>
              <span className="font-semibold" style={{ color: desc.real.color }}>
                {desc.real.name}
              </span>
            </span>
            {desc.masked && (
              <>
                <span aria-hidden="true" className="text-white/35">
                  →
                </span>
                <span className="inline-flex items-center gap-1">
                  <SpoofedTerminalMark decoyCode={desc.masked.code} size={15} />
                  <span className="text-white/55">Faking:</span>
                  <span className="font-semibold text-[#fbbf24]">{desc.masked.name}</span>
                </span>
              </>
            )}
          </div>
          <p className="mt-1 text-[11px] leading-snug text-white/70">{desc.proof}</p>
        </>
      ) : (
        <>
          <div className="flex items-center gap-1.5">
            <TerminalGlyph code={desc.real.code} size={18} />
            <span className="text-[12.5px] font-bold leading-tight" style={{ color: desc.real.color }}>
              {desc.real.name}
            </span>
          </div>
          <p className="mt-1 text-[11px] leading-snug text-white/70">{desc.proof}</p>
        </>
      )}
    </div>,
    document.body,
  );
}

/**
 * Inline terminal attribution & anti-masking mark rendered beside trader wallets across Blood Client.
 * Always renders the verified real terminal brand mark; whenever masking/spoofing is caught, always
 * pairs it with the unmistakable SpoofMaskMark (and optionally the slashed decoy logo).
 */
export function TerminalOriginMark({
  origin,
  masked,
  maskKind,
  size = 15,
  showSpoofGlyph = false,
  showDecoyLogo = false,
  showLabel = false,
  disableTooltip = false,
  className = "",
}: {
  origin?: number | null;
  masked?: number | null;
  maskKind?: number | null;
  size?: number;
  showSpoofGlyph?: boolean;
  showDecoyLogo?: boolean;
  showLabel?: boolean;
  disableTooltip?: boolean;
  className?: string;
}): React.JSX.Element | null {
  // Retained for backward compatibility; SpoofMaskMark is always rendered when masking is caught.
  void showSpoofGlyph;

  const triggerRef = useRef<HTMLSpanElement>(null);
  const [anchor, setAnchor] = useState<AnchorRect | null>(null);

  const openTooltip = useCallback(() => {
    if (disableTooltip) return;
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return;
    setAnchor({
      left: rect.left,
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
    });
  }, [disableTooltip]);

  const closeTooltip = useCallback(() => {
    setAnchor(null);
  }, []);

  const activeAnchor = disableTooltip ? null : anchor;

  useEffect(() => {
    if (!activeAnchor) return;
    const dismiss = () => setAnchor(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAnchor(null);
    };
    window.addEventListener("scroll", dismiss, { capture: true, passive: true });
    window.addEventListener("resize", dismiss, { passive: true });
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [activeAnchor]);

  const desc = describeTradeOrigin(origin, masked, maskKind);
  if (!desc) return null;

  const maskSize = Math.max(size, 15);

  return (
    <span
      ref={triggerRef}
      aria-label={desc.summary}
      tabIndex={disableTooltip ? undefined : 0}
      onPointerEnter={
        disableTooltip
          ? undefined
          : (e) => {
              if (e.pointerType !== "touch") openTooltip();
            }
      }
      onPointerLeave={disableTooltip ? undefined : closeTooltip}
      onFocus={
        disableTooltip
          ? undefined
          : (e) => {
              if (e.currentTarget.matches(":focus-visible")) openTooltip();
            }
      }
      onBlur={disableTooltip ? undefined : closeTooltip}
      className={`relative inline-flex shrink-0 items-center gap-1 rounded-[4px] focus-visible:outline-1 focus-visible:outline-white/40 ${className}`}
    >
      <TerminalGlyph code={desc.real.code as TradeOriginCode} masked={desc.isMasked} size={size} />
      {showLabel && (
        <span
          className="truncate text-[11px] font-medium leading-none tracking-[-0.01em]"
          style={{ color: desc.real.color }}
        >
          {desc.real.shortName}
        </span>
      )}
      {desc.isMasked && <SpoofMaskMark size={maskSize} animate />}
      {desc.isMasked && showDecoyLogo && desc.masked && (
        <SpoofedTerminalMark decoyCode={desc.masked.code} size={size} />
      )}
      {activeAnchor && <OriginPortalTooltip anchor={activeAnchor} desc={desc} />}
    </span>
  );
}
