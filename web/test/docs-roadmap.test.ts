import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ART, GRID } from "../src/lib/docs/art.ts";
import { beside, CHAPTERS, chapterOf, groups, hrefOf, search } from "../src/lib/docs/chapters.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, "..");

const LEGACY_PARTS: Record<string, readonly string[]> = {
  "": ["machine", "verified", "loop", "block", "next"],
  joining: ["hello", "question", "answer", "identity", "sockets"],
  gossip: ["first-talk", "packets", "pull", "filter", "ping", "contact", "sieve", "budget"],
  repair: ["slot", "first", "helpers", "request", "filling"],
  shreds: ["map", "kinds", "flags", "refused"],
  proof: ["tree", "hashes", "code", "cost"],
  "block-id": ["sets", "gate", "id", "ending", "heir"],
  entries: ["chain", "order", "entry", "marks", "transactions", "flaws"],
  leader: ["whose", "order", "covers", "strict", "open"],
  limits: ["tables", "attacks", "open", "budget", "cost"],
  amm: ["accounts", "state", "first", "later", "books", "five"],
  "amm-fees": ["curve", "split", "integers", "rounding", "size", "quote"],
  "amm-safety": ["accounts", "mints", "last", "faults", "checked"],
  sbpf: ["road", "runtime", "function", "wide", "memory", "calls", "units"],
};

const NEW_CHAPTER_SPECS: Record<
  string,
  { file: string; component: string; parts: readonly string[] }
> = {
  quic: {
    file: "src/components/docs/chapters/QuicWritePath.tsx",
    component: "QuicWritePath",
    parts: ["architecture", "handshake", "schedule", "packet", "telemetry"],
  },
  "svm-state": {
    file: "src/components/docs/chapters/SvmAndState.tsx",
    component: "SvmAndState",
    parts: ["tiers", "sbpf", "rocksdb", "ingestion", "hydration"],
  },
  "rpc-api": {
    file: "src/components/docs/chapters/BloodRpcApi.tsx",
    component: "BloodRpcApi",
    parts: ["endpoints", "methods", "fees", "websocket", "quickstart"],
  },
  "jito-mev": {
    file: "src/components/docs/chapters/JitoMevShield.tsx",
    component: "JitoMevShield",
    parts: ["relay", "simulate", "shield", "dryrun", "tips"],
  },
  forensics: {
    file: "src/components/docs/chapters/ForensicsEngine.tsx",
    component: "ForensicsEngine",
    parts: ["ancestry", "clusters", "spoofs", "xray", "screener"],
  },
};

interface RoadModule {
  STEPS: { name: string; says: string; done?: boolean }[];
  ROADMAP_METRICS?: readonly { label: string; value: string; sub: string; tone: string }[];
  ROADMAP_PHASES?: readonly {
    id: string;
    code: string;
    title: string;
    status: string;
    deliverables: readonly {
      id: string;
      title: string;
      links: readonly { label: string; href: string; kind: string }[];
    }[];
  }[];
  paintRoad: (
    field: { width: number; height: number; dot: (x: number, y: number, ink: number) => void },
    seconds: number,
    stations: number[],
  ) => void;
}

type ResolveHook = (
  specifier: string,
  context: { parentURL?: string },
  nextResolve: (specifier: string, context: { parentURL?: string }) => unknown,
) => unknown;

let roadModulePromise: Promise<RoadModule> | null = null;
let roadHooksRegistered = false;

/**
 * Loads `web/src/lib/road.ts` under Node's native TypeScript runner by stubbing its `./pixels`
 * import (which uses TypeScript parameter properties outside strip-only mode).
 */
