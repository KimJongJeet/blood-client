import type { Trade } from "./trades.ts";

/** Canonical trading terminal / execution origin codes mirrored 1:1 from `svm/origin.blood`. */
export const ORIGIN = {
  NONE: 0,
  BLOOD: 1,
  AXIOM: 2,
  PHOTON: 3,
  GMGN: 4,
  TROJAN: 5,
  BULLX: 6,
  BLOOM: 7,
  PADRE: 8,
  BONKBOT: 9,
  MAESTRO: 10,
  NOVA: 11,
  BANANA: 12,
  PEPEBOOST: 13,
  MEVX: 14,
  PHANTOM: 15,
  OKX: 16,
  JUPITER: 17,
  DFLOW: 18,
  CUSTOM_BOT: 19,
} as const;

export type TradeOriginCode = (typeof ORIGIN)[keyof typeof ORIGIN];

/** Anti-masking proof codes mirrored 1:1 from `svm/origin.blood`. */
export const MASK_KIND = {
  NONE: 0,
  DUST_FEE: 1,
  UNUSED_KEY: 2,
  ROUTER_CONFLICT: 3,
  SELF_DECOY: 4,
  CUSTOM_WRAPPER: 5,
} as const;

export type MaskKindCode = (typeof MASK_KIND)[keyof typeof MASK_KIND];

export type TerminalTier = "direct" | "terminal" | "aggregator" | "bot";

export interface TerminalMeta {
  code: TradeOriginCode;
  id: string;
  name: string;
  shortName: string;
  color: string;
  tier: TerminalTier;
}

export const TERMINAL_META: Readonly<Record<TradeOriginCode, TerminalMeta>> = {
  [ORIGIN.NONE]: { code: ORIGIN.NONE, id: "direct", name: "Direct", shortName: "Direct", color: "#94a3b8", tier: "direct" },
  [ORIGIN.BLOOD]: { code: ORIGIN.BLOOD, id: "blood", name: "Blood Client", shortName: "Blood", color: "#ff4250", tier: "terminal" },
  [ORIGIN.AXIOM]: { code: ORIGIN.AXIOM, id: "axiom", name: "Axiom", shortName: "Axiom", color: "#f8fafc", tier: "terminal" },
  [ORIGIN.PHOTON]: { code: ORIGIN.PHOTON, id: "photon", name: "Photon", shortName: "Photon", color: "#a78bfa", tier: "terminal" },
  [ORIGIN.GMGN]: { code: ORIGIN.GMGN, id: "gmgn", name: "GMGN", shortName: "GMGN", color: "#4ade80", tier: "terminal" },
  [ORIGIN.TROJAN]: { code: ORIGIN.TROJAN, id: "trojan", name: "Trojan", shortName: "Trojan", color: "#ddd6fe", tier: "terminal" },
  [ORIGIN.BULLX]: { code: ORIGIN.BULLX, id: "bullx", name: "BullX", shortName: "BullX", color: "#2dd4bf", tier: "terminal" },
  [ORIGIN.BLOOM]: { code: ORIGIN.BLOOM, id: "bloom", name: "Bloom", shortName: "Bloom", color: "#f472b6", tier: "terminal" },
  [ORIGIN.PADRE]: { code: ORIGIN.PADRE, id: "padre", name: "Padre", shortName: "Padre", color: "#fbbf24", tier: "terminal" },
  [ORIGIN.BONKBOT]: { code: ORIGIN.BONKBOT, id: "bonkbot", name: "BONKbot", shortName: "BONKbot", color: "#fb923c", tier: "terminal" },
  [ORIGIN.MAESTRO]: { code: ORIGIN.MAESTRO, id: "maestro", name: "Maestro", shortName: "Maestro", color: "#38bdf8", tier: "terminal" },
  [ORIGIN.NOVA]: { code: ORIGIN.NOVA, id: "nova", name: "Nova", shortName: "Nova", color: "#c084fc", tier: "terminal" },
  [ORIGIN.BANANA]: { code: ORIGIN.BANANA, id: "banana", name: "Banana Gun", shortName: "Banana", color: "#facc15", tier: "terminal" },
  [ORIGIN.PEPEBOOST]: { code: ORIGIN.PEPEBOOST, id: "pepeboost", name: "PepeBoost", shortName: "PepeBoost", color: "#22c55e", tier: "terminal" },
  [ORIGIN.MEVX]: { code: ORIGIN.MEVX, id: "mevx", name: "MevX", shortName: "MevX", color: "#22d3ee", tier: "terminal" },
  [ORIGIN.PHANTOM]: { code: ORIGIN.PHANTOM, id: "phantom", name: "Phantom", shortName: "Phantom", color: "#ab9ff2", tier: "terminal" },
  [ORIGIN.OKX]: { code: ORIGIN.OKX, id: "okx", name: "OKX DEX", shortName: "OKX", color: "#f1f5f9", tier: "aggregator" },
  [ORIGIN.JUPITER]: { code: ORIGIN.JUPITER, id: "jupiter", name: "Jupiter", shortName: "Jup", color: "#34d399", tier: "aggregator" },
  [ORIGIN.DFLOW]: { code: ORIGIN.DFLOW, id: "dflow", name: "DFlow", shortName: "DFlow", color: "#38bdf8", tier: "aggregator" },
  [ORIGIN.CUSTOM_BOT]: { code: ORIGIN.CUSTOM_BOT, id: "custom-bot", name: "Custom Bot", shortName: "Bot", color: "#cbd5e1", tier: "bot" },
};

