// Pure venue & launchpad brand resolution for trading terminal marks, avatar rings, and corner badges.
// Kept React-free so Node unit tests can import and verify every resolution rule directly.

export type VenueId =
  | "pump"
  | "pumpswap"
  | "raydium"
  | "launchlab"
  | "meteora"
  | "dbc"
  | "bonk"
  | "bags"
  | "moonshot"
  | "orca"
  | "blood"
  | "solana";

export interface VenueMeta {
  id: VenueId;
  label: string;
  shortLabel: string;
  color: string;
  ringColor: string;
  graduated: boolean;
}

interface VenueSpec {
  label: string;
  shortLabel: string;
  color: string;
  ringColor: string;
}

const GOLD_RING = "#d4a843";

const SPECS: Record<VenueId, VenueSpec> = {
  pump: {
    label: "pump.fun",
    shortLabel: "PF",
    color: "#52e59f",
    ringColor: "#34d399",
  },
  pumpswap: {
    label: "PumpSwap",
    shortLabel: "PS",
    color: "#52e59f",
    ringColor: GOLD_RING,
  },
  raydium: {
    label: "Raydium",
    shortLabel: "RAY",
    color: "#5b6cf9",
    ringColor: "#6c5ce7",
  },
  launchlab: {
    label: "LaunchLab",
    shortLabel: "LL",
    color: "#8b5cf6",
    ringColor: "#8b5cf6",
  },
  meteora: {
    label: "Meteora",
    shortLabel: "MET",
    color: "#ff7a45",
    ringColor: "#ff7a45",
  },
  dbc: {
    label: "Meteora DBC",
    shortLabel: "DBC",
    color: "#ff7a45",
    ringColor: "#f97316",
  },
  bonk: {
    label: "LetsBonk",
    shortLabel: "BONK",
    color: "#f97316",
    ringColor: "#f97316",
  },
  bags: {
    label: "Bags",
    shortLabel: "BAGS",
    color: "#22c55e",
    ringColor: "#22c55e",
  },
  moonshot: {
    label: "Moonshot",
    shortLabel: "MOON",
    color: "#facc15",
    ringColor: "#e2e8f0",
  },
  orca: {
    label: "Orca",
    shortLabel: "ORCA",
    color: "#2dd4bf",
    ringColor: "#2dd4bf",
  },
  blood: {
    label: "Blood AMM",
    shortLabel: "BLD",
    color: "#e02433",
    ringColor: "#ff6f68",
  },
  solana: {
    label: "Solana",
    shortLabel: "SOL",
    color: "#14f195",
    ringColor: "#9945ff",
  },
};

const GENERIC_VENUE = /^(?:solana|pool|dex|amm|unknown)$/i;
const PUMP_SWAP_RE = /pump[\s._-]*swap|swap\.pump\.fun|pump(?:\.?fun)?[\s._-]*amm/i;
const PUMP_RE = /pump/i;
const CURVE_RE = /\bcurve\b/i;
const LAUNCHLAB_RE = /launch[\s._-]*lab/i;
const DBC_RE = /\bdbc\b|meteora[\s._-]*dbc|dynamic[\s._-]*bonding/i;
const BONK_RE = /lets[\s._-]*bonk|\bbonk(?:\.fun)?\b/i;
const RAYDIUM_RE = /raydium/i;
const METEORA_RE = /meteora|\bdlmm\b|\bdamm\b/i;
const BAGS_RE = /\bbags(?:\.fm)?\b/i;
const MOONSHOT_RE = /moonshot|moonit|moon\.it/i;
const ORCA_RE = /orca|whirlpool/i;
const BLOOD_RE = /\bblood/i;
const RAYDIUM_POOL_KIND_RE = /\b(?:cpmm|clmm)\b/i;
const EXPLICIT_SOLANA_RE = /\bsolana\b/i;

