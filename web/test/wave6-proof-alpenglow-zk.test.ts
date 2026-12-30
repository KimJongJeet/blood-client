import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, "..");
const REPO_ROOT = resolve(WEB_ROOT, "..");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const DINGBAT_RE = /[\u2600-\u27BF]/u;
const PRIVATE_HOST_RE = /\bfly\.dev\b|\bflycast\b|\.[a-z0-9-]+\.internal\b/i;

function readRepoFile(relFromRepo: string): string {
  return readFileSync(resolve(REPO_ROOT, relFromRepo), "utf8");
}

function readWebFile(relFromWeb: string): string {
  return readFileSync(resolve(WEB_ROOT, relFromWeb), "utf8");
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[\s;{(,])\/\/.*$/gm, "$1");
}

function findLeakedIpv4(source: string): string[] {
  const matches = source.matchAll(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g);
  const found: string[] = [];
  for (const m of matches) {
    const full = m[0];
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (!octets.every((n) => n >= 0 && n <= 255)) continue;
    const start = m.index ?? 0;
    const end = start + full.length;
    const prev = source[start - 1] ?? "";
    const next = source[end] ?? "";
    if (prev === "." || next === ".") continue;
    found.push(full);
  }
  return found;
}

async function loadPureSection<T>(relFromWeb: string): Promise<T> {
  const source = readWebFile(relFromWeb);
  const startMarker = "// --- PURE_TESTABLE_BEGIN ---";
  const endMarker = "// --- PURE_TESTABLE_END ---";
  const startIdx = source.indexOf(startMarker);
  const endIdx = source.indexOf(endMarker);
  assert.ok(startIdx !== -1 && endIdx > startIdx, `${relFromWeb} must delimit pure testable section`);

  const slice = source.slice(startIdx + startMarker.length, endIdx);
  const { outputText, diagnostics } = ts.transpileModule(slice, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    reportDiagnostics: true,
  });

  const errors = (diagnostics ?? []).filter(
    (d) => d.category === ts.DiagnosticCategory.Error,
  );
  assert.equal(errors.length, 0, `Transpiling ${relFromWeb} pure section produced TS errors`);

  const dataUrl = `data:text/javascript;base64,${Buffer.from(outputText, "utf8").toString("base64")}`;
  return (await import(dataUrl)) as T;
}

interface AlpenglowPureModule {
  ROTOR_TOTAL_SHREDS: number;
  ROTOR_REQUIRED_SHREDS: number;
  normalizeAlpenglowSnapshot: (
    alpenglowRaw: unknown,
    liveRaw: unknown,
    scheduleRaw: unknown,
  ) => {
    source: "alpenglow" | "live-schedule-fallback";
    slot: number;
    blsValidatorsLoaded: number;
    medianTurbineMs: number;
    medianRotorMs: number;
    recentSlots: Array<{ slot: number; turbineMs: number; rotorMs: number }>;
  };
}

interface ZkPureModule {
  ZK_STATUS_API_URL: string;
  readTrees: (status: unknown) => Array<{ address: string; kind: string; leaves: number; filled: number | null; height: number; root: string; slot: number }>;
}

const alpenglowMod = await loadPureSection<AlpenglowPureModule>(
  "src/components/alpenglow/AlpenglowClient.tsx",
);
const zkMod = await loadPureSection<ZkPureModule>("src/components/zk/ZkClient.tsx");

// ---------------------------------------------------------------------------
// 1. Alpenglow: what the node measured, and what it did not
// ---------------------------------------------------------------------------