export function toOriginCode(value: unknown): TradeOriginCode {
  if (typeof value !== "number" || !Number.isInteger(value)) return ORIGIN.NONE;
  if (value < ORIGIN.NONE || value > ORIGIN.CUSTOM_BOT) return ORIGIN.NONE;
  return value as TradeOriginCode;
}

export function toMaskKindCode(value: unknown): MaskKindCode {
  if (typeof value !== "number" || !Number.isInteger(value)) return MASK_KIND.NONE;
  if (value < MASK_KIND.NONE || value > MASK_KIND.CUSTOM_WRAPPER) return MASK_KIND.NONE;
  return value as MaskKindCode;
}

export function terminalMeta(code: number | null | undefined): TerminalMeta | null {
  const safe = toOriginCode(code);
  return safe === ORIGIN.NONE ? null : TERMINAL_META[safe];
}

export function maskProofShort(kind: number | null | undefined, decoyName: string): string {
  switch (toMaskKindCode(kind)) {
    case MASK_KIND.DUST_FEE:
      return `Flat/dust decoy transfer → ${decoyName} fee wallet`;
    case MASK_KIND.UNUSED_KEY:
      return `Unused ${decoyName} account key injected (0 SOL fee)`;
    case MASK_KIND.ROUTER_CONFLICT:
      return `Router execution contradicted ${decoyName} decoy`;
    case MASK_KIND.SELF_DECOY:
      return `Secondary decoy transfer → ${decoyName} exposed`;
    case MASK_KIND.CUSTOM_WRAPPER:
      return `Private bot router wrapped swap spoofing ${decoyName}`;
    default:
      return `Caught ${decoyName} terminal spoofing`;
  }
}

export interface TradeOriginDescription {
  real: TerminalMeta;
  masked: TerminalMeta | null;
  maskKind: MaskKindCode;
  isMasked: boolean;
  /** Compact single-line tooltip / aria label. */
  summary: string;
  /** Forensic proof line when masked, or execution note when honest. */
  proof: string;
}

