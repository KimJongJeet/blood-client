import type React from "react";
import { useId } from "react";
import {
  avatarRingClass,
  resolveVenueMeta,
  shouldShowCornerBadge,
  type VenueId,
  type VenueMeta,
} from "@/lib/venue-meta";

export { avatarRingClass, resolveVenueMeta };
export type { VenueId, VenueMeta };

function useSvgId(prefix: string): string {
  const raw = useId();
  return `${prefix}-${raw.replace(/[^a-zA-Z0-9_-]/g, "")}`;
}

function svgClass(className?: string): string {
  return className ? `inline-block shrink-0 ${className}` : "inline-block shrink-0";
}

function a11yProps(label?: string): React.SVGProps<SVGSVGElement> {
  if (label) {
    return { role: "img", "aria-label": label };
  }
  return { "aria-hidden": "true" };
}

/** Authentic Solana three-bar parallelogram logomark, crisp from 11px to 24px+. */
export function SolMark({
  size = 16,
  monochrome = false,
  className = "",
  label,
}: {
  size?: number;
  monochrome?: boolean;
  className?: string;
  label?: string;
}): React.JSX.Element {
  const gradId = useSvgId("sol-grad");
  const fill = monochrome ? "currentColor" : `url(#${gradId})`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={svgClass(className)}
      {...a11yProps(label)}
    >
      {!monochrome && (
        <defs>
          <linearGradient id={gradId} x1="3" y1="20" x2="21" y2="4" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#9945FF" />
            <stop offset="100%" stopColor="#14F195" />
          </linearGradient>
        </defs>
      )}
      <path
        d="M6 4.4H21.3Q21.8 4.4 21.46 4.77L18.84 7.63Q18.5 8 18 8H2.7Q2.2 8 2.54 7.63L5.16 4.77Q5.5 4.4 6 4.4Z"
        fill={fill}
      />
      <path
        d="M2.7 10.2H18Q18.5 10.2 18.84 10.57L21.46 13.43Q21.8 13.8 21.3 13.8H6Q5.5 13.8 5.16 13.43L2.54 10.57Q2.2 10.2 2.7 10.2Z"
        fill={fill}
      />
      <path
        d="M6 16H21.3Q21.8 16 21.46 16.37L18.84 19.23Q18.5 19.6 18 19.6H2.7Q2.2 19.6 2.54 19.23L5.16 16.37Q5.5 16 6 16Z"
        fill={fill}
      />
    </svg>
  );
}

/** Authentic USDC circle mark with twin outer arcs and vector dollar glyph. */
export function UsdcMark({
  size = 16,
  className = "",
  label,
}: {
  size?: number;
  className?: string;
  label?: string;
}): React.JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={svgClass(className)}
      {...a11yProps(label)}
    >
      <circle cx="12" cy="12" r="11" fill="#2775CA" />
      <path
        d="M8.2 5.9A7.2 7.2 0 0 0 8.2 18.1"
        stroke="#FFFFFF"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
      <path
        d="M15.8 5.9A7.2 7.2 0 0 1 15.8 18.1"
        stroke="#FFFFFF"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
      <path
        d="M12 6.2V17.8"
        stroke="#FFFFFF"
        strokeWidth="1.65"
        strokeLinecap="round"
      />
      <path
        d="M14.35 9.65C14.05 8.55 13.1 8 12 8C10.65 8 9.65 8.75 9.65 9.85C9.65 11.05 10.6 11.55 12.1 11.95C13.6 12.35 14.55 12.95 14.55 14.15C14.55 15.35 13.45 16.05 12 16.05C10.75 16.05 9.75 15.45 9.45 14.3"
        stroke="#FFFFFF"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function PumpPillMark({
  size,
  graduated,
  className,
  label,
}: {
  size: number;
  graduated: boolean;
  className: string;
  label?: string;
}): React.JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={svgClass(className)}
      {...a11yProps(label)}
    >
      <g transform="rotate(45 12 12)">
        {graduated ? (
          <>
            <rect
              x="1.5"
              y="6.1"
              width="21"
              height="11.8"
              rx="5.9"
              stroke="#E8BE59"
              strokeWidth="1.25"
            />
            <path d="M12 7.1H7.5A4.9 4.9 0 0 0 7.5 16.9H12Z" fill="#F5B942" />
            <path d="M12 7.1H16.5A4.9 4.9 0 0 1 16.5 16.9H12Z" fill="#FFF7DF" />
            <line x1="6.4" y1="9.7" x2="9.7" y2="9.7" stroke="#FFFBEB" strokeOpacity="0.85" strokeWidth="1.35" strokeLinecap="round" />
            <line x1="12" y1="7.1" x2="12" y2="16.9" stroke="#4A3204" strokeWidth="1.5" />
            <rect
              x="2.6"
              y="7.1"
              width="18.8"
              height="9.8"
              rx="4.9"
              stroke="#4A3204"
              strokeWidth="1.5"
            />
          </>
        ) : (
          <>
            <path d="M12 6.4H7A5.6 5.6 0 0 0 7 17.6H12Z" fill="#34D399" />
            <path d="M12 6.4H17A5.6 5.6 0 0 1 17 17.6H12Z" fill="#FFFFFF" />
            <line x1="5.7" y1="9.3" x2="9.5" y2="9.3" stroke="#FFFFFF" strokeOpacity="0.78" strokeWidth="1.45" strokeLinecap="round" />
            <line x1="12" y1="6.4" x2="12" y2="17.6" stroke="#0B2819" strokeWidth="1.55" />
            <rect
              x="1.4"
              y="6.4"
              width="21.2"
              height="11.2"
              rx="5.6"
              stroke="#0B2819"
              strokeWidth="1.6"
            />
          </>
        )}
      </g>
      {graduated && (
        <path
          d="M19.4 1.6L20.2 3.8L22.4 4.6L20.2 5.4L19.4 7.6L18.6 5.4L16.4 4.6L18.6 3.8Z"
          fill="#F3CD6A"
        />
      )}
    </svg>
  );
}