test("AlpenglowClient reads what /v1/alpenglow measured, and invents no slots without it", () => {
  assert.equal(alpenglowMod.ROTOR_TOTAL_SHREDS, 64);
  assert.equal(alpenglowMod.ROTOR_REQUIRED_SHREDS, 32);

  // Native /v1/alpenglow normalization (including exact node/rotor.blood nested rotor payload)
  const snap = alpenglowMod.normalizeAlpenglowSnapshot(
    {
      epoch: 825,
      blsValidatorsLoaded: 1410,
      totalStake: 390_000_000_000_000_000,
      subgroupVerified: 1410,
      fastFinalized: 950,
      slowFinalized: 42,
      rotor: {
        gamma: 32,
        totalShreds: 64,
        medianTurbineMs: 280,
        medianRotorMs: 88,
        slots: [{ slot: 356_600_100, turbineMs: 280, rotorMs: 88, uniqueRelays: 58 }],
      },
    },
    null,
    null,
  );
  assert.equal(snap.source, "alpenglow");
  assert.equal(snap.blsValidatorsLoaded, 1410);
  assert.equal(snap.medianTurbineMs, 280);
  assert.equal(snap.medianRotorMs, 88);
  assert.equal(snap.recentSlots.length, 1);

  // Fallback to /v1/live + /v1/schedule MUST NOT fabricate synthetic Rotor slots
  const fb = alpenglowMod.normalizeAlpenglowSnapshot(
    null,
    { slot: 356_600_200, nodes: 1388, rtt: 12 },
    { leaders: ["Vote111111111111111111111111111111111111111"] },
  );
  assert.equal(fb.source, "live-schedule-fallback");
  assert.equal(fb.slot, 356_600_200);
  assert.equal(fb.recentSlots.length, 0);
});

// ---------------------------------------------------------------------------
// 2. Light's trees, as they lie on the chain
// ---------------------------------------------------------------------------

test("readTrees takes only trees that the node has read out of Light's accounts, the largest first", () => {
  assert.equal(zkMod.ZK_STATUS_API_URL, "https://rpc.bloodclient.app/v1/zk/status");
  const small = { tree: "amt2kaJA14v3urZbZvnc5v2np8jqvc4Z8zDep5wbtzx", kind: "address_v2", root: "2gUUxzpvkSHWRNJzxXRwLugkPpRi54kGMALC3RXQC6pa", rootSource: "onchain_light_v2_batched_address", leafCount: 4_739_501, seq: 18_958, height: 40, slot: 487_867_869 };
  const large = { tree: "smt1NamzXdq4AMqS2fS2F1i5KTYPZRhoHgWx38d8WsT", kind: "state_v1", root: "TwWaiDvektaoLDYdoZxTTV4fwV9BXPUgDay4XFdETdx", rootSource: "onchain_light_v1_state", leafCount: 60_124_246, seq: 60_405_191, height: 26, slot: 487_868_769 };

  const trees = zkMod.readTrees({ trees: [small, large] });
  assert.deepEqual(trees[0], { address: large.tree, kind: "Accounts V1", root: large.root, leaves: 60_124_246, filled: 59_843_301, height: 26, slot: 487_868_769 });
  assert.deepEqual([trees.length, trees[1].kind, trees[1].height, trees[1].filled], [2, "Addresses V2", 40, null]);

  // A root that is not there, or that does not come from the chain, is no tree.
  assert.equal(zkMod.readTrees({ trees: [{ ...large, root: null, rootSource: "account too short" }, { ...small, rootSource: "computed" }] }).length, 0);
  for (const nothing of [null, undefined, {}, { trees: null }, { trees: [null, 7, {}] }]) assert.deepEqual(zkMod.readTrees(nothing), []);
});

// ---------------------------------------------------------------------------
// 3. Header.tsx MORE Wiring & Strict Hygiene Guard across ALL Wave 6 Files
// ---------------------------------------------------------------------------

