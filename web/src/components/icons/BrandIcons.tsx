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
  const lowerGradId = useSvgId(graduated ? "ps-gold" : "pf-green");
  const capGradId = useSvgId(graduated ? "ps-ivory" : "pf-white");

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
        {graduated ? (
          <>
            <linearGradient id={lowerGradId} x1="12" y1="6.3" x2="12" y2="17.7" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FEF08A" />
              <stop offset="38%" stopColor="#F5B942" />
              <stop offset="78%" stopColor="#D98C14" />
              <stop offset="100%" stopColor="#9A5708" />
            </linearGradient>
            <linearGradient id={capGradId} x1="12" y1="6.1" x2="12" y2="17.9" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFFFFF" />
              <stop offset="52%" stopColor="#FFFBEB" />
              <stop offset="84%" stopColor="#F2E1B3" />
              <stop offset="100%" stopColor="#D2BA80" />
            </linearGradient>
          </>
        ) : (
          <>
            <linearGradient id={lowerGradId} x1="12" y1="6.3" x2="12" y2="17.7" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#72F5AD" />
              <stop offset="40%" stopColor="#2ED97C" />
              <stop offset="80%" stopColor="#19B45E" />
              <stop offset="100%" stopColor="#108C48" />
            </linearGradient>
            <linearGradient id={capGradId} x1="12" y1="6.1" x2="12" y2="17.9" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFFFFF" />
              <stop offset="54%" stopColor="#F3F6F9" />
              <stop offset="85%" stopColor="#DDE3EA" />
              <stop offset="100%" stopColor="#C1CAD5" />
            </linearGradient>
          </>
        )}
      </defs>

      {/* Authentic pump.fun diagonal capsule: bottom-left green/gold half to top-right white cap (-45°) */}
      <g transform="rotate(-45 12 12)">
        {/* Bottom-left glossy emerald (or PumpSwap gold) half */}
        <path
          d="M12.2 6.3H7.1A5.7 5.7 0 0 0 7.1 17.7H12.2Z"
          fill={`url(#${lowerGradId})`}
        />
        {/* Subtle shadow cast beneath the overlapping outer cap */}
        <line
          x1="11.75"
          y1="6.35"
          x2="11.75"
          y2="17.65"
          stroke={graduated ? "#78450A" : "#0B5E31"}
          strokeOpacity="0.65"
          strokeWidth="0.95"
        />
        {/* Top-right glossy white overlapping cap */}
        <path
          d="M12 6.1H16.8A5.9 5.9 0 0 1 16.8 17.9H12Z"
          fill={`url(#${capGradId})`}
        />
        {/* Crisp curved specular crescent reflection on the rounded lower-left tip */}
        <path
          d="M3.1 11.45C3.3 8.95 5.15 7.55 7.55 7.5C7.95 7.5 8 8.15 7.55 8.3C5.85 8.85 4.7 10 4.3 11.7C4.15 12.35 3.05 12.15 3.1 11.45Z"
          fill="#FFFFFF"
          fillOpacity="0.9"
        />
        {/* Elongated upper-left glossy specular glint along the white cap */}
        <rect
          x="13.3"
          y="7.45"
          width="5.1"
          height="1.45"
          rx="0.72"
          fill="#FFFFFF"
          fillOpacity="0.92"
        />
      </g>

      {graduated && (
        <path
          d="M4.6 1.8L5.35 3.85L7.4 4.6L5.35 5.35L4.6 7.4L3.85 5.35L1.8 4.6L3.85 3.85Z"
          fill="#F5CD62"
        />
      )}
    </svg>
  );
}

/**
 * Official pump.fun Mayhem Mode circular mark: vertical mint-green to red gradient ring
 * framing the oscillating volatility waveform on an obsidian core.
 */
export function MayhemMark({
  size = 16,
  className = "",
  label,
}: {
  size?: number;
  className?: string;
  label?: string;
}): React.JSX.Element {
  const ringGradId = useSvgId("mayhem-ring");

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
        <linearGradient id={ringGradId} x1="12" y1="1.6" x2="12" y2="22.4" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#86EFAC" />
          <stop offset="44%" stopColor="#4ADE80" />
          <stop offset="68%" stopColor="#F87171" />
          <stop offset="100%" stopColor="#EF4444" />
        </linearGradient>
      </defs>
      <circle cx="12" cy="12" r="10.2" fill="#0F1014" stroke={`url(#${ringGradId})`} strokeWidth="2.15" />
      <g transform="translate(12 12) scale(0.62) translate(-12 -12)">
        <path
          d="M3 13.0111L3.96947 10.6961C4.32751 9.84105 5.54801 9.88818 5.83978 10.7683L7.02062 14.3301C7.32755 15.256 8.63428 15.2436 8.92378 14.3121L11.9095 4.7056C12.213 3.72899 13.6043 3.77923 13.8374 4.77521L17.2188 19.2248C17.4475 20.2021 18.8029 20.2759 19.1352 19.3291L21 14.0166"
          stroke="#52E59F"
          strokeWidth="2.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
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
  const markSize = Math.max(11, Math.round(size * 0.74));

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
