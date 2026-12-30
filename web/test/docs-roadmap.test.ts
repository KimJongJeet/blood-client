import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ART, GRID } from "../src/lib/docs/art.ts";
import { beside, CHAPTERS, chapterOf, groups, hrefOf, search } from "../src/lib/docs/chapters.ts";
import { METHODS } from "../src/lib/methods.ts";
import { HERE, STEPS } from "../src/lib/road.ts";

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

type ResolveHook = (
  specifier: string,
  context: { parentURL?: string },
  nextResolve: (specifier: string, context: { parentURL?: string }) => unknown,
) => unknown;

/** `lib/way.ts` leaves out the ending of the file it needs, as the site's own code does. */
async function loadWays() {
  const { registerHooks } = nodeModule as unknown as { registerHooks: (hooks: { resolve: ResolveHook }) => void };
  registerHooks({ resolve: (specifier, context, next) => next(specifier === "./road" ? "./road.ts" : specifier, context) });
  return import("../src/lib/way.ts");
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

test("the steps of the roadmap: what is done stands first, one short sentence each, and every link leads somewhere", () => {
  assert.ok(HERE >= 1 && HERE < STEPS.length, "something is done, and something is to come");
  assert.deepEqual(STEPS.filter(({ building }) => building).map(({ name }) => name), [STEPS[HERE].name, "Launchpad"], "these two are being built");
  STEPS.forEach(({ name, says, done, building, href, shows }, i) => {
    assert.equal(done === true, i < HERE, `"${name}": the coach stands before the first lantern that does not burn`);
    assert.ok(name.trim() && says.trim(), "every step has a name and a sentence");
    assert.ok(says.split(/\s+/).length <= 12, `"${name}" is told in twelve words at most`);
    assert.ok(!(done || building) || href, `"${name}" is there, so one can go and see it`);
    assert.ok(!(done && building), `"${name}" is done or being built`);
    if (href?.startsWith("/docs/")) assert.ok(chapterOf(href.slice(6)), `${href} is a chapter`);
    else if (href) assert.ok(existsSync(resolve(WEB_ROOT, "src/app", `.${href}`, "page.tsx")), `${href} is a page`);
    if (shows) assert.ok(existsSync(resolve(WEB_ROOT, "src/app", `.${shows[0]}`, "route.ts")), `${shows[0]} is a route of ours`);
  });
  assert.match(STEPS.find(({ name }) => name === "Own RPC")!.says, new RegExp(`^${METHODS.length} methods `), "as many methods as /rpc names");
  assert.equal(STEPS.at(-1)!.name, "Launchpad", "it comes last");
});

test("every step has its lantern on the road, in the wide picture and in the narrow one", async () => {
  const { STRIPS, WAYS } = await loadWays();
  for (const { lanterns } of [WAYS.wide, WAYS.tall, STRIPS.wide]) {
    assert.deepEqual(lanterns.map(({ step }) => step), STEPS.map((_, i) => i), "a new step needs its place in lib/way.ts");
    for (const { x, y } of lanterns) assert.ok(x > 0 && x < 1 && y > 0 && y < 1, "it stands in the picture");
  }
  assert.ok(STRIPS.tall.lanterns.some(({ step }) => step === HERE), "a phone sees where we are");
});

test("Roadmap and Docs sources contain zero bare-metal IPs, private Fly URLs, or emojis", () => {
  const filesToAudit = [
    "src/lib/road.ts",
    "src/components/road/Climb.tsx",
    "src/components/road/Strip.tsx",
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
  // Running every transaction to the same bank hash, and voting, are still open.
  for (const name of ["Every transaction", "Voting"]) assert.equal(STEPS.find((step) => step.name === name)?.done ?? false, false, `road.ts must not say that "${name}" is done`);

  // Scene.tsx must not make blanket "No RPC" or "zero external RPC" homepage claims
  const sceneSrc = readFileSync(resolve(WEB_ROOT, "src/components/Scene.tsx"), "utf8");
  assert.doesNotMatch(sceneSrc, /\bNo RPC\b/i, 'Scene.tsx must not claim blanket "No RPC"');
  assert.doesNotMatch(
    sceneSrc,
    /zero external RPC/i,
    'Scene.tsx must not claim blanket "zero external RPC" on the web app',
  );

  // BloodRpcApi.tsx must document the expanded 70+ Solana JSON-RPC coverage, and the wall of /rpc must have it,
  // and protocol guarantees (finalized, per-IP 429/-32005, non-truncating GPA, honest execution status).
  const docSrc = readFileSync(
    resolve(WEB_ROOT, "src/components/docs/chapters/BloodRpcApi.tsx"),
    "utf8",
  );
  const methodsSrc = readFileSync(resolve(WEB_ROOT, "src/lib/methods.ts"), "utf8");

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
    assert.ok(methodsSrc.includes(`"${method}"`), `methods.ts must have ${method}`);
  }

  for (const token of ["finalized", "-32005", "getProgramAccountsV2"]) {
    assert.ok(docSrc.includes(token), `BloodRpcApi.tsx must document ${token}`);
  }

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
    "src/components/explorer/Instructions.tsx",
    "src/components/explorer/AddressLists.tsx",
    "src/components/explorer/Rows.tsx",
    "src/components/explorer/Mask.tsx",
    "src/components/explorer/Train.tsx",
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
