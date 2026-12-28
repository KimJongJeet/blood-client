import assert from "node:assert/strict";
import { test } from "node:test";
import type { ForensicsBucket, ForensicsReport, FunderKind } from "../src/lib/forensics-read.ts";
import { scoreSafety } from "../src/lib/safety-read.ts";

const CLEAN_BASE = {
  mintable: false,
  freezable: false,
  mutable: false,
  transferFeePct: null,
  permanentDelegate: false,
  transferHook: false,
  locked: 100,
  lockKind: "burned" as const,
  top10Pct: 16,
  top1Pct: 4,
  devPct: 0,
  snipersPct: 0,
  lpMint: "EmEqUDRz18KPJuAVUB4oAYocB3b71SYzPt7wNc6w5Mvw",
};

const EMPTY_BUCKET: ForensicsBucket = { count: 0, pct: 0, wallets: [] };

function buildDetectiveForensics(overrides: {
  multiHopTrees?: { count: number; pct: number };
  syncWaves?: { count: number; pct: number };
  creatorFunder?: {
    address: string;
    label: string | null;
    kind: FunderKind | null;
    fundedSol: number | null;
    fundedAt: number | null;
    grandparent: string | null;
    grandparentLabel: string | null;
    grandparentKind: FunderKind | null;
  } | null;
}): ForensicsReport {
  return {
    birthSlot: 320_000_000,
    analyzedHolders: 36,
    block0Bundlers: EMPTY_BUCKET,
    delayedBundlers: EMPTY_BUCKET,
    hiddenSplits: EMPTY_BUCKET,
    freshWallets: EMPTY_BUCKET,
    bridgeFunded: EMPTY_BUCKET,
    clusteredPct: 0,
    clusters: [],
    nodes: [],
    edges: [],
    ...(overrides.multiHopTrees
      ? {
          multiHopTrees: {
            count: overrides.multiHopTrees.count,
            pct: overrides.multiHopTrees.pct,
            wallets: [],
          },
        }
      : {}),
    ...(overrides.syncWaves
      ? {
          syncWaves: {
            count: overrides.syncWaves.count,
            pct: overrides.syncWaves.pct,
            wallets: [],
          },
        }
      : {}),
    ...(overrides.creatorFunder !== undefined ? { creatorFunder: overrides.creatorFunder } : {}),
  };
}

function assertNoVendorMentions(report: ReturnType<typeof scoreSafety>): void {
  for (const risk of report.risks) {
    const combined = `${risk.name} ${risk.says}`.toLowerCase();
    assert.equal(combined.includes("rugcheck"), false);
    assert.equal(combined.includes("jupiter"), false);
  }
}

test("scoreSafety flags 2-hop funding trees and severe multi-hop sybil networks cleanly", () => {
  // Below thresholds (pct < 3 or count < 2) should add zero risk.
  const tinyPct = scoreSafety({
    ...CLEAN_BASE,
    forensics: buildDetectiveForensics({ multiHopTrees: { count: 3, pct: 2.9 } }),
  });
  assert.equal(tinyPct.score, 0);
  assert.deepEqual(tinyPct.risks, []);

  const singleWallet = scoreSafety({
    ...CLEAN_BASE,
    forensics: buildDetectiveForensics({ multiHopTrees: { count: 1, pct: 15 } }),
  });
  assert.equal(singleWallet.score, 0);
  assert.deepEqual(singleWallet.risks, []);

  // Warning tier: >= 2 wallets and 3%..9.99% supply.
  const warnTree = scoreSafety({
    ...CLEAN_BASE,
    forensics: buildDetectiveForensics({ multiHopTrees: { count: 4, pct: 6.5 } }),
  });
  assert.equal(warnTree.score, 12);
  assert.equal(warnTree.risks.length, 1);
  assert.equal(warnTree.risks[0].bad, false);
  assert.equal(warnTree.risks[0].name, "2-hop funding tree");
  assert.match(warnTree.risks[0].says, /4 wallets.*2-hop funder.*6\.5%/);
  assertNoVendorMentions(warnTree);

  // Severe tier: >= 2 wallets and >= 10% supply.
  const severeTree = scoreSafety({
    ...CLEAN_BASE,
    forensics: buildDetectiveForensics({ multiHopTrees: { count: 7, pct: 18.4 } }),
  });
  assert.equal(severeTree.score, 25);
  assert.equal(severeTree.risks.length, 1);
  assert.equal(severeTree.risks[0].bad, true);
  assert.equal(severeTree.risks[0].name, "Multi-hop sybil network");
  assert.match(severeTree.risks[0].says, /7 wallets.*2-hop funder.*18\.4%/);
  assertNoVendorMentions(severeTree);
});