function RaydiumMark({
  size,
  className,
  label,
}: {
  size: number;
  className: string;
  label?: string;
}): React.JSX.Element {
  const gradId = useSvgId("ray-grad");
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={svgClass(className)}
      {...a11yProps(label)}
    >
      <defs>
        <linearGradient id={gradId} x1="3" y1="21" x2="21" y2="3" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#6C5CE7" />
          <stop offset="100%" stopColor="#38BDF8" />
        </linearGradient>
      </defs>
      <path
        d="M20.8 10.6V17.1L12 22.2L3.2 17.1V6.9L12 1.8L20.8 6.9V8.2"
        stroke={`url(#${gradId})`}
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M8.1 16.6V7.5H13.1C14.9 7.5 16.1 8.5 16.1 10.1C16.1 11.4 15.3 12.4 14 12.7L16.4 16.6H14.1L11.9 13H10.1V16.6H8.1ZM10.1 11.3H12.8C13.6 11.3 14.1 10.9 14.1 10.1C14.1 9.4 13.6 9 12.8 9H10.1V11.3Z"
        fill={`url(#${gradId})`}
      />
    </svg>
  );
}

function LaunchLabMark({
  size,
  className,
  label,
}: {
  size: number;
  className: string;
  label?: string;
}): React.JSX.Element {
  const gradId = useSvgId("ll-grad");
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={svgClass(className)}
      {...a11yProps(label)}
    >
      <defs>
        <linearGradient id={gradId} x1="3" y1="21" x2="21" y2="3" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#8B5CF6" />
          <stop offset="100%" stopColor="#22D3EE" />
        </linearGradient>
      </defs>
      <path
        d="M12 2L20.6 7V17L12 22L3.4 17V7Z"
        stroke={`url(#${gradId})`}
        strokeWidth="1.85"
        strokeLinejoin="round"
      />
      <path
        d="M7.4 12.9L12 7.2L16.6 12.9H13.9L12 10.4L10.1 12.9H7.4Z"
        fill={`url(#${gradId})`}
      />
      <path d="M9 16.6L12 13.1L15 16.6H9Z" fill={`url(#${gradId})`} />
    </svg>
  );
}

function MeteoraMark({
  size,
  isDbc,
  className,
  label,
}: {
  size: number;
  isDbc: boolean;
  className: string;
  label?: string;
}): React.JSX.Element {
  const gradId = useSvgId("met-grad");
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={svgClass(className)}
      {...a11yProps(label)}
    >
      <defs>
        <linearGradient id={gradId} x1="3" y1="21" x2="21" y2="3" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#EF4444" />
          <stop offset="100%" stopColor="#FF7A45" />
        </linearGradient>
      </defs>
      <path
        d="M5.2 10.6C7.8 6.6 12.6 4.1 19.2 3.4"
        stroke={`url(#${gradId})`}
        strokeWidth="2.6"
        strokeLinecap="round"
      />
      <path
        d="M13.2 18.8C16.8 16.2 19.4 12.4 20.6 7.4"
        stroke={`url(#${gradId})`}
        strokeWidth="2.6"
        strokeLinecap="round"
      />
      <path
        d="M10.4 13.6L16.4 7.6"
        stroke={`url(#${gradId})`}
        strokeWidth="2.3"
        strokeLinecap="round"
      />
      <circle cx="7.2" cy="16.8" r="3.6" fill={`url(#${gradId})`} />
      {isDbc && <circle cx="7.2" cy="16.8" r="1.35" fill="#FBBF24" />}
    </svg>
  );
}

