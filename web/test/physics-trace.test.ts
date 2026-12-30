import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, "..");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const PRIVATE_HOST_RE = /\bfly\.dev\b|\bflycast\b|\.[a-z0-9-]+\.internal\b/i;

function readWebFile(relPath: string): string {
  return readFileSync(resolve(WEB_ROOT, relPath), "utf8");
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

test("Header.tsx keeps top-level MAIN minimal and adds /shreds, /race, /physics, /trace, /studio inside MORE only", () => {
  const src = readWebFile("src/components/Header.tsx");
  const code = stripComments(src);

  const mainMatch = /const\s+MAIN(?:\s*:\s*Entry\[\])?\s*=\s*\[([\s\S]*?)\];/.exec(code);
  assert.ok(mainMatch, "Header.tsx must define MAIN");

  const moreMatch = /const\s+MORE(?:\s*:\s*\[string,\s*Entry\[\]\][\s\S]*?)?=\s*\[([\s\S]*?)\];/.exec(code);
  assert.ok(moreMatch, "Header.tsx must define MORE");

  const requiredMoreRoutes = ["/shreds", "/race", "/physics", "/trace", "/studio"] as const;
  for (const route of requiredMoreRoutes) {
    assert.equal(
      mainMatch[1].includes(`"${route}"`) || mainMatch[1].includes(`'${route}'`),
      false,
      `Top-level MAIN nav must remain minimal and MUST NOT include ${route}`,
    );
    assert.ok(
      moreMatch[1].includes(`"${route}"`) || moreMatch[1].includes(`'${route}'`),
      `MORE dropdown in Header.tsx must include ${route}`,
    );
  }
});

test("the page of a transaction leads to where it can be run again", () => {
  const code = stripComments(readWebFile("src/components/explorer/ExplorerTxView.tsx"));
  assert.match(code, /href=\{`\/trace\/\$\{sig\}`\}/);
});

test("all physics and trace files exist, wire required endpoints/exports, and contain zero emojis or leaked IPv4 addresses", () => {
  const ownedFiles = [
    "src/app/physics/page.tsx",
    "src/components/physics/PhysicsClient.tsx",
    "src/app/trace/page.tsx",
    "src/app/trace/[sig]/page.tsx",
    "src/components/trace/TraceClient.tsx",
    "src/components/trace/seek.ts",
    "src/components/explorer/ExplorerTxView.tsx",
    "src/components/Header.tsx",
  ] as const;

  for (const rel of ownedFiles) {
    const abs = resolve(WEB_ROOT, rel);
    assert.equal(existsSync(abs), true, `Expected file to exist: ${rel}`);

    const src = readFileSync(abs, "utf8");
    const emojiMatch = EMOJI_RE.exec(src);
    assert.equal(
      emojiMatch,
      null,
      `${rel} must contain ZERO emojis (found "${emojiMatch?.[0] ?? ""}")`,
    );

    const hostMatch = PRIVATE_HOST_RE.exec(src);
    assert.equal(
      hostMatch,
      null,
      `${rel} must not leak private hostnames (found "${hostMatch?.[0] ?? ""}")`,
    );

    const ips = findLeakedIpv4(src);
    assert.deepEqual(
      ips,
      [],
      `${rel} must contain ZERO IPv4 leaks (found: ${ips.join(", ")})`,
    );
  }

  const SUB_12PX_RE = /\btext-\[(?:[0-9]|1[01])(?:\.[0-9]+)?px\]/;

  const physicsSrc = readWebFile("src/components/physics/PhysicsClient.tsx");
  assert.ok(physicsSrc.includes("ARRIVALS_URL") && readWebFile("src/lib/arrivals.ts").includes("/v1/physics"), "PhysicsClient must read /v1/physics");
  assert.ok(
    physicsSrc.includes("cannot be read right now"),
    "PhysicsClient must say it when /v1/physics cannot be read",
  );
  assert.equal(physicsSrc.includes("slotShredHash"), false, "PhysicsClient must NOT contain synthetic shred hashing");
  assert.equal(physicsSrc.includes("buildDerivedTiles"), false, "PhysicsClient must NOT fabricate derived verify tiles");
  assert.equal(SUB_12PX_RE.exec(physicsSrc), null, "PhysicsClient must contain ZERO sub-12px classes");
});
