import type React from "react";
import { useId } from "react";
import type { WalletRoleBadge, WalletRoleId } from "@/lib/wallet-roles";

export type { WalletRoleBadge, WalletRoleId };

function useSvgId(prefix: string): string {
  const raw = useId();
  return `${prefix}-${raw.replace(/[^a-zA-Z0-9_-]/g, "")}`;
}

function svgClass(className?: string): string {
  return className ? `inline-block shrink-0 ${className}` : "inline-block shrink-0";
}

interface BundlerPalette {
  top: string;
  left: string;
  right: string;
  glint: string;
}

const BUNDLER_PALETTES: Record<"block0" | "delayed" | "sync", BundlerPalette> = {
  block0: {
    top: "#ff9a7b",
    left: "#ef3b2d",
    right: "#7f1d1d",
    glint: "#ffd4c7",
  },
  delayed: {
    top: "#fde68a",
    left: "#f59e0b",
    right: "#92400e",
    glint: "#fef3c7",
  },
  sync: {
    top: "#fed7aa",
    left: "#f97316",
    right: "#9a3412",
    glint: "#ffedd5",
  },
};

/**
 * Unmistakable 3-cube isometric stacked bundle emblem with explicit dark cutout seams
 * separating every block so all 3 cubes read razor-sharp down to 12px.
 */
export function BundlerMark({
  variant = "block0",
  size = 14,
  className = "",
}: {
  variant?: "block0" | "delayed" | "sync";
  size?: number;
  className?: string;
}): React.JSX.Element {
  const p = BUNDLER_PALETTES[variant];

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
      {/* Bottom-left cube */}
      <g>
        <polygon points="6.6,11.6 11.1,14.1 6.6,16.6 2.1,14.1" fill={p.top} />
        <polygon points="2.1,14.1 6.6,16.6 6.6,21.8 2.1,19.3" fill={p.left} />
        <polygon points="11.1,14.1 11.1,19.3 6.6,21.8 6.6,16.6" fill={p.right} />
        <polygon
          points="6.6,11.6 11.1,14.1 11.1,19.3 6.6,21.8 2.1,19.3 2.1,14.1"
          stroke="#101013"
          strokeWidth="1.25"
          strokeLinejoin="round"
        />
      </g>

      {/* Bottom-right cube */}
      <g>
        <polygon points="17.4,11.6 21.9,14.1 17.4,16.6 12.9,14.1" fill={p.top} />
        <polygon points="12.9,14.1 17.4,16.6 17.4,21.8 12.9,19.3" fill={p.left} />
        <polygon points="21.9,14.1 21.9,19.3 17.4,21.8 17.4,16.6" fill={p.right} />
        <polygon
          points="17.4,11.6 21.9,14.1 21.9,19.3 17.4,21.8 12.9,19.3 12.9,14.1"
          stroke="#101013"
          strokeWidth="1.25"
          strokeLinejoin="round"
        />
      </g>

      {/* Top center cube */}
      <g>
        <polygon points="12,2.2 16.5,4.7 12,7.2 7.5,4.7" fill={p.top} />
        <polygon points="7.5,4.7 12,7.2 12,12.4 7.5,9.9" fill={p.left} />
        <polygon points="16.5,4.7 16.5,9.9 12,12.4 12,7.2" fill={p.right} />
        <polygon
          points="12,2.2 16.5,4.7 16.5,9.9 12,12.4 7.5,9.9 7.5,4.7"
          stroke="#101013"
          strokeWidth="1.35"
          strokeLinejoin="round"
        />
      </g>
    </svg>
  );
}