test("scoreSafety flags synchronized buy waves at warning and severe thresholds", () => {
  // Below thresholds (count < 3 or pct < 3) should add zero risk.
  const twoWallets = scoreSafety({
    ...CLEAN_BASE,
    forensics: buildDetectiveForensics({ syncWaves: { count: 2, pct: 12 } }),
  });
  assert.equal(twoWallets.score, 0);
  assert.deepEqual(twoWallets.risks, []);

  const lowPct = scoreSafety({
    ...CLEAN_BASE,
    forensics: buildDetectiveForensics({ syncWaves: { count: 5, pct: 2.5 } }),
  });
  assert.equal(lowPct.score, 0);
  assert.deepEqual(lowPct.risks, []);

  // Warning tier: >= 3 wallets and 3%..9.99%.
  const warnWave = scoreSafety({
    ...CLEAN_BASE,
    forensics: buildDetectiveForensics({ syncWaves: { count: 4, pct: 7.2 } }),
  });
  assert.equal(warnWave.score, 10);
  assert.equal(warnWave.risks.length, 1);
  assert.equal(warnWave.risks[0].bad, false);
  assert.equal(warnWave.risks[0].name, "Synchronized buy wave");
  assert.match(warnWave.risks[0].says, /4 wallets.*7\.2%/);
  assertNoVendorMentions(warnWave);

  // Severe tier: >= 3 wallets and >= 10%.
  const severeWave = scoreSafety({
    ...CLEAN_BASE,
    forensics: buildDetectiveForensics({ syncWaves: { count: 6, pct: 14.8 } }),
  });
  assert.equal(severeWave.score, 20);
  assert.equal(severeWave.risks.length, 1);
  assert.equal(severeWave.risks[0].bad, true);
  assert.equal(severeWave.risks[0].name, "Synchronized buy wave");
  assert.match(severeWave.risks[0].says, /6 wallets.*14\.8%/);
  assertNoVendorMentions(severeWave);
});

