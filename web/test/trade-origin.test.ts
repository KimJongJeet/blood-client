import assert from "node:assert/strict";
import test from "node:test";
import { readOurTrades } from "../src/lib/ours-read.ts";
import {
  describeTradeOrigin,
  MASK_KIND,
  maskProofShort,
  ORIGIN,
  summarizeWalletTerminals,
  TERMINAL_META,
  terminalMeta,
  toMaskKindCode,
  toOriginCode,
  type MaskKindCode,
  type TerminalTier,
  type TradeOriginCode,
} from "../src/lib/trade-origin.ts";

const SIG = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const TRADER = "7LCZckF6XXGQ1hDY6HFXBKWAtiUgL9QY5vj1C4Bn1Qjj";
const VALID_NON_DIRECT_TIERS = new Set<TerminalTier>(["terminal", "aggregator", "bot"]);

test("toOriginCode and toMaskKindCode clamp invalid or out-of-range values to 0", () => {
  assert.equal(toOriginCode(ORIGIN.AXIOM), ORIGIN.AXIOM);
  assert.equal(toOriginCode(ORIGIN.CUSTOM_BOT), ORIGIN.CUSTOM_BOT);
  assert.equal(toOriginCode(-1), ORIGIN.NONE);
  assert.equal(toOriginCode(99), ORIGIN.NONE);
  assert.equal(toOriginCode(1.5), ORIGIN.NONE);
  assert.equal(toOriginCode("2"), ORIGIN.NONE);
  assert.equal(toMaskKindCode(MASK_KIND.CUSTOM_WRAPPER), MASK_KIND.CUSTOM_WRAPPER);
  assert.equal(toMaskKindCode(6), MASK_KIND.NONE);
  assert.equal(toMaskKindCode(-1), MASK_KIND.NONE);
  assert.equal(toMaskKindCode(null), MASK_KIND.NONE);
});

