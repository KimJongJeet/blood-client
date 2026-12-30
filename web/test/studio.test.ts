import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import * as nodeModule from "node:module";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  annotateSbpfDisassembly,
  countSbpfInstructions,
  findPresetById,
  matchPreverifiedSource,
  murmur3SyscallHash,
  resolveSyscallHash,
  STUDIO_PRESETS,
} from "../src/components/studio/presets.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, "..");

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}

type RegisterHooksFn = (hooks: {
  resolve?: (
    specifier: string,
    context: unknown,
    nextResolve: (specifier: string, context?: unknown) => ResolveHookResult,
  ) => ResolveHookResult;
}) => void;

const registerHooks = (nodeModule as unknown as { registerHooks?: RegisterHooksFn }).registerHooks;
registerHooks?.({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") {
      return { url: "data:text/javascript,export default {};", shortCircuit: true };
    }
    if (specifier.startsWith("@/")) {
      const base = resolve(WEB_ROOT, "src", specifier.slice(2));
      for (const candidate of [`${base}.ts`, `${base}.tsx`, base]) {
        if (existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const {
  GET: studioGet,
  OFFLINE_COMPILER_NOTICE,
  POST: studioPost,
  resolveStudioEndpoint,
} = await import("../src/app/api/studio/[action]/route.ts");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const PRIVATE_HOST_RE = /\bfly\.dev\b|\bflycast\b|\.[a-z0-9-]+\.internal\b/i;

function readWebFile(relPath: string): string {
  return readFileSync(resolve(WEB_ROOT, relPath), "utf8");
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

// ---------------------------------------------------------------------------
// 1. All 6 Iconic Blood Studio Presets & Pre-Verified Artifacts
// ---------------------------------------------------------------------------

test("STUDIO_PRESETS provides all 6 iconic Blood 0.0.23 presets with valid sBPF v3 ELF, IR, disassembly, and Blood SVM metrics", () => {
  assert.equal(STUDIO_PRESETS.length, 6, "STUDIO_PRESETS must contain exactly 6 presets");

  const expectedIds = [
    "linear-flash-loan",
    "signer-witness-vault",
    "zero-cost-service-layer",
    "blood-prop-amm-quote",
    "fast-div-cpmm-swap",
    "minimal-888b-program",
  ];
  assert.deepEqual(
    STUDIO_PRESETS.map((p) => p.id),
    expectedIds,
    "Presets must appear in exact iconic showcase order",
  );

  for (const preset of STUDIO_PRESETS) {
    assert.ok(preset.title.length > 5, `${preset.id} must have a descriptive title`);
    assert.ok(preset.safeSource.includes('@export("entrypoint")'), `${preset.id} must export entrypoint`);
    assert.ok(preset.preverified.llvmIr.includes('target triple = "sbf-solana-solana"'), `${preset.id} IR must target sbf-solana-solana`);
    assert.equal(preset.preverified.irStats.globalsCount, 0, `${preset.id} must have 0 mutable globals in stripped IR`);
    assert.equal(preset.preverified.irStats.tlsCount, 0, `${preset.id} must have 0 TLS slots in stripped IR`);
    assert.ok(preset.preverified.disassembly.includes("Disassembly of section .text:"), `${preset.id} must contain real llvm-objdump .text disassembly`);

    // Verify decoded .so binary begins with real ELF magic (\x7fELF) and matches reported byte length
    const elfBytes = Buffer.from(preset.preverified.soBase64, "base64");
    assert.equal(elfBytes.length, preset.preverified.elfSizeBytes, `${preset.id} base64 ELF length must match elfSizeBytes`);
    assert.deepEqual(
      Array.from(elfBytes.subarray(0, 4)),
      [0x7f, 0x45, 0x4c, 0x46],
      `${preset.id} .so must start with valid ELF magic bytes`,
    );

    // Verify ELF section table and rent math
    assert.ok(
      preset.preverified.elfSections.some((s) => s.name === ".text" && s.size > 0),
      `${preset.id} must include non-empty .text ELF section`,
    );
    assert.equal(
      preset.preverified.rentExemptLamports,
      (128 + preset.preverified.elfSizeBytes) * 6960,
      `${preset.id} rent-exempt lamports must match Solana formula`,
    );

    // Verify Blood SVM execution metrics and real disassembled instruction count
    const run = preset.preverified.svmRun;
    assert.equal(run.ok, true, `${preset.id} pre-verified SVM run must succeed`);
    assert.equal(run.returnCode, 0, `${preset.id} SVM return code must be 0`);
    assert.ok(run.computeUnits > 0 && run.computeUnits < 10_000, `${preset.id} must record realistic Blood SVM CU`);
    assert.ok(run.logs.some((l) => l.includes("consumed")), `${preset.id} must include real Solana CU log line`);
    assert.ok(run.accountDelta.length >= 1, `${preset.id} must report concrete account delta`);
    assert.ok(
      countSbpfInstructions(preset.preverified.disassembly) > 0,
      `${preset.id} must count real sBPF v3 instructions from disassembly`,
    );

    // Match lookup by normalized safe source
    const matched = matchPreverifiedSource(preset.safeSource.replace(/\n/g, "\r\n"));
    assert.ok(matched && matched.preset.id === preset.id && matched.variant === "safe");
  }

  // Specific headline guarantees from the spec
  const propAmm = findPresetById("blood-prop-amm-quote");
  assert.ok(propAmm, "blood-prop-amm-quote preset must exist");
  assert.ok(
    propAmm.preverified.svmRun.computeUnits < 200,
    `Blood Prop-AMM Quote Update must execute under 200 CU (got ${propAmm.preverified.svmRun.computeUnits})`,
  );

  const minimal = findPresetById("minimal-888b-program");
  assert.ok(minimal, "minimal-888b-program preset must exist");
  assert.ok(
    minimal.preverified.elfSizeBytes <= 888,
    `Minimal Solana Program must be <= 888 bytes (got ${minimal.preverified.elfSizeBytes})`,
  );
});

// ---------------------------------------------------------------------------
// 2. Murmur3 Syscall Hash & sBPF v3 Disassembly Annotator
// ---------------------------------------------------------------------------

test("Murmur3 syscall resolver matches Solana spec and annotates both signed and unsigned sBPF call instructions", () => {
  assert.equal(murmur3SyscallHash("abort"), 0xb6fc1a11);
  assert.equal(murmur3SyscallHash("sol_invoke_signed_c"), 0xa22b9c85);
  assert.equal(murmur3SyscallHash("sol_memcpy_"), 0x717cc4a3);
  assert.equal(murmur3SyscallHash("sol_try_find_program_address"), 0x48504a38);
  assert.equal(resolveSyscallHash(0xb6fc1a11), "abort");
  assert.equal(resolveSyscallHash(0xa22b9c85), "sol_invoke_signed_c");
  assert.equal(resolveSyscallHash(0xdeadbeef), null);

  const sampleDisasm = [
    "0000000100000000 <.text>:",
    "100000030: 85 00 00 00 11 1a fc b6     \tcall -0x4903e5ef",
    "100000038: 85 00 00 00 85 9c 2b a2     \tcall -0x5dd4637b",
    "100000040: 85 00 00 00 38 4a 50 48     \tcall 0x48504a38",
    "100000048: 85 00 00 00 11 1a fc b6     \tcall 0xb6fc1a11",
  ].join("\n");

  const { annotated, syscalls } = annotateSbpfDisassembly(sampleDisasm);
  assert.ok(annotated.includes("; 0xb6fc1a11 -> abort"), "Must annotate signed abort hash (-0x4903e5ef)");
  assert.ok(annotated.includes("; 0xa22b9c85 -> sol_invoke_signed_c"), "Must annotate signed CPI hash (-0x5dd4637b)");
  assert.ok(annotated.includes("; 0x48504a38 -> sol_try_find_program_address"), "Must annotate unsigned PDA hash");

  const abortRef = syscalls.find((s) => s.name === "abort");
  assert.ok(abortRef && abortRef.count === 2 && abortRef.hashHex === "0xb6fc1a11");

  // Also ensure every preset's real disassembly resolves at least one syscall (`abort` trap guard)
  for (const preset of STUDIO_PRESETS) {
    const res = annotateSbpfDisassembly(preset.preverified.disassembly);
    assert.ok(
      res.syscalls.some((s) => s.name === "abort"),
      `${preset.id} real disassembly must resolve 0xb6fc1a11 -> abort`,
    );
  }
});

// ---------------------------------------------------------------------------
// 3. Exploit Toggle Diff Integrity & Verbatim Blood 0.0.23 Refusals
// ---------------------------------------------------------------------------

test("Security & contract presets provide clean exploit toggles with verbatim Blood 0.0.23 compile-time refusal codes", () => {
  const expectedExploits: Record<string, string> = {
    "linear-flash-loan": "linear_not_consumed",
    "signer-witness-vault": "privacy_violation",
    "zero-cost-service-layer": "service_wiring",
    "blood-prop-amm-quote": "contract_violation_static",
    "fast-div-cpmm-swap": "contract_violation_static",
  };

  for (const [id, expectedCode] of Object.entries(expectedExploits)) {
    const preset = findPresetById(id);
    assert.ok(preset, `Preset ${id} must exist`);
    assert.ok(preset.exploitSource, `Preset ${id} must define exploitSource`);
    assert.notEqual(
      preset.exploitSource,
      preset.safeSource,
      `Preset ${id} exploitSource must differ from safeSource`,
    );
    assert.ok(
      preset.exploitSource.includes("EXPLOIT INJECTED"),
      `Preset ${id} exploitSource must clearly mark the injected exploit line`,
    );
    assert.equal(preset.expectedErrorCode, expectedCode);
    assert.ok(
      preset.preverified.exploitDiagnostics.length >= 1,
      `Preset ${id} must contain verbatim Blood 0.0.23 exploit diagnostics`,
    );
    assert.equal(
      preset.preverified.exploitDiagnostics[0].code,
      expectedCode,
      `Preset ${id} primary diagnostic must match ${expectedCode}`,
    );
    assert.ok(
      preset.preverified.exploitDiagnostics[0].raw.includes(expectedCode),
      `Preset ${id} verbatim raw diagnostic must contain ${expectedCode}`,
    );

    // Ensure minimal diff (changing only 1-4 lines so users immediately see the injected exploit)
    const safeLines = preset.safeSource.split("\n");
    const exploitLines = preset.exploitSource.split("\n");
    const safeSet = new Set(safeLines);
    const addedOrChanged = exploitLines.filter((line) => !safeSet.has(line));
    assert.ok(
      addedOrChanged.length >= 1 && addedOrChanged.length <= 4,
      `Preset ${id} exploit diff should be tightly scoped (changed ${addedOrChanged.length} lines)`,
    );

    // Match lookup by exploit source
    const matched = matchPreverifiedSource(preset.exploitSource);
    assert.ok(matched && matched.preset.id === id && matched.variant === "exploit");
  }
});

// ---------------------------------------------------------------------------
// 4. Studio API Route Sandbox Validation, Endpoint Proxying & Honest Mode Status
// ---------------------------------------------------------------------------

test("Studio API route enforces sandbox rules, supports subpath STUDIO_COMPILER_URL, and honestly distinguishes preset_preview vs live_sandboxed", async () => {
  const routeSrc = readWebFile("src/app/api/studio/[action]/route.ts");

  assert.ok(routeSrc.includes("STUDIO_COMPILER_URL"), "route.ts must support STUDIO_COMPILER_URL proxying");
  assert.ok(routeSrc.includes("MAX_STUDIO_SOURCE_BYTES = 32 * 1024"), "route.ts must enforce 32 KB source limit");
  assert.ok(routeSrc.includes("allow_ffi"), "route.ts must block allow_ffi escalation");
  assert.ok(routeSrc.includes("matchPreverifiedSource"), "route.ts must provide preset preview fallback");
  assert.ok(routeSrc.includes("backend_offline: true"), "route.ts must report clear offline status for custom edits");
  assert.ok(routeSrc.includes('"preset_preview"'), "route.ts must emit honest preset_preview mode");
  assert.ok(routeSrc.includes('"live_sandboxed"'), "route.ts must emit live_sandboxed mode");

  assert.equal(
    resolveStudioEndpoint("https://studio.bloodclient.app/", "compile"),
    "https://studio.bloodclient.app/compile",
  );
  assert.equal(
    resolveStudioEndpoint("https://rpc.bloodclient.app/studio-api/", "health"),
    "https://rpc.bloodclient.app/studio-api/health",
  );

  const prevUrl = process.env.STUDIO_COMPILER_URL;
  try {
    // Offline (no STUDIO_COMPILER_URL): must return mode: "preset_preview" and compilerConnected: false
    delete process.env.STUDIO_COMPILER_URL;

    const healthOffline = await studioGet(
      new Request("http://localhost/api/studio/health"),
      { params: Promise.resolve({ action: "health" }) },
    );
    assert.equal(healthOffline.status, 200);
    const healthOfflineJson = await healthOffline.json();
    assert.equal(healthOfflineJson.mode, "preset_preview");
    assert.equal(healthOfflineJson.compilerConnected, false);
    assert.equal(healthOfflineJson.sandboxed, false);

    const compilePresetOffline = await studioPost(
      new Request("http://localhost/api/studio/compile", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: STUDIO_PRESETS[0].safeSource }),
      }),
      { params: Promise.resolve({ action: "compile" }) },
    );
    assert.equal(compilePresetOffline.status, 200);
    const compilePresetJson = await compilePresetOffline.json();
    assert.equal(compilePresetJson.mode, "preset_preview");
    assert.equal(compilePresetJson.compilerConnected, false);
    assert.equal(compilePresetJson.sandboxed, false);
    assert.equal(compilePresetJson.notice, OFFLINE_COMPILER_NOTICE);

    // Custom edit when offline must fail with 503 + honest notice
    const customOffline = await studioPost(
      new Request("http://localhost/api/studio/compile", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          source: 'namespace studio\n@export("entrypoint")\npub fn entrypoint(x: u64) -> u64 { x + 1 }\npub fn main() {}\n',
        }),
      }),
      { params: Promise.resolve({ action: "compile" }) },
    );
    assert.equal(customOffline.status, 503);
    const customOfflineJson = await customOffline.json();
    assert.equal(customOfflineJson.backend_offline, true);
    assert.equal(customOfflineJson.compilerConnected, false);
    assert.equal(customOfflineJson.mode, "preset_preview");

    // Live connected compiler mock (subpath /studio-api) -> mode: "live_sandboxed", sandboxed: true, compilerConnected: true
    const server = createServer((req, res) => {
      if (req.url === "/studio-api/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            service: "blood-studio",
            bwrap_available: true,
            bwrap_enabled: true,
            sandboxed: true,
            mode: "live_sandboxed",
          }),
        );
        return;
      }
      if (req.url === "/studio-api/compile") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            elapsed_ms: 412,
            cache_hit: false,
            mode: "live_sandboxed",
            sandboxed: true,
            elf_size_bytes: 632,
          }),
        );
        return;
      }
      if (req.url === "/studio-api/check") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            code: "SANDBOX_UNAVAILABLE",
            error: "SANDBOX_UNAVAILABLE: bubblewrap (/usr/bin/bwrap) is required; refusing unsandboxed execution",
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    try {
      const port = (server.address() as AddressInfo).port;
      process.env.STUDIO_COMPILER_URL = `http://127.0.0.1:${port}/studio-api`;

      const healthLive = await studioGet(
        new Request("http://localhost/api/studio/health"),
        { params: Promise.resolve({ action: "health" }) },
      );
      const healthLiveJson = await healthLive.json();
      assert.equal(healthLiveJson.mode, "live_sandboxed");
      assert.equal(healthLiveJson.sandboxed, true);
      assert.equal(healthLiveJson.compilerConnected, true);

      const compileLive = await studioPost(
        new Request("http://localhost/api/studio/compile", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            source: 'namespace studio\n@export("entrypoint")\npub fn entrypoint(x: u64) -> u64 { x + 7 }\npub fn main() {}\n',
          }),
        }),
        { params: Promise.resolve({ action: "compile" }) },
      );
      assert.equal(compileLive.status, 200);
      const compileLiveJson = await compileLive.json();
      assert.equal(compileLiveJson.mode, "live_sandboxed");
      assert.equal(compileLiveJson.sandboxed, true);
      assert.equal(compileLiveJson.compilerConnected, true);

      // Fail-closed upstream 503 SANDBOX_UNAVAILABLE must propagate honestly as 503 (never fall back silently)
      const sandboxDenied = await studioPost(
        new Request("http://localhost/api/studio/check", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ source: STUDIO_PRESETS[0].safeSource }),
        }),
        { params: Promise.resolve({ action: "check" }) },
      );
      assert.equal(sandboxDenied.status, 503);
      const sandboxDeniedJson = await sandboxDenied.json();
      assert.equal(sandboxDeniedJson.code, "SANDBOX_UNAVAILABLE");
      assert.equal(sandboxDeniedJson.sandboxed, false);
      assert.equal(sandboxDeniedJson.mode, "sandbox_unavailable");
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  } finally {
    if (prevUrl === undefined) delete process.env.STUDIO_COMPILER_URL;
    else process.env.STUDIO_COMPILER_URL = prevUrl;
  }
});