/** Crisp bone-ivory chef hat with Blood crimson band denoting the token deployer. */
export function DevMark({
  size = 14,
  className = "",
}: {
  size?: number;
  className?: string;
}): React.JSX.Element {
  const gradId = useSvgId("dev-grad");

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
        <linearGradient id={gradId} x1="12" y1="2.4" x2="12" y2="16.4" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="100%" stopColor="#d6cbc4" />
        </linearGradient>
      </defs>
      <path
        d="M6.2 16.2V13.4C4 13.1 2.7 11.4 3 9.2C3.3 7.3 4.9 6 6.9 6.1C7.7 3.9 9.7 2.5 12 2.5C14.3 2.5 16.3 3.9 17.1 6.1C19.1 6 20.7 7.3 21 9.2C21.3 11.4 20 13.1 17.8 13.4V16.2H6.2Z"
        fill={`url(#${gradId})`}
      />
      <rect x="6.2" y="17.2" width="11.6" height="3.6" rx="1.15" fill="#e02433" />
      <rect x="6.2" y="16.1" width="11.6" height="1.1" fill="#101013" />
    </svg>
  );
}

/** Crisp tactical crosshair scope for launch snipers. */
export function SniperMark({
  size = 14,
  className = "",
}: {
  size?: number;
  className?: string;
}): React.JSX.Element {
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
      <circle cx="12" cy="12" r="7.4" stroke="#facc15" strokeWidth="2" />
      <path
        d="M12 2V7.2M12 16.8V22M2 12H7.2M16.8 12H22"
        stroke="#facc15"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <circle cx="12" cy="12" r="2.3" fill="#ff4d5a" />
      <circle cx="12" cy="12" r="0.85" fill="#fef08a" />
    </svg>
  );
}

/** Crisp 3-node connected cabal triangle for linked clusters and 2-hop sybil funding trees. */
export function ClusterMark({
  hop2 = false,
  size = 14,
  className = "",
}: {
  hop2?: boolean;
  size?: number;
  className?: string;
}): React.JSX.Element {
  const color = hop2 ? "#ff4d5a" : "#f59e0b";
  const highlight = hop2 ? "#ffd0d4" : "#fef3c7";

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
        d="M12 5.4L5.4 17.6H18.6L12 5.4Z"
        stroke={color}
        strokeWidth="1.9"
        strokeLinejoin="round"
      />
      {hop2 ? (
        <circle
          cx="12"
          cy="5.4"
          r="3.4"
          fill="#101013"
          stroke={color}
          strokeWidth="2.1"
        />
      ) : (
        <>
          <circle cx="12" cy="5.4" r="2.9" fill={color} />
          <circle cx="12" cy="5.4" r="1.1" fill={highlight} />
        </>
      )}
      <circle cx="5.4" cy="17.6" r="2.9" fill={color} />
      <circle cx="18.6" cy="17.6" r="2.9" fill={color} />
    </svg>
  );
}

/** Crisp split-fork transfer emblem denoting zero-buy hidden token splits. */
export function HiddenSplitMark({
  size = 14,
  className = "",
}: {
  size?: number;
  className?: string;
}): React.JSX.Element {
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
        d="M12 20V12.6C12 10.7 11.1 9.4 9.5 8.1L5.2 4.8"
        stroke="#fb923c"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M12 12.6C12 10.7 12.9 9.4 14.5 8.1L18.8 4.8"
        stroke="#fb923c"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M4.2 9.2L4.6 4.4L9.4 4.8"
        stroke="#fb923c"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M19.8 9.2L19.4 4.4L14.6 4.8"
        stroke="#fb923c"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="20" r="1.7" fill="#fed7aa" />
    </svg>
  );
}

/** Crisp botanical seedling spark denoting a newly funded wallet (<24h). */
export function FreshWalletMark({
  size = 14,
  className = "",
}: {
  size?: number;
  className?: string;
}): React.JSX.Element {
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
        d="M12 20.8V11.2"
        stroke="#34d399"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <path
        d="M12 13.8C12.4 7.8 16.6 4.2 21 4.4C20.8 9.6 17.4 13.8 12 13.8Z"
        fill="#34d399"
      />
      <path
        d="M12 16.4C7.6 16.4 4.4 13.2 4 8.8C8 8.6 11.6 11.6 12 16.4Z"
        fill="#10b981"
      />
      <path
        d="M13.8 11.6C15.3 9.7 17 8.2 18.7 7"
        stroke="#a7f3d0"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
      <path
        d="M7.2 2.4L7.9 4.2L9.7 4.9L7.9 5.6L7.2 7.4L6.5 5.6L4.7 4.9L6.5 4.2Z"
        fill="#a7f3d0"
      />
    </svg>
  );
}