test("Header.tsx keeps MAIN minimal and places /verify-rpc, /alpenglow, /zk cleanly inside MORE", () => {
  const src = readWebFile("src/components/Header.tsx");
  const code = stripComments(src);

  const mainMatch = /const\s+MAIN(?:\s*:\s*Entry\[\])?\s*=\s*\[([\s\S]*?)\];/.exec(code);
  const moreMatch = /const\s+MORE(?:\s*:\s*\[string,\s*Entry\[\]\][\s\S]*?)?=\s*\[([\s\S]*?)\];/.exec(code);
  assert.ok(mainMatch, "Header.tsx must define MAIN");
  assert.ok(moreMatch, "Header.tsx must define MORE");

  for (const route of ["/verify-rpc", "/alpenglow", "/zk"] as const) {
    assert.equal(
      mainMatch[1].includes(`"${route}"`) || mainMatch[1].includes(`'${route}'`),
      false,
      `Top-level MAIN nav must NOT include ${route}`,
    );
    assert.ok(
      moreMatch[1].includes(`"${route}"`) || moreMatch[1].includes(`'${route}'`),
      `MORE dropdown in Header.tsx must include ${route}`,
    );
  }
});

test("all Wave 6 owned files exist, enforce zero emojis, zero decorative pills, zero IPv4 leaks, and honest cryptography", () => {
  const webOwned = [
    "src/app/verify-rpc/page.tsx",
    "src/lib/verify-page.ts",
    "src/app/alpenglow/page.tsx",
    "src/components/alpenglow/AlpenglowClient.tsx",
    "src/app/zk/page.tsx",
    "src/components/zk/ZkClient.tsx",
  ] as const;

  const pkgOwned = [
    "packages/verify/package.json",
    "packages/verify/index.ts",
    "packages/verify/verify.test.ts",
    "packages/verify/README.md",
  ] as const;

  for (const rel of webOwned) {
    const abs = resolve(WEB_ROOT, rel);
    assert.equal(existsSync(abs), true, `Expected file to exist: web/${rel}`);
    const raw = readFileSync(abs, "utf8");
    const code = stripComments(raw);

    assert.equal(EMOJI_RE.exec(raw), null, `web/${rel} must contain ZERO emojis`);
    assert.equal(DINGBAT_RE.exec(raw), null, `web/${rel} must contain ZERO dingbats`);
    assert.equal(PRIVATE_HOST_RE.exec(raw), null, `web/${rel} must not leak private hostnames`);
    assert.deepEqual(findLeakedIpv4(raw), [], `web/${rel} must contain ZERO IPv4 literals`);
    assert.doesNotMatch(
      code,
      /\brounded-full\b/,
      `web/${rel} must NOT render decorative rounded-full pill badges or status dots`,
    );
  }

  if (existsSync(resolve(REPO_ROOT, "packages/verify"))) {
    for (const rel of pkgOwned) {
      const abs = resolve(REPO_ROOT, rel);
      assert.equal(existsSync(abs), true, `Expected file to exist: ${rel}`);
      const raw = readRepoFile(rel);

      assert.equal(EMOJI_RE.exec(raw), null, `${rel} must contain ZERO emojis`);
      assert.equal(DINGBAT_RE.exec(raw), null, `${rel} must contain ZERO dingbats`);
      assert.equal(PRIVATE_HOST_RE.exec(raw), null, `${rel} must not leak private hostnames`);
      assert.deepEqual(findLeakedIpv4(raw), [], `${rel} must contain ZERO IPv4 literals`);
    }

    // Verify zero npm dependencies in packages/verify/package.json
    const pkgJson = JSON.parse(readRepoFile("packages/verify/package.json")) as {
      name: string;
      dependencies?: Record<string, string>;
    };
    assert.equal(pkgJson.name, "@bloodclient/verify");
    assert.deepEqual(pkgJson.dependencies ?? {}, {});
  }

  const alpSrc = readWebFile("src/components/alpenglow/AlpenglowClient.tsx");
  assert.ok(alpSrc.includes("https://rpc.bloodclient.app/v1/alpenglow"));
  // The fires are the relays, and the village needs as many pieces as the erasure code does.
  assert.ok(alpSrc.includes("new Beacons(ROTOR_TOTAL_SHREDS, ROTOR_REQUIRED_SHREDS)"));

  const zkSrc = readWebFile("src/components/zk/ZkClient.tsx");
  assert.ok(zkSrc.includes("https://rpc.bloodclient.app/v1/zk/status"));
});