test("all 19 non-NONE terminal codes (1..19) have distinct id, non-empty metadata, hex color, and valid tier", () => {
  const nonNoneCodes = Object.values(ORIGIN)
    .filter((code): code is Exclude<TradeOriginCode, 0> => code !== ORIGIN.NONE)
    .sort((a, b) => a - b);

  assert.equal(nonNoneCodes.length, 19);
  assert.deepEqual(
    nonNoneCodes,
    Array.from({ length: 19 }, (_, idx) => idx + 1),
  );

  assert.equal(terminalMeta(ORIGIN.NONE), null);
  assert.equal(terminalMeta(null), null);
  assert.equal(terminalMeta(99), null);

  const seenIds = new Set<string>();
  for (const code of nonNoneCodes) {
    const meta = terminalMeta(code);
    assert.ok(meta, `Missing TerminalMeta for code ${code}`);
    assert.equal(meta, TERMINAL_META[code]);
    assert.equal(meta.code, code);
    assert.ok(meta.id.trim().length > 0, `Empty id for code ${code}`);
    assert.equal(seenIds.has(meta.id), false, `Duplicate terminal id "${meta.id}" on code ${code}`);
    seenIds.add(meta.id);
    assert.ok(meta.name.trim().length > 0, `Empty name for code ${code}`);
    assert.ok(meta.shortName.trim().length > 0, `Empty shortName for code ${code}`);
    assert.match(meta.color, /^#[0-9a-f]{6}$/i, `Invalid hex color "${meta.color}" for code ${code}`);
    assert.ok(VALID_NON_DIRECT_TIERS.has(meta.tier), `Unexpected tier "${meta.tier}" for code ${code}`);

    const honest = describeTradeOrigin(code, ORIGIN.NONE, MASK_KIND.NONE);
    assert.ok(honest, `describeTradeOrigin returned null for code ${code}`);
    assert.equal(honest.isMasked, false);
    assert.equal(honest.real, meta);
    assert.equal(honest.masked, null);
    assert.equal(honest.maskKind, MASK_KIND.NONE);
    assert.ok(honest.summary.trim().length > 0);
    assert.ok(honest.proof.trim().length > 0);
  }
});

test("ORIGIN.PADRE (8) and ORIGIN.CUSTOM_BOT (19) have distinct names, tiers, and summaries", () => {
  assert.equal(ORIGIN.PADRE, 8);
  assert.equal(ORIGIN.CUSTOM_BOT, 19);

  const padre = describeTradeOrigin(ORIGIN.PADRE, ORIGIN.NONE, MASK_KIND.NONE);
  const customBot = describeTradeOrigin(ORIGIN.CUSTOM_BOT, ORIGIN.NONE, MASK_KIND.NONE);

  assert.ok(padre);
  assert.ok(customBot);
  assert.notEqual(padre.real.id, customBot.real.id);
  assert.notEqual(padre.real.name, customBot.real.name);
  assert.equal(padre.real.name, "Padre");
  assert.equal(customBot.real.name, "Custom Bot");
  assert.equal(padre.real.tier, "terminal");
  assert.equal(customBot.real.tier, "bot");
  assert.equal(padre.summary, "Executed via Padre");
  assert.equal(customBot.summary, "Private / Custom Bot");
  assert.equal(padre.isMasked, false);
  assert.equal(customBot.isMasked, false);
  assert.match(padre.proof, /Verified on-chain terminal execution/i);
  assert.match(customBot.proof, /unrecognized private program wrapper/i);
});

test("all 5 MASK_KIND codes produce distinct non-empty forensic proof strings", () => {
  const kinds: readonly MaskKindCode[] = [
    MASK_KIND.DUST_FEE,
    MASK_KIND.UNUSED_KEY,
    MASK_KIND.ROUTER_CONFLICT,
    MASK_KIND.SELF_DECOY,
    MASK_KIND.CUSTOM_WRAPPER,
  ];
  assert.deepEqual(kinds, [1, 2, 3, 4, 5]);

  const fallback = maskProofShort(MASK_KIND.NONE, "GMGN");
  assert.ok(fallback.trim().length > 0);

  const seen = new Set<string>([fallback]);
  for (const kind of kinds) {
    const proof = maskProofShort(kind, "GMGN");
    assert.ok(proof.trim().length > 0, `Empty proof for maskKind ${kind}`);
    assert.ok(proof.includes("GMGN"), `Proof for maskKind ${kind} should reference decoy name`);
    assert.equal(seen.has(proof), false, `Duplicate forensic proof string for maskKind ${kind}: "${proof}"`);
    seen.add(proof);
  }
  assert.equal(seen.size, 6);
});

test("describeTradeOrigin distinguishes honest terminals from caught masking spoofs including live mainnet cases", () => {
  assert.equal(describeTradeOrigin(ORIGIN.NONE, ORIGIN.NONE, MASK_KIND.NONE), null);

  const honest = describeTradeOrigin(ORIGIN.AXIOM, ORIGIN.NONE, MASK_KIND.NONE);
  assert.ok(honest);
  assert.equal(honest.isMasked, false);
  assert.equal(honest.real.name, "Axiom");
  assert.equal(honest.summary, "Executed via Axiom");

  const blood = describeTradeOrigin(ORIGIN.BLOOD, ORIGIN.NONE, MASK_KIND.NONE);
  assert.ok(blood);
  assert.equal(blood.isMasked, false);
  assert.match(blood.proof, /0% platform fee/);

  const masked = describeTradeOrigin(ORIGIN.BLOOM, ORIGIN.PHOTON, MASK_KIND.DUST_FEE);
  assert.ok(masked);
  assert.equal(masked.isMasked, true);
  assert.equal(masked.real.name, "Bloom");
  assert.equal(masked.masked?.shortName, "Photon");
  assert.equal(masked.summary, "Real: Bloom · Masked as Photon");
  assert.match(masked.proof, /flat\/dust decoy/i);

  // Real mainnet case 1: Private Custom Bot spoofing GMGN via dust/flat decoy fee transfer.
  const customBotGmgn = describeTradeOrigin(ORIGIN.CUSTOM_BOT, ORIGIN.GMGN, MASK_KIND.DUST_FEE);
  assert.ok(customBotGmgn);
  assert.equal(customBotGmgn.isMasked, true);
  assert.equal(customBotGmgn.real.code, ORIGIN.CUSTOM_BOT);
  assert.equal(customBotGmgn.real.name, "Custom Bot");
  assert.equal(customBotGmgn.real.tier, "bot");
  assert.equal(customBotGmgn.masked?.code, ORIGIN.GMGN);
  assert.equal(customBotGmgn.masked?.name, "GMGN");
  assert.equal(customBotGmgn.masked?.shortName, "GMGN");
  assert.equal(customBotGmgn.maskKind, MASK_KIND.DUST_FEE);
  assert.equal(customBotGmgn.summary, "Real: Custom Bot · Masked as GMGN");
  assert.equal(customBotGmgn.proof, "Flat/dust decoy transfer → GMGN fee wallet");

  // Real mainnet case 2: Private Custom Bot spoofing Maestro via injected unused account key.
  const customBotMaestro = describeTradeOrigin(ORIGIN.CUSTOM_BOT, ORIGIN.MAESTRO, MASK_KIND.UNUSED_KEY);
  assert.ok(customBotMaestro);
  assert.equal(customBotMaestro.isMasked, true);
  assert.equal(customBotMaestro.real.code, ORIGIN.CUSTOM_BOT);
  assert.equal(customBotMaestro.real.name, "Custom Bot");
  assert.equal(customBotMaestro.real.tier, "bot");
  assert.equal(customBotMaestro.masked?.code, ORIGIN.MAESTRO);
  assert.equal(customBotMaestro.masked?.name, "Maestro");
  assert.equal(customBotMaestro.masked?.shortName, "Maestro");
  assert.equal(customBotMaestro.maskKind, MASK_KIND.UNUSED_KEY);
  assert.equal(customBotMaestro.summary, "Real: Custom Bot · Masked as Maestro");
  assert.equal(customBotMaestro.proof, "Unused Maestro account key injected (0 SOL fee)");

  // Decoy without explicit real origin resolves to Custom Bot cleanly.
  const implicitBot = describeTradeOrigin(ORIGIN.NONE, ORIGIN.GMGN, MASK_KIND.DUST_FEE);
  assert.ok(implicitBot);
  assert.equal(implicitBot.isMasked, true);
  assert.equal(implicitBot.real.code, ORIGIN.CUSTOM_BOT);
  assert.equal(implicitBot.masked?.code, ORIGIN.GMGN);

  // Matching real and masked codes never report a false spoof.
  const selfSame = describeTradeOrigin(ORIGIN.PADRE, ORIGIN.PADRE, MASK_KIND.DUST_FEE);
  assert.ok(selfSame);
  assert.equal(selfSame.isMasked, false);
  assert.equal(selfSame.masked, null);
  assert.equal(selfSame.maskKind, MASK_KIND.NONE);
});

test("summarizeWalletTerminals aggregates multiple trades, sorts primary terminals by count, and preserves distinct mask events", () => {
  const empty = summarizeWalletTerminals([{ origin: ORIGIN.NONE, masked: ORIGIN.NONE, maskKind: MASK_KIND.NONE }]);
  assert.equal(empty.primary, null);
  assert.deepEqual(empty.terminals, []);
  assert.deepEqual(empty.maskEvents, []);
  assert.equal(empty.maskedCount, 0);

  const summary = summarizeWalletTerminals([
    { origin: ORIGIN.AXIOM, masked: ORIGIN.NONE, maskKind: MASK_KIND.NONE },
    { origin: ORIGIN.PADRE, masked: ORIGIN.NONE, maskKind: MASK_KIND.NONE },
    { origin: ORIGIN.CUSTOM_BOT, masked: ORIGIN.GMGN, maskKind: MASK_KIND.DUST_FEE },
    { origin: ORIGIN.PADRE, masked: ORIGIN.NONE, maskKind: MASK_KIND.NONE },
    { origin: ORIGIN.CUSTOM_BOT, masked: ORIGIN.GMGN, maskKind: MASK_KIND.DUST_FEE },
    { origin: ORIGIN.CUSTOM_BOT, masked: ORIGIN.MAESTRO, maskKind: MASK_KIND.UNUSED_KEY },
    { origin: ORIGIN.CUSTOM_BOT, masked: ORIGIN.GMGN, maskKind: MASK_KIND.ROUTER_CONFLICT },
    { origin: ORIGIN.PADRE, masked: ORIGIN.NONE, maskKind: MASK_KIND.NONE },
    { origin: ORIGIN.BLOOM, masked: ORIGIN.NONE, maskKind: MASK_KIND.NONE },
    { origin: ORIGIN.NONE, masked: ORIGIN.NONE, maskKind: MASK_KIND.NONE },
  ]);

  // Real counts: CUSTOM_BOT=4, PADRE=3, AXIOM=1 (code 2), BLOOM=1 (code 7).
  assert.equal(summary.primary?.code, ORIGIN.CUSTOM_BOT);
  assert.deepEqual(
    summary.terminals.map(({ terminal, count }) => [terminal.code, count]),
    [
      [ORIGIN.CUSTOM_BOT, 4],
      [ORIGIN.PADRE, 3],
      [ORIGIN.AXIOM, 1],
      [ORIGIN.BLOOM, 1],
    ],
  );

  // 4 total masked trades grouped into 3 distinct (real, decoy, maskKind) episodes.
  assert.equal(summary.maskedCount, 4);
  assert.equal(summary.maskEvents.length, 3);
  assert.equal(summary.maskEvents[0].real.code, ORIGIN.CUSTOM_BOT);
  assert.equal(summary.maskEvents[0].decoy.code, ORIGIN.GMGN);
  assert.equal(summary.maskEvents[0].maskKind, MASK_KIND.DUST_FEE);
  assert.equal(summary.maskEvents[0].count, 2);
  assert.equal(summary.maskEvents[0].proof, "Flat/dust decoy transfer → GMGN fee wallet");

  const secondaryKeys = new Set(
    summary.maskEvents.slice(1).map((ev) => `${ev.real.code}:${ev.decoy.code}:${ev.maskKind}:${ev.count}`),
  );
  assert.deepEqual(
    secondaryKeys,
    new Set([
      `${ORIGIN.CUSTOM_BOT}:${ORIGIN.MAESTRO}:${MASK_KIND.UNUSED_KEY}:1`,
      `${ORIGIN.CUSTOM_BOT}:${ORIGIN.GMGN}:${MASK_KIND.ROUTER_CONFLICT}:1`,
    ]),
  );
});

test("readOurTrades parses trailing v4 origin/masked/maskKind fields (row[9..11]) and stays compatible with legacy 9-element rows", () => {
  const parsed = readOurTrades({
    at: 1_800_000_000,
    since: 1_799_990_000,
    sol: 150,
    whole: 1,
    trades: [
      [14, SIG, 1_800_000_003, 1, 300, 2.0, 2000, 0.15, TRADER, ORIGIN.CUSTOM_BOT, ORIGIN.GMGN, MASK_KIND.DUST_FEE],
      [13, SIG, 1_800_000_002, 0, 225, 1.5, 1500, 0.15, TRADER, ORIGIN.CUSTOM_BOT, ORIGIN.MAESTRO, MASK_KIND.UNUSED_KEY],
      [12, SIG, 1_800_000_001, 1, 150, 1.0, 1000, 0.15, TRADER, ORIGIN.PADRE, ORIGIN.NONE, MASK_KIND.NONE],
      [11, SIG, 1_800_000_000, 1, 150, 1.0, 1000, 0.15, TRADER, ORIGIN.BLOOM, ORIGIN.PHOTON, MASK_KIND.DUST_FEE],
      [10, SIG, 1_799_999_990, 0, 75, 0.5, 500, 0.15, TRADER],
      [9, SIG, 1_799_999_980, 1, 50, 0.33, 333, 0.15, TRADER, 99, -1, 9],
    ],
  });

  assert.ok(parsed);
  assert.equal(parsed.trades.length, 6);

  assert.equal(parsed.trades[0].origin, ORIGIN.CUSTOM_BOT);
  assert.equal(parsed.trades[0].masked, ORIGIN.GMGN);
  assert.equal(parsed.trades[0].maskKind, MASK_KIND.DUST_FEE);

  assert.equal(parsed.trades[1].origin, ORIGIN.CUSTOM_BOT);
  assert.equal(parsed.trades[1].masked, ORIGIN.MAESTRO);
  assert.equal(parsed.trades[1].maskKind, MASK_KIND.UNUSED_KEY);

  assert.equal(parsed.trades[2].origin, ORIGIN.PADRE);
  assert.equal(parsed.trades[2].masked, undefined);
  assert.equal(parsed.trades[2].maskKind, undefined);

  assert.equal(parsed.trades[3].origin, ORIGIN.BLOOM);
  assert.equal(parsed.trades[3].masked, ORIGIN.PHOTON);
  assert.equal(parsed.trades[3].maskKind, MASK_KIND.DUST_FEE);

  // Legacy 9-element row omits origin/masked/maskKind.
  assert.equal(parsed.trades[4].origin, undefined);
  assert.equal(parsed.trades[4].masked, undefined);
  assert.equal(parsed.trades[4].maskKind, undefined);

  // Out-of-range trailing codes clamp cleanly to NONE (omitted).
  assert.equal(parsed.trades[5].origin, undefined);
  assert.equal(parsed.trades[5].masked, undefined);
  assert.equal(parsed.trades[5].maskKind, undefined);
});
