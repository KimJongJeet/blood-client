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
  launch?: NonNullable<ForensicsReport["launch"]>;
  /** What each group of wallets that belong together holds. */
  groups?: number[];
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
    clusteredPct: (overrides.groups ?? []).reduce((sum, held) => sum + held, 0),
    clusters: (overrides.groups ?? []).map((totalPct, i) => ({ id: i + 1, kind: "transfer" as const, label: `Group ${i + 1}`, root: null, wallets: [], totalPct, count: 2 })),
    nodes: [],
    edges: [],
    launch: overrides.launch ?? null,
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

test("a launch bundle weighs as much as is left of it", () => {
  const scored = (launch: NonNullable<ForensicsReport["launch"]>) => {
    const left = launch.held + launch.passed;
    return scoreSafety({ ...CLEAN_BASE, forensics: buildDetectiveForensics({ launch, groups: [left] }) });
  };

  // Next to nothing was bought together, and it is sold.
  const tiny = scored({ groups: 1, wallets: 2, took: 1.4, held: 0, passed: 0 });
  assert.equal(tiny.score, 0);
  assert.deepEqual(tiny.risks, []);

  // Much was bundled, but nobody can sell it any more.
  const sold = scored({ groups: 3, wallets: 9, took: 30, held: 0, passed: 0 });
  assert.equal(sold.score, 5);
  assert.deepEqual(sold.risks, [{ name: "Launch was bundled", bad: false, says: "9 wallets bundled 30% of supply at the launch. They have sold all of it." }]);

  const some = scored({ groups: 1, wallets: 4, took: 12, held: 3.1, passed: 0 });
  assert.equal(some.score, 10);
  assert.deepEqual(some.risks.map(({ name, bad }) => [name, bad]), [["Launch bundle still holds", false]]);
  assert.match(some.risks[0].says, /4 wallets bundled 12% of supply at the launch\. They hold 3\.1% now\./);

  // Whoever got the coins from those who bundled holds them for them.
  const passed = scored({ groups: 1, wallets: 4, took: 12, held: 3, passed: 6.5 });
  assert.equal(passed.score, 18);
  assert.equal(passed.risks[0].bad, true);
  assert.match(passed.risks[0].says, /They hold 3% now, and 6\.5% lies with wallets they sent coins to\./);

  const all = scored({ groups: 2, wallets: 12, took: 27, held: 24, passed: 0 });
  assert.equal(all.score, 30);
  assert.equal(all.risks[0].bad, true);
  assertNoVendorMentions(all);
});

test("linked wallets count beside the launch bundle, and never twice", () => {
  const scored = (groups: number[], launch?: NonNullable<ForensicsReport["launch"]>) => scoreSafety({ ...CLEAN_BASE, forensics: buildDetectiveForensics({ groups, launch }) });

  assert.deepEqual(scored([2, 1.9]).risks, []);

  const few = scored([3, 3.5]);
  assert.equal(few.score, 6);
  assert.deepEqual(few.risks, [{ name: "Linked wallets", bad: false, says: "2 groups of wallets that belong together hold 6.5% of supply." }]);

  const many = scored([14.5]);
  assert.equal(many.score, 12);
  assert.match(many.risks[0].says, /^1 group of wallets that belong together holds 14\.5% of supply\.$/);

  const most = scored([20, 13.2]);
  assert.equal(most.score, 25);
  assert.equal(most.risks[0].bad, true);

  // The first group is the launch bundle: what it holds is said once.
  const both = scored([24, 5], { groups: 1, wallets: 6, took: 26, held: 24, passed: 0 });
  assert.equal(both.score, 36);
  assert.deepEqual(both.risks.map(({ name }) => name), ["Launch bundle still holds", "Linked wallets"]);
  assert.match(both.risks[1].says, /^1 group .* holds 5% of supply\.$/);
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

  // A bundle that still holds, linked wallets and a creator paid by a mixer all stack and sort cleanly.
  const combined = scoreSafety({
    ...CLEAN_BASE,
    forensics: buildDetectiveForensics({
      launch: { groups: 1, wallets: 5, took: 22, held: 21, passed: 0 }, // +30 bad
      groups: [21, 26], // +25 bad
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
  assert.equal(combined.score, 80);
  assert.equal(combined.risks.length, 3);
  assert.ok(combined.risks.every((r) => r.bad === true));
  assertNoVendorMentions(combined);
});