test("scoreSafety flags creator funded via mixer (bad) or bridge (warn) across Hop-1 and Hop-2", () => {
  // Direct Hop-1 mixer funding -> bad: true
  const directMixer = scoreSafety({
    ...CLEAN_BASE,
    forensics: buildDetectiveForensics({
      creatorFunder: {
        address: "4AV2Qzp3N4c9RfzyEbNZs2wqWfW4EwKnnxFAZCndvfGh",
        label: "Privacy Cash",
        kind: "mixer",
        fundedSol: 3.5,
        fundedAt: 1_760_000_000,
        grandparent: null,
        grandparentLabel: null,
        grandparentKind: null,
      },
    }),
  });
  assert.equal(directMixer.score, 25);
  assert.equal(directMixer.risks.length, 1);
  assert.equal(directMixer.risks[0].bad, true);
  assert.equal(directMixer.risks[0].name, "Creator funded via mixer");
  assert.match(directMixer.risks[0].says, /Privacy Cash mixer/);
  assertNoVendorMentions(directMixer);

  // Hop-2 grandparent mixer funding (creator -> burner wallet -> Elusiv mixer) -> bad: true
  const hop2Mixer = scoreSafety({
    ...CLEAN_BASE,
    forensics: buildDetectiveForensics({
      creatorFunder: {
        address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
        label: null,
        kind: "wallet",
        fundedSol: 1.8,
        fundedAt: 1_760_000_100,
        grandparent: "4CgyHKuP6yi1vbmcdsArngEKcETR4nZupqYEMk2hEoQd",
        grandparentLabel: "Elusiv",
        grandparentKind: "mixer",
      },
    }),
  });
  assert.equal(hop2Mixer.score, 25);
  assert.equal(hop2Mixer.risks.length, 1);
  assert.equal(hop2Mixer.risks[0].bad, true);
  assert.equal(hop2Mixer.risks[0].name, "Creator funded via mixer");
  assert.match(hop2Mixer.risks[0].says, /Elusiv mixer/);
  assertNoVendorMentions(hop2Mixer);

  // Direct Hop-1 bridge funding -> warn (bad: false)
  const directBridge = scoreSafety({
    ...CLEAN_BASE,
    forensics: buildDetectiveForensics({
      creatorFunder: {
        address: "5ndLnEYqSFiA5yUFHo6LVZ1eWc6Rhh11K5CfJNkoHEPs",
        label: "FixedFloat",
        kind: "bridge",
        fundedSol: 2.1,
        fundedAt: 1_760_000_200,
        grandparent: null,
        grandparentLabel: null,
        grandparentKind: null,
      },
    }),
  });
  assert.equal(directBridge.score, 12);
  assert.equal(directBridge.risks.length, 1);
  assert.equal(directBridge.risks[0].bad, false);
  assert.equal(directBridge.risks[0].name, "Creator funded via bridge");
  assert.match(directBridge.risks[0].says, /FixedFloat/);
  assertNoVendorMentions(directBridge);

  // Hop-2 grandparent bridge funding -> warn (bad: false)
  const hop2Bridge = scoreSafety({
    ...CLEAN_BASE,
    forensics: buildDetectiveForensics({
      creatorFunder: {
        address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
        label: null,
        kind: "wallet",
        fundedSol: 2.1,
        fundedAt: 1_760_000_200,
        grandparent: "G2YxRa6wt1qePMwfJzdXZG62ej4qaTC7YURzuh2Lwd3t",
        grandparentLabel: "ChangeNOW",
        grandparentKind: "bridge",
      },
    }),
  });
  assert.equal(hop2Bridge.score, 12);
  assert.equal(hop2Bridge.risks.length, 1);
  assert.equal(hop2Bridge.risks[0].bad, false);
  assert.equal(hop2Bridge.risks[0].name, "Creator funded via bridge");
  assert.match(hop2Bridge.risks[0].says, /ChangeNOW/);
  assertNoVendorMentions(hop2Bridge);

  // Normal CEX / private wallet creator funder should not trigger mixer/bridge risk.
  const normalCex = scoreSafety({
    ...CLEAN_BASE,
    forensics: buildDetectiveForensics({
      creatorFunder: {
        address: "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9",
        label: "Binance",
        kind: "cex",
        fundedSol: 5,
        fundedAt: 1_760_000_300,
        grandparent: null,
        grandparentLabel: null,
        grandparentKind: null,
      },
    }),
  });
  assert.equal(normalCex.score, 0);
  assert.deepEqual(normalCex.risks, []);

  // Combined severe 2-hop sybil + sync wave + mixer-funded creator all stack and sort cleanly.
  const combined = scoreSafety({
    ...CLEAN_BASE,
    forensics: buildDetectiveForensics({
      multiHopTrees: { count: 5, pct: 15 }, // +25 bad
      syncWaves: { count: 4, pct: 11 }, // +20 bad
      creatorFunder: {
        address: "4AV2Qzp3N4c9RfzyEbNZs2wqWfW4EwKnnxFAZCndvfGh",
        label: "Privacy Cash",
        kind: "mixer",
        fundedSol: 4,
        fundedAt: 1_760_000_000,
        grandparent: null,
        grandparentLabel: null,
        grandparentKind: null,
      }, // +25 bad
    }),
  });
  assert.equal(combined.score, 70);
  assert.equal(combined.risks.length, 3);
  assert.ok(combined.risks.every((r) => r.bad === true));
  assertNoVendorMentions(combined);
});