function BonkMark({
  size,
  className,
  label,
}: {
  size: number;
  className: string;
  label?: string;
}): React.JSX.Element {
  const gradId = useSvgId("bonk-grad");
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={svgClass(className)}
      {...a11yProps(label)}
    >
      <defs>
        <linearGradient id={gradId} x1="4" y1="21" x2="20" y2="3" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F97316" />
          <stop offset="100%" stopColor="#FBBF24" />
        </linearGradient>
      </defs>
      <path
        d="M5.2 4.2L9.4 7.3C10.2 7 11.1 6.8 12 6.8C12.9 6.8 13.8 7 14.6 7.3L18.8 4.2C19.5 3.7 20.5 4.2 20.4 5.1L19.9 10.6C20.6 11.7 21 13 21 14.3C21 18.2 17 21.2 12 21.2C7 21.2 3 18.2 3 14.3C3 13 3.4 11.7 4.1 10.6L3.6 5.1C3.5 4.2 4.5 3.7 5.2 4.2Z"
        fill={`url(#${gradId})`}
      />
      <path
        d="M6.6 15.2C7.4 13.6 9.5 13.2 12 14.4C14.5 13.2 16.6 13.6 17.4 15.2C16.8 17.8 14.6 19.4 12 19.4C9.4 19.4 7.2 17.8 6.6 15.2Z"
        fill="#FFF7ED"
      />
      <path d="M10.5 14.9H13.5L12 16.8Z" fill="#1C1108" />
      <circle cx="8.7" cy="11.9" r="1.25" fill="#1C1108" />
      <circle cx="15.3" cy="11.9" r="1.25" fill="#1C1108" />
    </svg>
  );
}

function BagsMark({
  size,
  className,
  label,
}: {
  size: number;
  className: string;
  label?: string;
}): React.JSX.Element {
  const gradId = useSvgId("bags-grad");
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={svgClass(className)}
      {...a11yProps(label)}
    >
      <defs>
        <linearGradient id={gradId} x1="12" y1="7" x2="12" y2="21.5" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4ADE80" />
          <stop offset="100%" stopColor="#16A34A" />
        </linearGradient>
      </defs>
      <path
        d="M8.5 7.6V6.4C8.5 4.5 10.1 3 12 3C13.9 3 15.5 4.5 15.5 6.4V7.6"
        stroke="#4ADE80"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <path
        d="M6.2 7.8H17.8C19.1 7.8 20.1 8.8 20.2 10.1L21 18.2C21.2 19.9 19.8 21.4 18.1 21.4H5.9C4.2 21.4 2.8 19.9 3 18.2L3.8 10.1C3.9 8.8 4.9 7.8 6.2 7.8Z"
        fill={`url(#${gradId})`}
      />
      <path
        d="M5.2 11.4C7.7 13.2 16.3 13.2 18.8 11.4"
        stroke="#052E16"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <rect x="10.4" y="10.9" width="3.2" height="3.2" rx="0.9" fill="#052E16" />
    </svg>
  );
}

function MoonshotMark({
  size,
  className,
  label,
}: {
  size: number;
  className: string;
  label?: string;
}): React.JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={svgClass(className)}
      {...a11yProps(label)}
    >
      <path
        d="M14.2 3.2C8.9 2.7 4.1 6.7 3.7 12.1C3.3 17.5 7.4 21.9 12.8 22.1C16.4 22.2 19.6 20.3 21.2 17.4C19.9 17.8 18.5 17.9 17.1 17.6C12.7 16.8 9.8 12.6 10.6 8.2C11 6.1 12.3 4.3 14.2 3.2Z"
        fill="#E2E8F0"
      />
      <path
        d="M17.6 3.4L18.7 6.1L21.4 7.2L18.7 8.3L17.6 11L16.5 8.3L13.8 7.2L16.5 6.1Z"
        fill="#FACC15"
      />
    </svg>
  );
}