function loadRoadModule(): Promise<RoadModule> {
  if (!roadHooksRegistered) {
    roadHooksRegistered = true;
    const registerHooks = (
      nodeModule as typeof nodeModule & {
        registerHooks?: (hooks: { resolve?: ResolveHook }) => void;
      }
    ).registerHooks;
    registerHooks?.({
      resolve(specifier, context, nextResolve) {
        if (specifier === "./pixels" && context.parentURL?.endsWith("/road.ts")) {
          return {
            shortCircuit: true,
            url: "data:text/javascript,export const CLEAR=0;export const mix=(n)=>Math.round(n);export const noise=(n)=>Math.abs(Math.sin(n+1))%1;",
          };
        }
        return nextResolve(specifier, context);
      },
    });
  }
  roadModulePromise ??= import("../src/lib/road.ts") as unknown as Promise<RoadModule>;
  return roadModulePromise;
}

/** Standard X.509 / ASN.1 OIDs that legitimately use 4 dotted numeric arcs (not IPv4 addresses). */
const ALLOWED_ASN1_OIDS = new Set(["1.3.101.110", "1.3.101.111", "1.3.101.112", "1.3.101.113", "2.5.4.3"]);

function findLeakedIpv4(source: string): string[] {
  const matches = source.matchAll(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g);
  const found: string[] = [];
  for (const m of matches) {
    const full = m[0];
    if (ALLOWED_ASN1_OIDS.has(full)) continue;
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (octets.every((n) => n >= 0 && n <= 255)) {
      // Ignore longer ASN.1 OID chains (e.g. 1.3.6.1.5.5.7.3.1) when preceded or followed by a dot + digit.
      const prev = source[(m.index ?? 0) - 1] ?? "";
      const next = source[(m.index ?? 0) + full.length] ?? "";
      if (prev === "." || next === ".") continue;
      found.push(full);
    }
  }
  return found;
}

test("CHAPTERS preserves all 14 legacy slugs & part IDs and registers all 5 new chapters (19 total)", () => {
  assert.equal(CHAPTERS.length, 19);

  const slugs = CHAPTERS.map((c) => c.slug);
  assert.equal(new Set(slugs).size, CHAPTERS.length, "All chapter slugs must be unique");

  for (const [legacySlug, expectedParts] of Object.entries(LEGACY_PARTS)) {
    const chapter = chapterOf(legacySlug);
    assert.ok(chapter, `Legacy chapter slug "${legacySlug}" must be preserved`);
    assert.deepEqual(
      chapter.parts.map(([id]) => id),
      expectedParts,
      `Legacy chapter "${legacySlug}" must keep its exact part anchor IDs`,
    );
  }

  for (const [newSlug, spec] of Object.entries(NEW_CHAPTER_SPECS)) {
    const chapter = chapterOf(newSlug);
    assert.ok(chapter, `New chapter slug "${newSlug}" must exist`);
    assert.deepEqual(
      chapter.parts.map(([id]) => id),
      spec.parts,
      `New chapter "${newSlug}" must declare its exact locked part IDs`,
    );
  }

  for (const chapter of CHAPTERS) {
    assert.ok(chapter.group.trim().length > 0, `Chapter "${chapter.slug}" must have a group`);
    assert.ok(chapter.name.trim().length > 0, `Chapter "${chapter.slug}" must have a name`);
    assert.ok(chapter.title.trim().length > 0, `Chapter "${chapter.slug}" must have a title`);
    assert.ok(chapter.lead.trim().length > 0, `Chapter "${chapter.slug}" must have a lead`);
    assert.ok(chapter.words.trim().length > 0, `Chapter "${chapter.slug}" must have search words`);
    assert.ok(chapter.files.length > 0, `Chapter "${chapter.slug}" must list source files`);
    assert.ok(chapter.parts.length > 0, `Chapter "${chapter.slug}" must have parts`);

    const partIds = chapter.parts.map(([id]) => id);
    assert.equal(
      new Set(partIds).size,
      partIds.length,
      `Chapter "${chapter.slug}" must have unique part IDs`,
    );
    for (const [id, title] of chapter.parts) {
      assert.ok(id.trim().length > 0, `Chapter "${chapter.slug}" part ID must be non-empty`);
      assert.ok(title.trim().length > 0, `Chapter "${chapter.slug}" part "${id}" title must be non-empty`);
    }
  }
});