/** Crisp crossed shuffle-shield (mixer) or twin-pillar suspension bridge arch (bridge). */
export function MixerBridgeMark({
  kind = "mixer",
  size = 14,
  className = "",
}: {
  kind?: "mixer" | "bridge";
  size?: number;
  className?: string;
}): React.JSX.Element {
  if (kind === "bridge") {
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
          d="M2.5 16.5Q12 6 21.5 16.5"
          stroke="#e5d8cf"
          strokeWidth="2.4"
          strokeLinecap="round"
        />
        <path
          d="M2 16.5H22"
          stroke="#d6d3d1"
          strokeWidth="2.2"
          strokeLinecap="round"
        />
        <path
          d="M7 11.8V19.6M17 11.8V19.6"
          stroke="#e5d8cf"
          strokeWidth="2.2"
          strokeLinecap="round"
        />
      </svg>
    );
  }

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
        d="M12 2.4L20 5.6V11.6C20 16.6 16.6 20.2 12 21.8C7.4 20.2 4 16.6 4 11.6V5.6L12 2.4Z"
        fill="#e5d8cf"
        fillOpacity="0.14"
        stroke="#e5d8cf"
        strokeWidth="1.85"
        strokeLinejoin="round"
      />
      <path
        d="M8.2 9L15.6 14.8M15.6 14.8H12.9M15.6 14.8V12.1"
        stroke="#e5d8cf"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M8.2 14.8L15.6 9M15.6 9H12.9M15.6 9V11.7"
        stroke="#e5d8cf"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Crisp horizontal whale silhouette for large holders and size trades. */
export function WhaleMark({
  size = 14,
  className = "",
}: {
  size?: number;
  className?: string;
}): React.JSX.Element {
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
        d="M2.4 14.2C2.4 9.6 5.6 7 10.2 7C13.6 7 15.8 8.8 16.9 11.5C17.8 10.7 18.4 9.5 18.6 8.1C19.8 8.9 20.4 10.1 20.1 11.6C21.2 11.5 22 12.1 22.3 13.1C21.2 13.9 19.8 14.2 18.6 13.8C17.5 16.5 14.6 18 10.2 18C5.6 18 2.4 16.8 2.4 14.2Z"
        fill="#cbd5e1"
      />
      <circle cx="6.8" cy="12.6" r="1.35" fill="#101013" />
    </svg>
  );
}

/** Crisp 4-point star (influencer) or emerald medal crest (top trader). */
export function KolMark({
  kind = "kol",
  size = 14,
  className = "",
}: {
  kind?: "kol" | "topPnl";
  size?: number;
  className?: string;
}): React.JSX.Element {
  if (kind === "topPnl") {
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
        <path d="M8.3 15.4L6.6 21.8L10.3 19.8L11.5 21.8V16.4H8.3Z" fill="#15803d" />
        <path d="M15.7 15.4L17.4 21.8L13.7 19.8L12.5 21.8V16.4H15.7Z" fill="#15803d" />
        <circle cx="12" cy="10" r="7.2" fill="#46c988" />
        <path
          d="M12 5.2L13.5 8.5L16.8 10L13.5 11.5L12 14.8L10.5 11.5L7.2 10L10.5 8.5L12 5.2Z"
          fill="#052e16"
        />
      </svg>
    );
  }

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
        d="M11.6 2.4L14.2 9.4L21.2 12L14.2 14.6L11.6 21.6L9 14.6L2 12L9 9.4L11.6 2.4Z"
        fill="#e5d8cf"
      />
      <circle cx="11.6" cy="12" r="1.5" fill="#141417" />
      <path
        d="M19 3.2L19.7 5L21.5 5.7L19.7 6.4L19 8.2L18.3 6.4L16.5 5.7L18.3 5L19 3.2Z"
        fill="#e5d8cf"
      />
    </svg>
  );
}