function OrcaMark({
  size,
  className,
  label,
}: {
  size: number;
  className: string;
  label?: string;
}): React.JSX.Element {
  const gradId = useSvgId("orca-grad");
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={svgClass(className)}
      {...a11yProps(label)}
    >
      <defs>
        <linearGradient id={gradId} x1="4" y1="20" x2="20" y2="4" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#14B8A6" />
          <stop offset="100%" stopColor="#5EEAD4" />
        </linearGradient>
      </defs>
      <path
        d="M4.2 15.8C3.2 11.6 5.2 6.8 9.2 4.6C13.6 2.2 19.2 4.1 20.7 8.9C21.6 11.8 20.7 15.2 18.6 17.4C16.2 19.9 12.4 20.8 9 19.7C11.9 19.4 14.5 17.6 15.3 14.8C16.1 12 14.7 9.1 12 8.4C9.5 7.8 7.1 9.4 6.6 11.9C6.3 13.4 6.8 14.9 7.8 15.9C6.5 16.2 5.2 16.2 4.2 15.8Z"
        fill={`url(#${gradId})`}
      />
      <path
        d="M10.2 6.2C13.4 5.2 17 6.8 18.1 10.1"
        stroke="#F0FDFA"
        strokeOpacity="0.85"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function BloodMark({
  size,
  className,
  label,
}: {
  size: number;
  className: string;
  label?: string;
}): React.JSX.Element {
  const gradId = useSvgId("blood-grad");
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={svgClass(className)}
      {...a11yProps(label)}
    >
      <defs>
        <linearGradient id={gradId} x1="12" y1="2.2" x2="12" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#E02433" />
          <stop offset="100%" stopColor="#B91624" />
        </linearGradient>
      </defs>
      <path
        d="M12 2.2C12 2.2 5.2 10.2 5.2 15.2C5.2 19.1 8.2 22 12 22C15.8 22 18.8 19.1 18.8 15.2C18.8 10.2 12 2.2 12 2.2Z"
        fill={`url(#${gradId})`}
      />
      <path
        d="M8.8 14.4C8.8 12.9 9.5 11.5 10.5 10.3"
        stroke="#FF6B76"
        strokeWidth="1.75"
        strokeLinecap="square"
      />
      <rect x="8.1" y="15.8" width="1.7" height="1.7" rx="0.2" fill="#FF6B76" />
    </svg>
  );
}

/** Renders the crisp vector mark for a resolved Solana DEX or launchpad protocol. */
export function VenueMark({
  venue,
  launchpad,
  bonded,
  size = 16,
  className = "",
  label,
}: {
  venue?: string | null;
  launchpad?: string | null;
  bonded?: number | null;
  size?: number;
  className?: string;
  label?: string;
}): React.JSX.Element {
  const meta = resolveVenueMeta(venue, launchpad, bonded);

  switch (meta.id) {
    case "pump":
      return <PumpPillMark size={size} graduated={false} className={className} label={label} />;
    case "pumpswap":
      return <PumpPillMark size={size} graduated className={className} label={label} />;
    case "raydium":
      return <RaydiumMark size={size} className={className} label={label} />;
    case "launchlab":
      return <LaunchLabMark size={size} className={className} label={label} />;
    case "meteora":
      return <MeteoraMark size={size} isDbc={false} className={className} label={label} />;
    case "dbc":
      return <MeteoraMark size={size} isDbc className={className} label={label} />;
    case "bonk":
      return <BonkMark size={size} className={className} label={label} />;
    case "bags":
      return <BagsMark size={size} className={className} label={label} />;
    case "moonshot":
      return <MoonshotMark size={size} className={className} label={label} />;
    case "orca":
      return <OrcaMark size={size} className={className} label={label} />;
    case "blood":
      return <BloodMark size={size} className={className} label={label} />;
    case "solana":
      return <SolMark size={size} className={className} label={label} />;
  }
}

/**
 * Compact bottom-right circular cutout protocol badge anchored onto a token avatar.
 * Returns null for generic/unknown tokens so unattributed icons remain uncluttered.
 */
export function AvatarCornerBadge({
  venue,
  launchpad,
  bonded,
  size = 16,
  className = "",
}: {
  venue?: string | null;
  launchpad?: string | null;
  bonded?: number | null;
  size?: number;
  className?: string;
}): React.JSX.Element | null {
  if (!shouldShowCornerBadge(venue, launchpad, bonded)) return null;

  const meta = resolveVenueMeta(venue, launchpad, bonded);
  const isGold = meta.id === "pumpswap" || (meta.graduated && meta.id !== "solana");
  const markSize = Math.max(10, Math.round(size * 0.68));

  return (
    <span
      title={meta.label}
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        borderWidth: "1.25px",
        borderStyle: "solid",
        borderColor: isGold ? meta.ringColor : `${meta.ringColor}a6`,
      }}
      className={
        className
          ? `pointer-events-none absolute -bottom-[3px] -right-[3px] z-[2] grid place-items-center rounded-full bg-[#0b0b0d] shadow-[0_0_0_2px_#0b0b0d] ${className}`
          : "pointer-events-none absolute -bottom-[3px] -right-[3px] z-[2] grid place-items-center rounded-full bg-[#0b0b0d] shadow-[0_0_0_2px_#0b0b0d]"
      }
    >
      <VenueMark
        venue={venue}
        launchpad={launchpad}
        bonded={bonded}
        size={markSize}
      />
    </span>
  );
}
