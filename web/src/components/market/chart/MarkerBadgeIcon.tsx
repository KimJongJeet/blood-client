import type React from "react";
import { type BubbleMarkRole, getMarkerStyle, type MarkerVisualStyle } from "./marker-glyphs";

function svgClass(className?: string): string {
  return className ? `inline-block shrink-0 ${className}` : "inline-block shrink-0";
}

function RoleGlyph({ role, style }: { role: BubbleMarkRole; style: MarkerVisualStyle }) {
  switch (role) {
    case "bundler":
      return (
        <>
          <polygon points="12,3 20.8,7.9 12,12.8 3.2,7.9" fill={style.iconPrimary} />
          <path
            d="M3.5 12.6L12 17.3L20.5 12.6"
            stroke={style.iconSecondary}
            strokeWidth="2.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M3.5 16.9L12 21.6L20.5 16.9"
            stroke={style.iconShade}
            strokeWidth="2.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );

    case "dev":
      return (
        <>
          <path
            d="M6.2 14.6V12.6C3.6 12.3 2.4 10.4 2.9 8.2C3.4 6.2 5.2 5.2 7.2 5.7C8 3.4 9.8 2.3 12 2.3C14.2 2.3 16 3.4 16.8 5.7C18.8 5.2 20.6 6.2 21.1 8.2C21.6 10.4 20.4 12.3 17.8 12.6V14.6H6.2Z"
            fill={style.iconPrimary}
          />
          <rect x="6.3" y="17" width="11.4" height="4" rx="1.2" fill={style.iconSecondary} />
        </>
      );

    case "sniper":
      return (
        <>
          <circle cx="12" cy="12" r="6.8" stroke={style.iconPrimary} strokeWidth="2.4" />
          <path
            d="M12 2V6.4M12 17.6V22M2 12H6.4M17.6 12H22"
            stroke={style.iconPrimary}
            strokeWidth="2.4"
            strokeLinecap="round"
          />
          <circle cx="12" cy="12" r="2.4" fill={style.iconPrimary} />
        </>
      );

    case "whale":
      return (
        <>
          <path
            d="M2.1 14.3C2.1 9.2 5.4 6.6 10.1 6.6C13.5 6.6 15.6 8.7 16.6 11.7C17.6 10.4 18.2 8.8 18.3 6.8C19.9 7.8 20.5 9.5 19.6 11.4C21.1 11 22.2 11.9 22.5 13.3C21 14.3 19.4 14.5 18.2 13.8C17 16.8 14.1 18.4 9.8 18.4C5.2 18.4 2.1 17 2.1 14.3Z"
            fill={style.iconPrimary}
          />
          <circle cx="6.9" cy="12.4" r="1.75" fill={style.fill} />
        </>
      );

    case "mine":
      return (
        <>
          <circle cx="12" cy="7.9" r="3.85" fill={style.iconPrimary} />
          <path
            d="M4.9 19C4.9 14.8 7.9 13.1 12 13.1C16.1 13.1 19.1 14.8 19.1 19C19.1 19.9 18.4 20.5 17.5 20.5H6.5C5.6 20.5 4.9 19.9 4.9 19Z"
            fill={style.iconPrimary}
          />
        </>
      );
  }
}

/**
 * Circular SVG medallion matching the Canvas2D chart trade markers pixel-for-pixel:
 * green = Buy, red = Sell, centered role glyph inside a crisp ringed medallion.
 */
export function MarkerBadgeIcon({
  role,
  buy = true,
  size = 18,
  className = "",
}: {
  role: BubbleMarkRole;
  buy?: boolean;
  size?: number;
  className?: string;
}): React.JSX.Element {
  const style = getMarkerStyle(role, buy);
  const hasOuterRing = Boolean(style.outerAccentRing);
  const fillRadius = hasOuterRing ? 10.1 : 10.6;
  const ringRadius = fillRadius - 0.675;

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
      {style.outerAccentRing && (
        <circle cx={12} cy={12} r={11.35} stroke={style.outerAccentRing} strokeWidth={1.05} />
      )}
      <circle cx={12} cy={12} r={fillRadius} fill={style.fill} />
      <circle cx={12} cy={12} r={ringRadius} stroke={style.ring} strokeWidth={1.35} />
      <g transform="translate(12 12) scale(0.64) translate(-12 -12)">
        <RoleGlyph role={role} style={style} />
      </g>
    </svg>
  );
}

/** Standalone role glyph using the chart marker palette (without the circular medallion). */
export function MarkerGlyphSvg({
  role,
  buy = true,
  size = 14,
  className = "",
}: {
  role: BubbleMarkRole;
  buy?: boolean;
  size?: number;
  className?: string;
}): React.JSX.Element {
  const style = getMarkerStyle(role, buy);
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
      <RoleGlyph role={role} style={style} />
    </svg>
  );
}