function matchProtocol(raw: string): Exclude<VenueId, "solana"> | null {
  const value = raw.trim();
  if (!value || GENERIC_VENUE.test(value)) return null;

  if (PUMP_SWAP_RE.test(value)) return "pumpswap";
  if (PUMP_RE.test(value)) return "pump";
  if (LAUNCHLAB_RE.test(value)) return "launchlab";
  if (DBC_RE.test(value)) return "dbc";
  if (BONK_RE.test(value)) return "bonk";
  if (RAYDIUM_RE.test(value)) return "raydium";
  if (METEORA_RE.test(value)) return "meteora";
  if (BAGS_RE.test(value)) return "bags";
  if (MOONSHOT_RE.test(value)) return "moonshot";
  if (ORCA_RE.test(value)) return "orca";
  if (BLOOD_RE.test(value)) return "blood";
  if (RAYDIUM_POOL_KIND_RE.test(value)) return "raydium";

  return null;
}

function buildMeta(id: VenueId, graduated: boolean): VenueMeta {
  const spec = SPECS[id];
  return {
    id,
    label: spec.label,
    shortLabel: spec.shortLabel,
    color: spec.color,
    ringColor: id === "pumpswap" || (graduated && id !== "solana") ? GOLD_RING : spec.ringColor,
    graduated,
  };
}

/**
 * Resolves a token's primary protocol/venue brand metadata from its active DEX pool name,
 * originating launchpad string, and optional graduation timestamp.
 *
 * Explicit non-generic DEX venues take priority over launchpad labels, while empty or generic
 * venue values fall back to launchpad metadata. Active pump.fun tokens that have graduated
 * resolve to PumpSwap unless the venue explicitly names a bonding curve.
 */
export function resolveVenueMeta(
  venue?: string | null,
  launchpad?: string | null,
  bonded?: number | null,
): VenueMeta {
  const venueText = venue?.trim() ?? "";
  const launchpadText = launchpad?.trim() ?? "";
  const isBonded = typeof bonded === "number" && Number.isFinite(bonded) && bonded > 0;
  const venueExplicitlyCurve = CURVE_RE.test(venueText);

  const matched = matchProtocol(venueText) ?? matchProtocol(launchpadText);
  if (!matched) {
    return buildMeta("solana", false);
  }

  if (matched === "pumpswap") {
    return buildMeta("pumpswap", true);
  }

  if (matched === "pump") {
    if (isBonded && !venueExplicitlyCurve) {
      return buildMeta("pumpswap", true);
    }
    return buildMeta("pump", false);
  }

  if (matched === "orca" || matched === "blood") {
    return buildMeta(matched, false);
  }

  return buildMeta(matched, isBonded);
}

/** The page of a coin at the launchpad that it comes from. Meteora has none for a coin on its curve, only for the pool behind it. */
export function launchpadPage(mint: string, launchpad: string | null | undefined, pool: string | null | undefined): string | null {
  const from = matchProtocol(launchpad ?? "");
  if (from === "pump" || from === "pumpswap") return `https://pump.fun/coin/${mint}`;
  if (from === "launchlab") return `https://raydium.io/launchpad/token/?mint=${mint}`;
  return from === "dbc" && pool ? `https://app.meteora.ag/dammv2/${pool}` : null;
}

/** Returns the Tailwind ring utility class for a token avatar matching its venue and graduation state. */
export function avatarRingClass(meta: VenueMeta): string {
  if (meta.id === "pumpswap" || (meta.graduated && meta.id !== "solana")) {
    return "ring-[1.5px] ring-[#d4a843]/75";
  }
  if (meta.id === "pump") {
    return "ring-1 ring-[#34d399]/40";
  }
  if (meta.id === "blood") {
    return "ring-1 ring-accent/55";
  }
  return "ring-1 ring-white/12";
}

/**
 * Determines whether a corner venue badge should render on a token avatar.
 * Unknown or generic tokens without an explicit venue/launchpad stay clean without clutter.
 */
export function shouldShowCornerBadge(
  venue?: string | null,
  launchpad?: string | null,
  bonded?: number | null,
): boolean {
  const venueText = venue?.trim() ?? "";
  const launchpadText = launchpad?.trim() ?? "";
  if (!venueText && !launchpadText) return false;

  const meta = resolveVenueMeta(venue, launchpad, bonded);
  if (meta.id !== "solana") return true;

  return EXPLICIT_SOLANA_RE.test(venueText) || EXPLICIT_SOLANA_RE.test(launchpadText);
}