test("groups(), beside(), hrefOf(), and search() work seamlessly across all 19 chapters and new topics", () => {
  const grouped = groups();
  assert.deepEqual(
    grouped.map(([name]) => name),
    ["Start here", "The network", "The block", "Execution & State", "RPC & MEV", "The AMM", "The edges"],
  );

  const execGroup = grouped.find(([name]) => name === "Execution & State")?.[1].map((c) => c.slug);
  assert.deepEqual(execGroup, ["quic", "svm-state"]);

  const rpcMevGroup = grouped.find(([name]) => name === "RPC & MEV")?.[1].map((c) => c.slug);
  assert.deepEqual(rpcMevGroup, ["rpc-api", "jito-mev", "forensics"]);

  // Walk beside() from first to last chapter cleanly.
  assert.equal(beside(CHAPTERS[0].slug)[0], undefined);
  assert.equal(beside(CHAPTERS[CHAPTERS.length - 1].slug)[1], undefined);
  for (let i = 0; i < CHAPTERS.length; i++) {
    const [prev, next] = beside(CHAPTERS[i].slug);
    assert.equal(prev?.slug, CHAPTERS[i - 1]?.slug);
    assert.equal(next?.slug, CHAPTERS[i + 1]?.slug);
    assert.equal(hrefOf(CHAPTERS[i].slug), CHAPTERS[i].slug ? `/docs/${CHAPTERS[i].slug}` : "/docs");
  }
  assert.equal(chapterOf("non-existent-slug"), undefined);

  // Verify docs search immediately surfaces every new topic.
  const expectedSearchHits: ReadonlyArray<readonly [query: string, expectedHrefPrefix: string]> = [
    ["quic", "/docs/quic"],
    ["tls", "/docs/quic"],
    ["rocksdb", "/docs/svm-state"],
    ["nvme", "/docs/svm-state"],
    ["appendvec", "/docs/svm-state"],
    ["geyser", "/docs/rpc-api"],
    ["websocket", "/docs/rpc-api"],
    ["memcmp", "/docs/rpc-api"],
    ["das", "/docs/rpc-api"],
    ["priority fee", "/docs/rpc-api"],
    ["jito", "/docs/jito-mev"],
    ["mev", "/docs/jito-mev"],
    ["bundleOnly", "/docs/jito-mev"],
    ["dry-run", "/docs/jito-mev"],
    ["ancestry", "/docs/forensics"],
    ["funder", "/docs/forensics"],
    ["cluster", "/docs/forensics"],
    ["spoof", "/docs/forensics"],
    ["xray", "/docs/forensics"],
    ["bubble map", "/docs/forensics"],
  ];

  for (const [query, expectedPrefix] of expectedSearchHits) {
    const hits = search(query);
    assert.ok(hits.length > 0, `search("${query}") must return at least one result`);
    assert.ok(
      hits.some((hit) => hit.href === expectedPrefix || hit.href.startsWith(`${expectedPrefix}#`)),
      `search("${query}") must match "${expectedPrefix}" (got: ${hits.map((h) => h.href).join(", ")})`,
    );
  }
});

test("ART defines valid in-bounds 44x13 pixel patterns with >= 12 non-empty cells for all 19 chapters", () => {
  const artKeys = Object.keys(ART);
  assert.equal(artKeys.length, CHAPTERS.length);

  for (const chapter of CHAPTERS) {
    const render = ART[chapter.slug];
    assert.equal(typeof render, "function", `ART["${chapter.slug}"] must be a function`);

    const cells = render();
    assert.ok(Array.isArray(cells) && cells.length >= 12, `ART["${chapter.slug}"] must emit >= 12 cells`);

    let nonEmpty = 0;
    let minX = Infinity;
    let maxX = -Infinity;

    for (const [x, y, full] of cells) {
      assert.equal(Number.isFinite(x), true, `ART["${chapter.slug}"] x must be finite`);
      assert.equal(Number.isFinite(y), true, `ART["${chapter.slug}"] y must be finite`);
      assert.equal(Number.isFinite(full), true, `ART["${chapter.slug}"] full must be finite`);
      assert.ok(x >= 0 && x < GRID[0], `ART["${chapter.slug}"] x=${x} out of [0, ${GRID[0]})`);
      assert.ok(y >= 0 && y < GRID[1], `ART["${chapter.slug}"] y=${y} out of [0, ${GRID[1]})`);
      assert.ok(full >= 0 && full <= 1, `ART["${chapter.slug}"] full=${full} out of [0, 1]`);
      if (full > 0) nonEmpty += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }

    assert.ok(
      nonEmpty >= 12,
      `ART["${chapter.slug}"] must contain at least 12 non-empty cells (got ${nonEmpty})`,
    );
    const wide = maxX - minX + 1;
    assert.equal(Number.isFinite(minX), true);
    assert.equal(Number.isFinite(wide) && wide >= 1, true);
  }
});