// ---------------------------------------------------------------------------
// 5. Zero Invented Anchor/26.5x Claims, >=12px Typography & Strict Visual Hygiene
// ---------------------------------------------------------------------------

test("Studio UI, presets, and API contain zero 26.5x/Anchor comparison claims, >=12px text, honest mode labels, zero emojis, zero decorative pills, and zero IPv4 leaks", () => {
  const studioFiles = [
    "src/app/studio/page.tsx",
    "src/components/studio/StudioClient.tsx",
    "src/components/studio/presets.ts",
    "src/app/api/studio/[action]/route.ts",
  ] as const;

  for (const rel of studioFiles) {
    const src = readWebFile(rel);

    const emojiMatch = EMOJI_RE.exec(src);
    assert.equal(
      emojiMatch,
      null,
      `${rel} must not contain emojis (found "${emojiMatch?.[0] ?? ""}")`,
    );

    const hostMatch = PRIVATE_HOST_RE.exec(src);
    assert.equal(
      hostMatch,
      null,
      `${rel} must not leak private Fly or internal hostnames (found "${hostMatch?.[0] ?? ""}")`,
    );

    const ips = findLeakedIpv4(src);
    assert.deepEqual(
      ips,
      [],
      `${rel} must not leak IPv4 addresses (found: ${ips.join(", ")})`,
    );

    assert.doesNotMatch(
      src,
      /26\.5x|Anchor|Pinocchio|cuBenchmark|anchorSizeBytes|faster than|smaller than|leaner than/i,
      `${rel} must not contain hardcoded 26.5x or invented Anchor/Pinocchio comparison claims`,
    );
  }

  // Also check Rust studio presets.rs has zero invented 26.5x / Anchor claims
  const rustPresetsSrc = readFileSync(resolve(WEB_ROOT, "..", "studio", "src", "presets.rs"), "utf8");
  assert.doesNotMatch(
    rustPresetsSrc,
    /26\.5x|Anchor|Pinocchio|faster than|smaller than|leaner than/i,
    "studio/src/presets.rs must not contain hardcoded 26.5x or invented Anchor/Pinocchio comparison claims",
  );

  // Ensure StudioClient.tsx contains zero decorative pill badges, honest mode labels, and ALL font sizes >= 12px
  const uiSrc = readWebFile("src/components/studio/StudioClient.tsx");
  assert.doesNotMatch(
    uiSrc,
    /\brounded-full\b/,
    "StudioClient.tsx must not use decorative rounded-full pill badges or dot-status chips",
  );

  const sub12pxSizes: string[] = [];
  for (const m of uiSrc.matchAll(/\btext-\[(\d+(?:\.\d+)?)px\]/g)) {
    const px = Number(m[1]);
    if (px < 12) sub12pxSizes.push(m[0]);
  }
  assert.deepEqual(
    sub12pxSizes,
    [],
    `StudioClient.tsx must keep ALL text >= 12px (found: ${sub12pxSizes.join(", ")})`,
  );
  assert.doesNotMatch(
    uiSrc,
    /\btext-(?:2xs|3xs)\b/,
    "StudioClient.tsx must not use sub-12px font size utility tokens",
  );

  assert.ok(
    uiSrc.includes(OFFLINE_COMPILER_NOTICE),
    "StudioClient.tsx must display the exact honest offline compiler notice",
  );
  assert.ok(uiSrc.includes("preset_preview"), "StudioClient.tsx must support preset_preview labeling");
  assert.ok(uiSrc.includes("live_sandboxed"), "StudioClient.tsx must support live_sandboxed labeling");
  assert.ok(uiSrc.includes("Inject Exploit"), "StudioClient.tsx must render 1-click Inject Exploit toggle");
  assert.ok(uiSrc.includes("Download .so"), "StudioClient.tsx must render .so binary download button");
  assert.ok(uiSrc.includes("Blood SVM Execution"), "StudioClient.tsx must render Pane 4 Blood SVM Execution panel");
  assert.ok(uiSrc.includes("Stripped LLVM IR"), "StudioClient.tsx must render Pane 2 Stripped LLVM IR panel");
  assert.ok(uiSrc.includes("Annotated sBPF v3 Disassembly"), "StudioClient.tsx must render Pane 3 Disassembly panel");
});
