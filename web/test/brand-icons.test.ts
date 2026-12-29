import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  avatarRingClass,
  resolveVenueMeta,
  shouldShowCornerBadge,
  type VenueId,
} from "../src/lib/venue-meta.ts";

const BONDED_AT = 1_730_000_000_000;

test("resolves pump.fun bonding curve vs graduated PumpSwap accurately", () => {
  const activeCurve = resolveVenueMeta(null, "pump.fun", null);
  assert.equal(activeCurve.id, "pump");
  assert.equal(activeCurve.label, "pump.fun");
  assert.equal(activeCurve.shortLabel, "PF");
  assert.equal(activeCurve.color, "#52e59f");
  assert.equal(activeCurve.ringColor, "#34d399");
  assert.equal(activeCurve.graduated, false);

  // Screener rows often only carry launchpad + bonded timestamp
  const graduatedFromLaunchpad = resolveVenueMeta(null, "pump.fun", BONDED_AT);
  assert.equal(graduatedFromLaunchpad.id, "pumpswap");
  assert.equal(graduatedFromLaunchpad.label, "PumpSwap");
  assert.equal(graduatedFromLaunchpad.shortLabel, "PS");
  assert.equal(graduatedFromLaunchpad.color, "#52e59f");
  assert.equal(graduatedFromLaunchpad.ringColor, "#d4a843");
  assert.equal(graduatedFromLaunchpad.graduated, true);

  // Explicit PumpSwap venue names always resolve as graduated PumpSwap
  for (const name of ["PumpSwap", "swap.pump.fun", "pump.fun AMM", "Pump AMM", "pumpswap"]) {
    const meta = resolveVenueMeta(name, "pump.fun", null);
    assert.equal(meta.id, "pumpswap", `expected pumpswap for "${name}"`);
    assert.equal(meta.graduated, true);
    assert.equal(meta.ringColor, "#d4a843");
  }

  // Explicit bonding curve pool listing stays pump.fun even if token later graduated
  const explicitCurve = resolveVenueMeta("pump.fun curve", "pump.fun", BONDED_AT);
  assert.equal(explicitCurve.id, "pump");
  assert.equal(explicitCurve.graduated, false);
  assert.equal(explicitCurve.ringColor, "#34d399");

  // Non-positive or non-finite bonded values do not trigger graduation
  for (const invalidBonded of [0, -1, Number.NaN]) {
    const unbonded = resolveVenueMeta(null, "pump.fun", invalidBonded);
    assert.equal(unbonded.id, "pump");
    assert.equal(unbonded.graduated, false);
  }
});