test("chapters/index.ts maps all 19 slugs in DRAWN and all 5 new chapter files match their declared slugs and Part IDs", () => {
  const indexSource = readFileSync(
    resolve(WEB_ROOT, "src/components/docs/chapters/index.ts"),
    "utf8",
  );
  const drawnMatch = /export\s+const\s+DRAWN[\s\S]*?=\s*\{([\s\S]*?)\};/.exec(indexSource);
  assert.ok(drawnMatch, "chapters/index.ts must export DRAWN record");
  const drawnBody = drawnMatch[1];

  const mappedSlugs = new Set<string>();
  for (const m of drawnBody.matchAll(/(?:["']([^"']*)["']|\b([a-z][a-z0-9-]*))\s*:\s*([A-Z][A-Za-z0-9_]*)\s*,?/g)) {
    const slug = m[1] ?? m[2];
    if (slug !== undefined) mappedSlugs.add(slug);
  }

  assert.equal(mappedSlugs.size, CHAPTERS.length, "DRAWN must map all 19 chapters");
  for (const chapter of CHAPTERS) {
    assert.ok(mappedSlugs.has(chapter.slug), `DRAWN must include slug "${chapter.slug}"`);
  }

  for (const [slug, spec] of Object.entries(NEW_CHAPTER_SPECS)) {
    const fullPath = resolve(WEB_ROOT, spec.file);
    assert.equal(existsSync(fullPath), true, `Chapter file must exist: ${spec.file}`);
    const source = readFileSync(fullPath, "utf8");
    assert.match(
      source,
      new RegExp(`export\\s+(?:async\\s+)?function\\s+${spec.component}\\s*\\(`),
      `${spec.file} must export ${spec.component}()`,
    );
    assert.ok(
      source.includes(`partsOf("${slug}")`),
      `${spec.file} must bind partsOf("${slug}")`,
    );
    assert.ok(
      source.includes(`<Chapter slug="${slug}">`),
      `${spec.file} must render <Chapter slug="${slug}">`,
    );
    for (const partId of spec.parts) {
      assert.ok(
        source.includes(`<Part id="${partId}">`),
        `${spec.file} must render <Part id="${partId}">`,
      );
    }
  }
});