export function describeTradeOrigin(
  origin?: number | null,
  masked?: number | null,
  maskKind?: number | null,
): TradeOriginDescription | null {
  const realCode = toOriginCode(origin);
  const maskedCode = toOriginCode(masked);
  const kind = toMaskKindCode(maskKind);

  if (realCode === ORIGIN.NONE && maskedCode === ORIGIN.NONE) return null;

  const real = TERMINAL_META[realCode === ORIGIN.NONE ? ORIGIN.CUSTOM_BOT : realCode];
  const decoy = maskedCode !== ORIGIN.NONE && maskedCode !== real.code ? TERMINAL_META[maskedCode] : null;

  if (decoy) {
    const proof = maskProofShort(kind, decoy.shortName);
    return {
      real,
      masked: decoy,
      maskKind: kind,
      isMasked: true,
      summary: `Real: ${real.name} · Masked as ${decoy.shortName}`,
      proof,
    };
  }

  const proof =
    real.code === ORIGIN.BLOOD
      ? "Direct to leader · 0% platform fee"
      : real.code === ORIGIN.CUSTOM_BOT
        ? "Invoked unrecognized private program wrapper"
        : `Verified on-chain ${real.tier === "aggregator" ? "aggregator route" : "terminal execution"}`;

  return {
    real,
    masked: null,
    maskKind: MASK_KIND.NONE,
    isMasked: false,
    summary: real.code === ORIGIN.CUSTOM_BOT ? "Private / Custom Bot" : `Executed via ${real.name}`,
    proof,
  };
}

export interface WalletTerminalUsage {
  terminal: TerminalMeta;
  count: number;
}

export interface WalletMaskEvent {
  real: TerminalMeta;
  decoy: TerminalMeta;
  maskKind: MaskKindCode;
  count: number;
  proof: string;
}

export interface WalletTerminalSummary {
  /** Verified real terminals used by this wallet, sorted by trade count descending. */
  terminals: WalletTerminalUsage[];
  /** Primary (most frequent) real terminal, if any. */
  primary: TerminalMeta | null;
  /** Caught terminal-masking / spoofing attempts across this wallet's trades. */
  maskEvents: WalletMaskEvent[];
  /** Total trades where masking was caught. */
  maskedCount: number;
}

/**
 * Summarizes real terminal usage and caught masking attempts across a wallet's trades on a coin.
 */
export function summarizeWalletTerminals(
  trades: readonly Pick<Trade, "origin" | "masked" | "maskKind">[],
): WalletTerminalSummary {
  const realCounts = new Map<TradeOriginCode, number>();
  const maskMap = new Map<string, { real: TradeOriginCode; decoy: TradeOriginCode; kind: MaskKindCode; count: number }>();
  let maskedCount = 0;

  for (const trade of trades) {
    const desc = describeTradeOrigin(trade.origin, trade.masked, trade.maskKind);
    if (!desc) continue;
    realCounts.set(desc.real.code, (realCounts.get(desc.real.code) ?? 0) + 1);
    if (desc.masked) {
      maskedCount += 1;
      const key = `${desc.real.code}:${desc.masked.code}:${desc.maskKind}`;
      const prev = maskMap.get(key);
      if (prev) prev.count += 1;
      else maskMap.set(key, { real: desc.real.code, decoy: desc.masked.code, kind: desc.maskKind, count: 1 });
    }
  }

  const terminals: WalletTerminalUsage[] = [...realCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .map(([code, count]) => ({ terminal: TERMINAL_META[code], count }));

  const maskEvents: WalletMaskEvent[] = [...maskMap.values()]
    .sort((a, b) => b.count - a.count)
    .map(({ real, decoy, kind, count }) => {
      const realMeta = TERMINAL_META[real];
      const decoyMeta = TERMINAL_META[decoy];
      return {
        real: realMeta,
        decoy: decoyMeta,
        maskKind: kind,
        count,
        proof: maskProofShort(kind, decoyMeta.shortName),
      };
    });

  return {
    terminals,
    primary: terminals[0]?.terminal ?? null,
    maskEvents,
    maskedCount,
  };
}