test("resolves every supported Solana DEX and launchpad protocol", () => {
  const cases: Array<{
    venue?: string | null;
    launchpad?: string | null;
    bonded?: number | null;
    id: VenueId;
    label: string;
    shortLabel: string;
    graduated: boolean;
  }> = [
    { venue: "Raydium LaunchLab", bonded: null, id: "launchlab", label: "LaunchLab", shortLabel: "LL", graduated: false },
    { launchpad: "launchlab", bonded: BONDED_AT, id: "launchlab", label: "LaunchLab", shortLabel: "LL", graduated: true },
    { venue: "Raydium", bonded: null, id: "raydium", label: "Raydium", shortLabel: "RAY", graduated: false },
    { venue: "Raydium CLMM", bonded: BONDED_AT, id: "raydium", label: "Raydium", shortLabel: "RAY", graduated: true },
    { venue: "cpmm", bonded: null, id: "raydium", label: "Raydium", shortLabel: "RAY", graduated: false },
    { venue: "Meteora DBC", bonded: null, id: "dbc", label: "Meteora DBC", shortLabel: "DBC", graduated: false },
    { launchpad: "Dynamic Bonding Curve", bonded: BONDED_AT, id: "dbc", label: "Meteora DBC", shortLabel: "DBC", graduated: true },
    { venue: "Meteora DLMM", bonded: null, id: "meteora", label: "Meteora", shortLabel: "MET", graduated: false },
    { venue: "DAMM v2", bonded: BONDED_AT, id: "meteora", label: "Meteora", shortLabel: "MET", graduated: true },
    { launchpad: "letsbonk.fun", bonded: null, id: "bonk", label: "LetsBonk", shortLabel: "BONK", graduated: false },
    { venue: "LetsBonk", bonded: BONDED_AT, id: "bonk", label: "LetsBonk", shortLabel: "BONK", graduated: true },
    { launchpad: "bags.fm", bonded: null, id: "bags", label: "Bags", shortLabel: "BAGS", graduated: false },
    { launchpad: "bags", bonded: BONDED_AT, id: "bags", label: "Bags", shortLabel: "BAGS", graduated: true },
    { launchpad: "Moonshot", bonded: null, id: "moonshot", label: "Moonshot", shortLabel: "MOON", graduated: false },
    { launchpad: "moonit", bonded: BONDED_AT, id: "moonshot", label: "Moonshot", shortLabel: "MOON", graduated: true },
    { venue: "Orca", bonded: BONDED_AT, id: "orca", label: "Orca", shortLabel: "ORCA", graduated: false },
    { venue: "Whirlpool", bonded: null, id: "orca", label: "Orca", shortLabel: "ORCA", graduated: false },
    { venue: "Blood AMM", bonded: BONDED_AT, id: "blood", label: "Blood AMM", shortLabel: "BLD", graduated: false },
    { venue: null, launchpad: null, bonded: null, id: "solana", label: "Solana", shortLabel: "SOL", graduated: false },
    { venue: "", launchpad: "", bonded: BONDED_AT, id: "solana", label: "Solana", shortLabel: "SOL", graduated: false },
  ];

  for (const c of cases) {
    const meta = resolveVenueMeta(c.venue, c.launchpad, c.bonded);
    assert.equal(meta.id, c.id, `id mismatch for venue=${c.venue} launchpad=${c.launchpad}`);
    assert.equal(meta.label, c.label);
    assert.equal(meta.shortLabel, c.shortLabel);
    assert.equal(meta.graduated, c.graduated);
    assert.match(meta.color, /^#[0-9a-f]{6}$/i);
    assert.match(meta.ringColor, /^#[0-9a-f]{6}$/i);
  }
});

test("venue takes priority over launchpad except for empty or generic venue names", () => {
  const raydiumPoolForBonk = resolveVenueMeta("Raydium", "letsbonk.fun", BONDED_AT);
  assert.equal(raydiumPoolForBonk.id, "raydium");
  assert.equal(raydiumPoolForBonk.graduated, true);
  assert.equal(raydiumPoolForBonk.ringColor, "#d4a843");

  const meteoraPoolForPump = resolveVenueMeta("Meteora", "pump.fun", BONDED_AT);
  assert.equal(meteoraPoolForPump.id, "meteora");
  assert.equal(meteoraPoolForPump.graduated, true);

  const orcaPoolForPump = resolveVenueMeta("Orca", "pump.fun", BONDED_AT);
  assert.equal(orcaPoolForPump.id, "orca");
  assert.equal(orcaPoolForPump.graduated, false);

  const genericPoolFallback = resolveVenueMeta("Pool", "pump.fun", BONDED_AT);
  assert.equal(genericPoolFallback.id, "pumpswap");
  assert.equal(genericPoolFallback.graduated, true);

  const genericSolanaFallback = resolveVenueMeta("Solana", "letsbonk.fun", null);
  assert.equal(genericSolanaFallback.id, "bonk");
  assert.equal(genericSolanaFallback.graduated, false);
});

test("computes expected avatar ring classes for graduated, pump, blood, and default venues", () => {
  assert.equal(
    avatarRingClass(resolveVenueMeta("PumpSwap", "pump.fun", null)),
    "ring-[1.5px] ring-[#d4a843]/75",
  );
  assert.equal(
    avatarRingClass(resolveVenueMeta(null, "pump.fun", BONDED_AT)),
    "ring-[1.5px] ring-[#d4a843]/75",
  );
  assert.equal(
    avatarRingClass(resolveVenueMeta("Raydium", "letsbonk.fun", BONDED_AT)),
    "ring-[1.5px] ring-[#d4a843]/75",
  );
  assert.equal(
    avatarRingClass(resolveVenueMeta(null, "pump.fun", null)),
    "ring-1 ring-[#34d399]/40",
  );
  assert.equal(
    avatarRingClass(resolveVenueMeta("Blood AMM", null, null)),
    "ring-1 ring-accent/55",
  );
  assert.equal(
    avatarRingClass(resolveVenueMeta("Orca", null, null)),
    "ring-1 ring-white/12",
  );
  assert.equal(
    avatarRingClass(resolveVenueMeta(null, null, null)),
    "ring-1 ring-white/12",
  );
});

test("gates corner badges cleanly for unknown vs explicit venues", () => {
  assert.equal(shouldShowCornerBadge(null, null, null), false);
  assert.equal(shouldShowCornerBadge("", "  ", BONDED_AT), false);
  assert.equal(shouldShowCornerBadge("Pool", null, null), false);
  assert.equal(shouldShowCornerBadge("Unknown DEX", null, null), false);

  assert.equal(shouldShowCornerBadge("Solana", null, null), true);
  assert.equal(shouldShowCornerBadge(null, "pump.fun", null), true);
  assert.equal(shouldShowCornerBadge(null, "pump.fun", BONDED_AT), true);
  assert.equal(shouldShowCornerBadge("Raydium", null, null), true);
  assert.equal(shouldShowCornerBadge("Blood AMM", null, null), true);
});

test("BrandIcons.tsx exports all required public APIs and uses unique gradient IDs", () => {
  const source = readFileSync(new URL("../src/components/icons/BrandIcons.tsx", import.meta.url), "utf8");

  for (const symbol of [
    "resolveVenueMeta",
    "avatarRingClass",
    "SolMark",
    "UsdcMark",
    "MayhemMark",
    "VenueMark",
    "AvatarCornerBadge",
    "VenueId",
    "VenueMeta",
  ]) {
    assert.ok(source.includes(symbol), `BrandIcons.tsx must export ${symbol}`);
  }

  // Ensure useId() backs every SVG gradient ID to avoid multi-instance ID collisions
  assert.match(source, /useId\(/);
  assert.doesNotMatch(source, /<linearGradient[^>]*id=["'][^"']+["']/);
});

test("Pump.fun pill uses authentic -45° bottom-left green to top-right white orientation and MayhemMark uses official waveform badge", () => {
  const brandSource = readFileSync(new URL("../src/components/icons/BrandIcons.tsx", import.meta.url), "utf8");
  const headSource = readFileSync(new URL("../src/components/market/Head.tsx", import.meta.url), "utf8");
  const rowSource = readFileSync(new URL("../src/components/screener/Row.tsx", import.meta.url), "utf8");

  // Authentic pump.fun diagonal slant (-45°, never reversed +45°)
  assert.ok(brandSource.includes('transform="rotate(-45 12 12)"'), "PumpPillMark must tilt -45°");
  assert.ok(!brandSource.includes('transform="rotate(45 12 12)"'), "PumpPillMark must not use backwards +45° tilt");

  // Official pump.fun Mayhem Mode green-to-red ring + EKG volatility waveform
  assert.ok(brandSource.includes("M3 13.0111L3.96947 10.6961"), "MayhemMark must render the official Mayhem waveform");
  assert.ok(brandSource.includes("#86EFAC") && brandSource.includes("#EF4444"), "MayhemMark must use green-to-red ring gradient");

  // Head.tsx and Row.tsx both use MayhemMark instead of generic Flame / Robot icons for mayhem mode
  assert.ok(headSource.includes("<MayhemMark"), "Head.tsx must render MayhemMark for mayhem coins");
  assert.ok(rowSource.includes("<MayhemMark"), "Row.tsx must render MayhemMark for mayhem coins");
  assert.ok(!rowSource.includes("<Robot"), "Row.tsx must not render generic Robot icon for mayhem coins");
});