test("road.ts STEPS keeps done milestones contiguous before upcoming ones, paints cleanly, and links valid docs slugs", async () => {
  const { STEPS, ROADMAP_PHASES, paintRoad } = await loadRoadModule();

  assert.ok(STEPS.length >= 6, "STEPS must define the milestone arc");
  let seenUpcoming = false;
  let doneCount = 0;

  for (const step of STEPS) {
    assert.ok(step.name.trim().length > 0, "Each roadmap step must have a name");
    assert.ok(step.says.trim().length > 0, "Each roadmap step must have a summary");
    if (step.done) {
      assert.equal(
        seenUpcoming,
        false,
        `Done step "${step.name}" cannot follow an upcoming step (paintRoad requires contiguous done prefix)`,
      );
      doneCount += 1;
    } else {
      seenUpcoming = true;
    }
  }

  assert.ok(doneCount >= 1 && doneCount < STEPS.length, "STEPS must include both shipped and upcoming milestones");

  // Smoke-test paintRoad on both desktop (wide) and mobile (tall) canvas geometries.
  for (const [width, height] of [[320, 21], [21, 240]] as const) {
    let written = 0;
    const field = {
      width,
      height,
      dot(x: number, y: number, ink: number) {
        assert.equal(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(ink), true);
        if (x >= 0 && x < width && y >= 0 && y < height) written += 1;
      },
    };
    const span = Math.max(width, height);
    const stations = STEPS.map((_, i) => Math.round(14 + (i * (span - 28)) / STEPS.length));
    paintRoad(field, 1.25, stations);
    assert.ok(written > 100, `paintRoad(${width}x${height}) must paint pixel vein and stations`);
  }

  // Every /docs/... link in ROADMAP_PHASES must resolve to a real chapter in CHAPTERS.
  if (Array.isArray(ROADMAP_PHASES)) {
    assert.ok(ROADMAP_PHASES.length > 0, "ROADMAP_PHASES must be non-empty");
    for (const phase of ROADMAP_PHASES) {
      for (const item of phase.deliverables) {
        for (const link of item.links) {
          if (link.href.startsWith("/docs")) {
            const slug = link.href === "/docs" ? "" : link.href.replace(/^\/docs\//, "").split("#")[0];
            assert.ok(
              chapterOf(slug),
              `Roadmap deliverable "${item.id}" references missing docs chapter "${link.href}"`,
            );
          }
        }
      }
    }
  }
});

test("Roadmap and Docs sources contain zero bare-metal IPs, private Fly URLs, or emojis", () => {
  const filesToAudit = [
    "src/lib/road.ts",
    "src/components/Roadmap.tsx",
    "src/lib/docs/chapters.ts",
    "src/lib/docs/art.ts",
    "src/components/docs/chapters/index.ts",
    ...Object.values(NEW_CHAPTER_SPECS).map((spec) => spec.file),
  ];

  const emojiRe = /\p{Extended_Pictographic}/u;
  const privateHostRe = /\bfly\.dev\b|\bflycast\b|\.[a-z0-9-]+\.internal\b/i;

  for (const relPath of filesToAudit) {
    const absPath = resolve(WEB_ROOT, relPath);
    assert.equal(existsSync(absPath), true, `Audit target must exist: ${relPath}`);
    const source = readFileSync(absPath, "utf8");

    const emojiMatch = emojiRe.exec(source);
    assert.equal(
      emojiMatch,
      null,
      `${relPath} must not contain emojis (found "${emojiMatch?.[0] ?? ""}")`,
    );

    const privateHostMatch = privateHostRe.exec(source);
    assert.equal(
      privateHostMatch,
      null,
      `${relPath} must not leak private Fly/internal URLs (found "${privateHostMatch?.[0] ?? ""}")`,
    );

    const leakedIps = findLeakedIpv4(source);
    assert.deepEqual(
      leakedIps,
      [],
      `${relPath} must not leak bare-metal or private IPv4 addresses (found: ${leakedIps.join(", ")})`,
    );
  }
});

test("Honest RPC, roadmap, and typography guards: the methods, no false zero-RPC homepage claims, replay and voting still open, and >=12px fonts", async () => {
  const { ROADMAP_PHASES } = await loadRoadModule();
  assert.ok(Array.isArray(ROADMAP_PHASES));

  const deliverables = ROADMAP_PHASES.flatMap((phase) => phase.deliverables);
  const turbine = deliverables.find((item) => item.id === "native-turbine");
  const bankhash = deliverables.find((item) => item.id === "bankhash-lthash-replay");
  assert.ok(turbine, "road.ts must include native-turbine deliverable");
  assert.ok(bankhash, "road.ts must include bankhash-lthash-replay deliverable");
  // Shreds come in over Turbine since the node has a public port: tvuShreds in its /live counts them.
  assert.equal(turbine.status, "shipped");
  const voting = deliverables.find((item) => item.id === "validator-consensus-voting");
  assert.ok(voting, "road.ts must include validator-consensus-voting deliverable");
  assert.notEqual(voting.status, "shipped", "road.ts must NOT mark voting as live");
  assert.notEqual(
    bankhash.status,
    "shipped",
    "road.ts must NOT mark full mainnet 1.25B-account BankHash replay as shipped live",
  );

  // Scene.tsx must not make blanket "No RPC" or "zero external RPC" homepage claims
  const sceneSrc = readFileSync(resolve(WEB_ROOT, "src/components/Scene.tsx"), "utf8");
  assert.doesNotMatch(sceneSrc, /\bNo RPC\b/i, 'Scene.tsx must not claim blanket "No RPC"');
  assert.doesNotMatch(
    sceneSrc,
    /zero external RPC/i,
    'Scene.tsx must not claim blanket "zero external RPC" on the web app',
  );

  // BloodRpcApi.tsx & RpcWorkbench.tsx must document the expanded 70+ Solana JSON-RPC coverage
  // and protocol guarantees (finalized, per-IP 429/-32005, non-truncating GPA, honest execution status).
  const docSrc = readFileSync(
    resolve(WEB_ROOT, "src/components/docs/chapters/BloodRpcApi.tsx"),
    "utf8",
  );
  const workbenchSrc = readFileSync(
    resolve(WEB_ROOT, "src/components/rpc/RpcWorkbench.tsx"),
    "utf8",
  );

  const expandedMethods = [
    "getTransactionCount",
    "getFeeForMessage",
    "getEpochSchedule",
    "getInflationGovernor",
    "getInflationRate",
    "getSupply",
    "getStakeMinimumDelegation",
    "getClusterNodes",
    "getRecentPerformanceSamples",
    "getMaxRetransmitSlot",
    "getMaxShredInsertSlot",
    "getBlockCommitment",
    "getBlockProduction",
    "getBlocksWithLimit",
    "getIdentity",
    "minimumLedgerSlot",
    "getFirstAvailableBlock",
    "getHighestSnapshotSlot",
    "getStakeActivation",
  ] as const;

  for (const method of expandedMethods) {
    assert.ok(docSrc.includes(method), `BloodRpcApi.tsx must document ${method}`);
    assert.ok(workbenchSrc.includes(method), `RpcWorkbench.tsx must document ${method}`);
  }

  for (const token of ["finalized", "-32005", "getProgramAccountsV2"]) {
    assert.ok(docSrc.includes(token), `BloodRpcApi.tsx must document ${token}`);
    assert.ok(workbenchSrc.includes(token), `RpcWorkbench.tsx must document ${token}`);
  }

  // Keep Live RPC Speed Test below the playground in RpcWorkbench.tsx
  assert.ok(
    workbenchSrc.indexOf("<RpcBenchmark") > workbenchSrc.indexOf('id="playground"'),
    "RpcWorkbench.tsx must keep Live RPC Speed Test below the playground",
  );

  // Typography >= 12px and zero emojis across all owned TSX files
  const ownedTsx = [
    "src/components/Scene.tsx",
    "src/components/Explore.tsx",
    "src/components/rpc/RpcWorkbench.tsx",
    "src/components/docs/chapters/BloodRpcApi.tsx",
    "src/components/explorer/ExplorerHome.tsx",
    "src/components/explorer/ExplorerBlockView.tsx",
    "src/components/explorer/ExplorerAddressView.tsx",
    "src/components/explorer/ExplorerTxView.tsx",
    "src/components/explorer/ExplorerParts.tsx",
    "src/components/explorer/ExplorerSearch.tsx",
  ];
  const sub12Re = /text-\[(?:[0-9]|10|11)(?:\.[0-9]+)?px\]/;
  const emojiRe = /\p{Extended_Pictographic}/u;

  for (const rel of ownedTsx) {
    const src = readFileSync(resolve(WEB_ROOT, rel), "utf8");
    const sub12 = sub12Re.exec(src);
    assert.equal(sub12, null, `${rel} must not use font sizes < 12px (found "${sub12?.[0] ?? ""}")`);
    const emoji = emojiRe.exec(src);
    assert.equal(emoji, null, `${rel} must not contain emojis (found "${emoji?.[0] ?? ""}")`);
  }
});