/** Crisp bone diamond-user emblem identifying the connected user's wallet. */
export function YouMark({
  size = 14,
  className = "",
}: {
  size?: number;
  className?: string;
}): React.JSX.Element {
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
        d="M12 2.2L21.8 12L12 21.8L2.2 12L12 2.2Z"
        fill="#f7f4f3"
        fillOpacity="0.14"
        stroke="#f7f4f3"
        strokeWidth="1.9"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="9.4" r="2.2" fill="#f7f4f3" />
      <path
        d="M8.6 15.5C9.2 13.7 10.4 12.8 12 12.8C13.6 12.8 14.8 13.7 15.4 15.5"
        stroke="#f7f4f3"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Crisp amber geometric eye emblem for flagged insider wallets without a stronger on-chain role. */
function InsiderMark({
  size = 14,
  className = "",
}: {
  size?: number;
  className?: string;
}): React.JSX.Element {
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
        d="M2.4 12C5.2 7 8.5 5.2 12 5.2C15.5 5.2 18.8 7 21.6 12C18.8 17 15.5 18.8 12 18.8C8.5 18.8 5.2 17 2.4 12Z"
        fill="#f59e0b"
        fillOpacity="0.16"
        stroke="#f59e0b"
        strokeWidth="1.95"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="12" r="3" fill="#f59e0b" />
      <circle cx="12" cy="12" r="1.15" fill="#fef3c7" />
    </svg>
  );
}

/** Renders the matching custom vector glyph for any resolved WalletRoleId. */
export function WalletRoleGlyph({
  role,
  size = 14,
  className = "",
}: {
  role: WalletRoleId;
  size?: number;
  className?: string;
}): React.JSX.Element {
  switch (role) {
    case "you":
      return <YouMark size={size} className={className} />;
    case "dev":
      return <DevMark size={size} className={className} />;
    case "block0":
      return <BundlerMark variant="block0" size={size} className={className} />;
    case "delayed":
      return <BundlerMark variant="delayed" size={size} className={className} />;
    case "sync":
      return <BundlerMark variant="sync" size={size} className={className} />;
    case "hidden":
      return <HiddenSplitMark size={size} className={className} />;
    case "hop2":
      return <ClusterMark hop2 size={size} className={className} />;
    case "cluster":
      return <ClusterMark hop2={false} size={size} className={className} />;
    case "sniper":
      return <SniperMark size={size} className={className} />;
    case "insider":
      return <InsiderMark size={size} className={className} />;
    case "fresh":
      return <FreshWalletMark size={size} className={className} />;
    case "mixer":
      return <MixerBridgeMark kind="mixer" size={size} className={className} />;
    case "bridge":
      return <MixerBridgeMark kind="bridge" size={size} className={className} />;
    case "whale":
      return <WhaleMark size={size} className={className} />;
    case "kol":
      return <KolMark kind="kol" size={size} className={className} />;
    case "topPnl":
      return <KolMark kind="topPnl" size={size} className={className} />;
  }
}

/**
 * Renders up to `max` (default 3) crisp inline vector role logos with zero text and zero native
 * title attributes so hovering triggers the custom Wallet Inspector card without browser tooltips.
 */
export function WalletRoleIcons({
  roles,
  max = 3,
  size = 14,
  className = "",
}: {
  roles: readonly WalletRoleBadge[];
  max?: number;
  size?: number;
  className?: string;
}): React.JSX.Element | null {
  if (!roles.length || max <= 0) return null;
  const visible = roles.slice(0, max);

  return (
    <span
      className={
        className
          ? `inline-flex shrink-0 items-center gap-1 ${className}`
          : "inline-flex shrink-0 items-center gap-1"
      }
    >
      {visible.map((badge) => (
        <WalletRoleGlyph key={badge.id} role={badge.id} size={size} />
      ))}
    </span>
  );
}
