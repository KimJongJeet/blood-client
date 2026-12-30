import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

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

/**
 * Loads the pure exported TypeScript helper section from a React client component
 * by transpiling strictly the pure block to ESM in memory (zero duplication).
 */
async function loadPureSection<T>(
  relPath: string,
  startMarker: string,
  endMarker: string,
  preludeImports: string,
): Promise<T> {
  const src = readWebFile(relPath);
  const start = src.indexOf(startMarker);
  const end = src.indexOf(endMarker);
  assert.ok(start !== -1 && end > start, `${relPath} must contain ${startMarker}..${endMarker}`);
  const tsCode = `${preludeImports}\n${src.slice(start + startMarker.length, end)}`;
  const transpiled = ts.transpileModule(tsCode, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  const dataUrl = `data:text/javascript;base64,${Buffer.from(transpiled, "utf8").toString("base64")}`;
  return (await import(dataUrl)) as T;
}

const clientsHref = pathToFileURL(resolve(WEB_ROOT, "src/lib/clients.ts")).href;
const formatHref = pathToFileURL(resolve(WEB_ROOT, "src/lib/format.ts")).href;
const explorerReadHref = pathToFileURL(resolve(WEB_ROOT, "src/lib/explorer-read.ts")).href;

const traceHelpersPromise = loadPureSection<{
  parseElf64Symtab: (buf: Uint8Array) => {
    ok: boolean;
    error?: string;
    sbpfVersion?: number;
    textAddr?: number;
    textSize?: number;
    sourceSection?: ".symtab" | ".dynsym";
    symbols?: Array<{
      rawName: string;
      name: string;
      address: number;
      size: number;
      type: "func" | "object" | "other";
    }>;
  };
  demangleSymbolName: (rawName: string) => string;
  resolveSymbolForPc: (
    elf: unknown,
    pc: number,
  ) => { name: string; rawName: string; offsetBytes: number; display: string } | null;
  aggregateFlamegraph: (
    frames: Array<{
      id: string;
      parentId: string | null;
      depth: number;
      program: string;
      programName: string;
      label: string;
      kind: "program" | "cpi" | "syscall";
      cu: number;
      startStep: number;
      endStep: number;
      ok: boolean;
    }>,
    steps: Array<{
      step: number;
      pc: number;
      opcode: string;
      disasm: string;
      program: string;
      programName: string;
      sbpfVersion: number;
      cu: number;
      cuRemaining: number;
      regs: string[];
      mem: null;
      fault: string | null;
      frameId: string;
      syscall: string | null;
    }>,
    reportedTotalCu?: number,
  ) => {
    totalCu: number;
    maxDepth: number;
    nodes: Array<{
      id: string;
      depth: number;
      cu: number;
      selfCu: number;
      sharePct: number;
      startPct: number;
      widthPct: number;
    }>;
    rowsByDepth: Array<Array<{ id: string }>>;
  };
  normalizeTracePayload: (
    raw: unknown,
    fallbackSig: string,
  ) => {
    sig: string;
    source: string;
    ok: boolean;
    err: string | null;
    originalStatusVerified: boolean;
    originalErr: string | null;
    originalStatus: "succeeded" | "failed" | "unverified";
    sbpfVersion: number;
    totalCu: number;
    faultStepIndex: number | null;
    arrival: {
      stateMode: string;
      rawStateMode: "pre_state" | "tip_replay";
      fecRecovered: boolean;
      verifyTile: number | null;
    };
    steps: Array<{ pc: number; mem: { kind: string; size: number } | null }>;
    accountDiffs: Array<{ pubkey: string; changedBytes: number }>;
  } | null;
  callTree: (nodes: unknown[]) => { id: string; depth: number; cu: number; selfCu: number; kind: string; label: string; ok: boolean }[];
  readRun: (
    base: string,
    sig: string,
    signal: AbortSignal,
  ) => Promise<{ ok: boolean; err: string | null; originalStatus: string; accountsSlot: number | null; arrival: { rawStateMode: string }; steps: { regs: string[] }[] } | null>;
  buildFallbackTraceFromExplorer: (
    sig: string,
    tx: unknown,
    reason: string,
  ) => {
    source: string;
    originalStatusVerified: boolean;
    originalStatus: "succeeded" | "failed" | "unverified";
    arrival: { stateMode: string; rawStateMode: string; fecSet: number | null; verifyTile: number | null };
    frames: Array<{ id: string; parentId: string | null; depth: number; cu: number }>;
    steps: Array<{ step: number; pc: number }>;
    accountDiffs: Array<{ pubkey: string; changedBytes: number; chunks: Array<{ offset: number }> }>;
  };
}>(
  "src/components/trace/TraceDebuggerClient.tsx",
  "// === PURE TRACE HELPERS ===",
  "// === END PURE TRACE HELPERS ===",
  `import { programLabel } from "${explorerReadHref}";\nimport { short } from "${formatHref}";`,
);

const physicsHelpersPromise = loadPureSection<{
  normalizePhysicsSnapshot: (
    raw: unknown,
    endpointUsed: string,
  ) => {
    source: string;
    slot: number;
    fecRecovered: number;
    verifyParallel: number | null;
    verifyMidSlotPct: number | null;
    shmPublished: number | null;
    activeSlot: {
      slot: number;
      shredsReceived: number;
      fecRecoveredInSlot: number;
      repairInSlot: number;
      sets: Array<{ shreds: string[] }>;
    };
    tiles: Array<{ tileId: number; midSlotHitPct: number | null; verifiedSigs: number | null; verifiedSets: number; verifyUs: number | null }>;
    pipeline: Array<{ id: string; label: string; latencyUs: number | null }>;
    pipelineSlot: number;
    totalPipelineUs: number | null;
  } | null;
}>(
  "src/components/physics/PhysicsClient.tsx",
  "// === PURE PHYSICS HELPERS ===",
  "// === END PURE PHYSICS HELPERS ===",
  `import { clientName } from "${clientsHref}";\nimport { count } from "${formatHref}";`,
);

/**
 * Builds a real minimal little-endian ELF64 binary with .text, .symtab (or .dynsym),
 * .strtab, and .shstrtab sections so we exercise the exact binary parser logic.
 */
function buildSyntheticElf64(opts: {
  sbpfVersion?: number;
  useDynsymOnly?: boolean;
  textAddr?: number;
  symbols: Array<{ name: string; addr: number; size: number; type?: number }>;
}): Uint8Array {
  const textAddr = opts.textAddr ?? 0x120;
  const textBytes = new Uint8Array(256); // 32 sBPF instructions

  const shNames = [
    "",
    ".text",
    opts.useDynsymOnly ? ".dynsym" : ".symtab",
    opts.useDynsymOnly ? ".dynstr" : ".strtab",
    ".shstrtab",
  ];
  const shstrParts: number[] = [];
  const shNameOffsets: number[] = [];
  for (const name of shNames) {
    shNameOffsets.push(shstrParts.length);
    for (const b of Buffer.from(name, "utf8")) shstrParts.push(b);
    shstrParts.push(0);
  }
  const shstrBytes = Uint8Array.from(shstrParts);

  const strParts: number[] = [0]; // index 0 = empty string
  const symEntries: Array<{ nameOff: number; addr: number; size: number; type: number }> = [
    { nameOff: 0, addr: 0, size: 0, type: 0 }, // STN_UNDEF
  ];
  for (const sym of opts.symbols) {
    const off = strParts.length;
    for (const b of Buffer.from(sym.name, "utf8")) strParts.push(b);
    strParts.push(0);
    symEntries.push({
      nameOff: off,
      addr: sym.addr,
      size: sym.size,
      type: sym.type ?? 2, // STT_FUNC
    });
  }
  const strtabBytes = Uint8Array.from(strParts);

  const symtabBytes = new Uint8Array(symEntries.length * 24);
  const symView = new DataView(symtabBytes.buffer);
  symEntries.forEach((s, i) => {
    const base = i * 24;
    symView.setUint32(base + 0, s.nameOff, true);
    symtabBytes[base + 4] = (1 << 4) | (s.type & 0x0f); // STB_GLOBAL | STT_*
    symtabBytes[base + 5] = 0;
    symView.setUint16(base + 6, i === 0 ? 0 : 1, true); // section 1 (.text)
    symView.setBigUint64(base + 8, BigInt(s.addr), true);
    symView.setBigUint64(base + 16, BigInt(s.size), true);
  });

  const align8 = (n: number) => (n + 7) & ~7;
  const textOff = 64;
  const symOff = align8(textOff + textBytes.length);
  const strOff = align8(symOff + symtabBytes.length);
  const shstrOff = align8(strOff + strtabBytes.length);
  const shoff = align8(shstrOff + shstrBytes.length);
  const shnum = 5;
  const totalLen = shoff + shnum * 64;

  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);

  // ELF64 header
  out[0] = 0x7f;
  out[1] = 0x45;
  out[2] = 0x4c;
  out[3] = 0x46;
  out[4] = 2; // ELFCLASS64
  out[5] = 1; // ELFDATA2LSB
  out[6] = 1; // EV_CURRENT
  view.setUint16(16, 3, true); // ET_DYN
  view.setUint16(18, 247, true); // EM_BPF
  view.setUint32(20, 1, true); // EV_CURRENT
  view.setBigUint64(24, BigInt(textAddr), true); // e_entry
  view.setBigUint64(40, BigInt(shoff), true); // e_shoff
  view.setUint32(48, opts.sbpfVersion ?? 2, true); // e_flags (sBPF version)
  view.setUint16(52, 64, true); // e_ehsize
  view.setUint16(58, 64, true); // e_shentsize
  view.setUint16(60, shnum, true); // e_shnum
  view.setUint16(62, 4, true); // e_shstrndx = section 4

  out.set(textBytes, textOff);
  out.set(symtabBytes, symOff);
  out.set(strtabBytes, strOff);
  out.set(shstrBytes, shstrOff);

  const writeShdr = (
    idx: number,
    nameOff: number,
    type: number,
    addr: number,
    offset: number,
    size: number,
    link: number,
    entsize: number,
  ) => {
    const b = shoff + idx * 64;
    view.setUint32(b + 0, nameOff, true);
    view.setUint32(b + 4, type, true);
    view.setBigUint64(b + 16, BigInt(addr), true);
    view.setBigUint64(b + 24, BigInt(offset), true);
    view.setBigUint64(b + 32, BigInt(size), true);
    view.setUint32(b + 40, link, true);
    view.setBigUint64(b + 56, BigInt(entsize), true);
  };

  writeShdr(0, 0, 0, 0, 0, 0, 0, 0);
  writeShdr(1, shNameOffsets[1], 1, textAddr, textOff, textBytes.length, 0, 0); // .text
  writeShdr(
    2,
    shNameOffsets[2],
    opts.useDynsymOnly ? 11 : 2,
    0,
    symOff,
    symtabBytes.length,
    3,
    24,
  );
  writeShdr(3, shNameOffsets[3], 3, 0, strOff, strtabBytes.length, 0, 0); // .strtab/.dynstr
  writeShdr(4, shNameOffsets[4], 3, 0, shstrOff, shstrBytes.length, 0, 0); // .shstrtab

  return out;
}

// ---------------------------------------------------------------------------
// 1. Client-side ELF64 .symtab / .strtab Parser & PC Symbol Overlay
// ---------------------------------------------------------------------------

test("parseElf64Symtab parses .symtab/.strtab, demangles Rust symbols, and resolves PCs accurately", async () => {
  const { parseElf64Symtab, resolveSymbolForPc, demangleSymbolName } = await traceHelpersPromise;

  assert.equal(
    demangleSymbolName("_ZN9blood_amm4swap17h0123456789abcdefE"),
    "blood_amm::swap",
  );
  assert.equal(demangleSymbolName("entrypoint"), "entrypoint");

  const elfBytes = buildSyntheticElf64({
    sbpfVersion: 3,
    textAddr: 0x120,
    symbols: [
      { name: "entrypoint", addr: 0x120, size: 64 },
      { name: "_ZN9blood_amm12execute_swap17hdeadbeef12345678E", addr: 0x160, size: 96 },
      { name: "verify_curve_invariant", addr: 0x1c0, size: 64 },
    ],
  });

  const parsed = parseElf64Symtab(elfBytes);
  assert.equal(parsed.ok, true, "Valid ELF64 .so binary must parse cleanly");
  assert.equal(parsed.sbpfVersion, 3);
  assert.equal(parsed.textAddr, 0x120);
  assert.equal(parsed.sourceSection, ".symtab");
  assert.equal(parsed.symbols?.length, 3);

  // PC as sBPF instruction index: pc=0 -> 0x120 (entrypoint)
  const symEntry = resolveSymbolForPc(parsed, 0);
  assert.equal(symEntry?.name, "entrypoint");
  assert.equal(symEntry?.offsetBytes, 0);
  assert.equal(symEntry?.display, "entrypoint");

  // PC as sBPF instruction index: pc=10 -> 0x120 + 80 = 0x170 -> execute_swap+0x10
  const symSwap = resolveSymbolForPc(parsed, 10);
  assert.equal(symSwap?.name, "blood_amm::execute_swap");
  assert.equal(symSwap?.offsetBytes, 0x10);
  assert.equal(symSwap?.display, "blood_amm::execute_swap+0x10");

  // PC as full sBPF virtual address (0x1_0000_0000 + 0x1c8) -> verify_curve_invariant+0x8
  const symVaddr = resolveSymbolForPc(parsed, 0x1_0000_0000 + 0x1c8);
  assert.equal(symVaddr?.name, "verify_curve_invariant");
  assert.equal(symVaddr?.offsetBytes, 8);
  assert.equal(symVaddr?.display, "verify_curve_invariant+0x8");
});

test("parseElf64Symtab falls back to .dynsym when .symtab is stripped and rejects malformed buffers", async () => {
  const { parseElf64Symtab } = await traceHelpersPromise;

  const dynElf = buildSyntheticElf64({
    useDynsymOnly: true,
    symbols: [{ name: "entrypoint", addr: 0x120, size: 32 }],
  });
  const dynParsed = parseElf64Symtab(dynElf);
  assert.equal(dynParsed.ok, true);
  assert.equal(dynParsed.sourceSection, ".dynsym");
  assert.equal(dynParsed.symbols?.[0]?.name, "entrypoint");

  const badMagic = parseElf64Symtab(new Uint8Array(128));
  assert.equal(badMagic.ok, false);
  assert.match(badMagic.error ?? "", /Invalid ELF magic/i);

  const tiny = parseElf64Symtab(new Uint8Array([0x7f, 0x45, 0x4c, 0x46]));
  assert.equal(tiny.ok, false);
});

// ---------------------------------------------------------------------------
// 2. Deterministic CU Flamegraph & CPI Call Tree Aggregation
// ---------------------------------------------------------------------------

test("aggregateFlamegraph computes hierarchical inclusive/self CU, % shares, and depth rows deterministically", async () => {
  const { aggregateFlamegraph } = await traceHelpersPromise;

  const summary = aggregateFlamegraph(
    [
      {
        id: "root-amm",
        parentId: null,
        depth: 0,
        program: "PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm",
        programName: "Blood AMM",
        label: "Blood AMM::swap",
        kind: "program",
        cu: 50_000,
        startStep: 0,
        endStep: 40,
        ok: true,
      },
      {
        id: "cpi-token",
        parentId: "root-amm",
        depth: 1,
        program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        programName: "SPL Token",
        label: "SPL Token::transferChecked",
        kind: "cpi",
        cu: 20_000,
        startStep: 10,
        endStep: 25,
        ok: true,
      },
      {
        id: "sys-invoke",
        parentId: "cpi-token",
        depth: 2,
        program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        programName: "SPL Token",
        label: "sol_invoke_signed_c",
        kind: "syscall",
        cu: 5_000,
        startStep: 12,
        endStep: 18,
        ok: true,
      },
      {
        id: "cpi-sys",
        parentId: "root-amm",
        depth: 1,
        program: "11111111111111111111111111111111",
        programName: "System Program",
        label: "System Program::transfer",
        kind: "cpi",
        cu: 10_000,
        startStep: 26,
        endStep: 35,
        ok: true,
      },
    ],
    [],
    50_000,
  );

  assert.equal(summary.totalCu, 50_000);
  assert.equal(summary.maxDepth, 2);
  assert.equal(summary.rowsByDepth.length, 3);

  const byId = new Map(summary.nodes.map((n) => [n.id, n]));
  assert.equal(byId.get("root-amm")?.selfCu, 20_000); // 50k - (20k + 10k)
  assert.equal(byId.get("root-amm")?.sharePct, 100);
  assert.equal(byId.get("cpi-token")?.selfCu, 15_000); // 20k - 5k
  assert.equal(byId.get("cpi-token")?.sharePct, 40);
  assert.equal(byId.get("sys-invoke")?.selfCu, 5_000);
  assert.equal(byId.get("sys-invoke")?.sharePct, 10);
  assert.equal(byId.get("cpi-sys")?.startPct, 40);
  assert.equal(byId.get("cpi-sys")?.sharePct, 20);
});

test("normalizeTracePayload honors pre_state vs tip_replay, originalStatusVerified/originalErr separation, and detects fault step", async () => {
  const { normalizeTracePayload } = await traceHelpersPromise;
  const sig = "5".repeat(88);

  const exact = normalizeTracePayload(
    {
      sig,
      slot: 342_100_001,
      ok: false,
      err: "Custom(6001)",
      stateMode: "pre_state",
      originalStatusVerified: true,
      originalErr: "Custom(6001)",
      sbpfVersion: 3,
      fecSet: 4,
      fecRecovered: true,
      verifyTile: 2,
      totalCu: 14_200,
      steps: [
        { step: 0, pc: 0, disasm: "mov64 r0, 0x0", cu: 1, regs: [0, 1, 2] },
        {
          step: 1,
          pc: 4,
          disasm: "stxdw [r10-0x8], r1",
          cu: 1,
          regs: [1, 2, 3],
          mem: { kind: "write", addr: "0x20000ff8", size: 8 },
          fault: "Custom(6001)",
        },
      ],
      accountDiffs: [
        {
          pubkey: "11111111111111111111111111111111",
          lamportsBefore: 1_000_000,
          lamportsAfter: 995_000,
          chunks: [{ offset: 0, beforeHex: "40420f0000000000", afterHex: "b82e0f0000000000" }],
        },
      ],
    },
    sig,
  );

  assert.ok(exact);
  assert.equal(exact.arrival.stateMode, "Exact Pre-State");
  assert.equal(exact.arrival.rawStateMode, "pre_state");
  assert.equal(exact.originalStatusVerified, true);
  assert.equal(exact.originalStatus, "failed");
  assert.equal(exact.originalErr, "Custom(6001)");
  assert.equal(exact.arrival.fecRecovered, true);
  assert.equal(exact.arrival.verifyTile, 2);
  assert.equal(exact.faultStepIndex, 1);
  assert.equal(exact.steps[1]?.mem?.kind, "write");
  assert.equal(exact.accountDiffs[0]?.changedBytes, 2);

  // Tip-state replay mismatch: tx SUCCEEDED on-chain, failed replay against current tip state
  const tipMismatch = normalizeTracePayload(
    {
      signature: sig,
      slot: 342_100_002,
      ok: false,
      err: { InstructionError: [0, { Custom: 6002 }] },
      stateMode: "tip_replay",
      originalStatusVerified: true,
      originalErr: null,
      units_consumed: 28_400,
      steps: [],
      account_diffs: [],
    },
    sig,
  );
  assert.ok(tipMismatch);
  assert.equal(tipMismatch.arrival.stateMode, "Tip-State Replay");
  assert.equal(tipMismatch.arrival.rawStateMode, "tip_replay");
  assert.equal(tipMismatch.ok, false, "SVM replay result must record replay failure");
  assert.equal(tipMismatch.originalStatusVerified, true);
  assert.equal(tipMismatch.originalStatus, "succeeded", "Original on-chain status must remain succeeded");
  assert.equal(tipMismatch.originalErr, null);

  // Unverified original status when backend cannot verify on-chain receipt
  const unverified = normalizeTracePayload(
    {
      signature: sig,
      slot: 342_100_003,
      ok: false,
      err: "InsufficientFunds",
      stateMode: "tip_replay",
      originalStatusVerified: false,
    },
    sig,
  );
  assert.ok(unverified);
  assert.equal(unverified.originalStatusVerified, false);
  assert.equal(unverified.originalStatus, "unverified");
});

test("a transaction whose accounts nobody has kept is run again with the accounts as they are now", async () => {
  const { readRun } = await traceHelpersPromise;
  const sig = "4".repeat(88);
  const [base, signal, before] = ["https://node.example/state/v1/trace", new AbortController().signal, globalThis.fetch];
  const gone = () => Response.json({ code: "PRESTATE_UNAVAILABLE", ok: false, stateMode: "unavailable" }, { status: 422 });
  const now = () => Response.json({ slot: 5, stateMode: "tip_replay", accountsSlot: 9, ok: false, err: { InstructionError: [2, { Custom: 1 }] }, originalStatusVerified: true, originalErr: null, steps: [], flamegraph: [] });
  const then = () => Response.json({ slot: 5, stateMode: "pre_state", ok: true, err: null, originalStatusVerified: true, originalErr: null, steps: [], flamegraph: [] });
  const ask = async (first: () => Response, second: () => Response) => {
    const asked: [url: string, method: string, body: unknown][] = [];
    globalThis.fetch = (async (url: string, how: RequestInit) => {
      asked.push([url, how.method ?? "GET", how.body ? JSON.parse(String(how.body)) : null]);
      return (asked.length === 1 ? first : second)();
    }) as typeof fetch;
    try { return { run: await readRun(base, sig, signal), asked }; } finally { globalThis.fetch = before; }
  };
  const lost = () => { throw new TypeError("no connection"); };
  const questions = [[`${base}/${sig}`, "GET", null], [`${base}/replay`, "POST", { signature: sig, stateMode: "tip_replay" }]];

  for (const first of [gone, lost]) {
    const { run, asked } = await ask(first, now);
    assert.deepEqual(asked, questions);
    // What came out this time and what came out on the chain are two things.
    assert.deepEqual([run?.arrival.rawStateMode, run?.accountsSlot, run?.ok, run?.originalStatus], ["tip_replay", 9, false, "succeeded"]);
    assert.ok(run?.err);
  }
  const kept = await ask(then, now);
  assert.deepEqual(kept.asked, questions.slice(0, 1));
  assert.deepEqual([kept.run?.arrival.rawStateMode, kept.run?.accountsSlot, kept.run?.ok], ["pre_state", null, true]);
  assert.equal((await ask(gone, lost)).run, null);

  // A register holds more than a number of this language can.
  const deep = await ask(gone, () => new Response(`{"stateMode":"tip_replay","steps":[{"pc":7,"regs":[18446744073709551615,9007199254740993,5]}]}`));
  assert.deepEqual(deep.run?.steps[0].regs.slice(0, 3), ["0xffffffffffffffff", "0x0020000000000001", "0x0000000000000005"]);
});

test("a real run is drawn with true widths, and its call tree holds the calls between programs alone", async () => {
  const { aggregateFlamegraph, callTree, normalizeTracePayload } = await traceHelpersPromise;
  const [amm, token, system] = ["PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "11111111111111111111111111111111"];
  const frame = (id: number, parent_id: number | null, depth: number, kind: string, program: string, cu_total: number, label = kind) => ({ id, parent_id, depth, kind, program, cu_total, label });
  const run = normalizeTracePayload({
    slot: 5, stateMode: "tip_replay", ok: false, unitsConsumed: 1_000, total_steps: 16_634, steps: [{ pc: 1, program: token }],
    flamegraph: [
      frame(0, null, 0, "native", system, 10, system),
      frame(1, null, 0, "entrypoint", amm, 990), frame(2, 1, 1, "fn", amm, 900, "fn@pc=9"), frame(3, 2, 2, "syscall", amm, 300, "sol_invoke_signed"),
      frame(4, 3, 3, "entrypoint", token, 200), frame(5, 4, 4, "fn", token, 1, "fn@pc=2"),
    ],
    cpi_tree: [{ program: system, err: null, children: [], cu_before: 809_000 }, { program: amm, err: "custom program error: 0xbc4", children: [{ program: token, err: null, children: [] }] }],
  }, "4".repeat(88)) as unknown as { frames: never[]; steps: never[]; totalCu: number; totalSteps: number; cuBudget: number; sbpfVersion: number | null };
  // What the answer does not say is not made up, and what it says of the budget counts.
  assert.deepEqual([run.cuBudget, run.sbpfVersion, run.totalSteps], [809_000, null, 16_634]);

  const { nodes } = aggregateFlamegraph(run.frames, run.steps, run.totalCu);
  assert.deepEqual(nodes.map(({ startPct, widthPct }) => [startPct, widthPct]), [[0, 1], [1, 99], [1, 90], [1, 30], [1, 20], [1, 0.1]]);
  assert.deepEqual(callTree(nodes).map(({ id, depth, kind, cu, selfCu, ok }) => [id, depth, kind, cu, selfCu, ok]), [
    ["0", 0, "program", 10, 10, true], ["1", 0, "program", 990, 790, false], ["4", 1, "cpi", 200, 200, true],
  ]);
  assert.ok(callTree(nodes).every(({ label }) => label !== "entrypoint"));
});

test("buildFallbackTraceFromExplorer reconstructs nested CPI tree and SPL/SOL byte diffs from Explorer metadata", async () => {
  const { buildFallbackTraceFromExplorer } = await traceHelpersPromise;
  const sig = "4".repeat(88);

  const fallback = buildFallbackTraceFromExplorer(
    sig,
    {
      sig,
      slot: 342_500_050,
      at: Date.now(),
      ok: true,
      err: null,
      source: "blood+rpc",
      kind: "buy",
      signer: "PLaT9j1G4fh8iKeeevYCtmSy6yt1ZTdRCmDgjd9QAeE",
      mint: "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump",
      symbol: "BLOOD",
      name: "Blood",
      sol: 1.5,
      usd: 240,
      tokens: 1000,
      priceUsd: 0.24,
      origin: 0,
      masked: 0,
      maskKind: 0,
      program: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
      programName: "pump.fun",
      fee: 5000,
      units: 42_000,
      accountCount: 8,
      ixCount: 2,
      funder: null,
      funderLabel: null,
      solChanges: [
        {
          account: "PLaT9j1G4fh8iKeeevYCtmSy6yt1ZTdRCmDgjd9QAeE",
          before: 10,
          after: 8.5,
          delta: -1.5,
        },
      ],
      tokenChanges: [
        {
          account: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
          before: 0,
          after: 1000,
          delta: 1000,
          symbol: "BLOOD",
        },
      ],
      instructions: [],
      logs: [
        "Program 6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P invoke [1]",
        "Program log: Instruction: Buy",
        "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [2]",
        "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA consumed 4645 of 192000 compute units",
        "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA success",
        "Program 6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P consumed 42000 of 200000 compute units",
        "Program 6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P success",
      ],
    },
    "svm trace worker returned HTTP 503",
  );

  assert.equal(fallback.source, "explorer-fallback");
  assert.equal(fallback.originalStatusVerified, true);
  assert.equal(fallback.originalStatus, "succeeded");
  assert.equal(fallback.arrival.stateMode, "Tip-State Replay");
  assert.equal(fallback.arrival.rawStateMode, "tip_replay");
  assert.equal(fallback.arrival.fecSet, null, "Must not fabricate slot % 16 FEC set in fallback");
  assert.equal(fallback.arrival.verifyTile, null, "Must not fabricate slot % 4 verify tile in fallback");
  assert.equal(fallback.frames.length, 2);
  assert.equal(fallback.frames[0]?.depth, 0);
  assert.equal(fallback.frames[1]?.depth, 1);
  assert.equal(fallback.frames[1]?.parentId, fallback.frames[0]?.id);
  assert.equal(fallback.frames[1]?.cu, 4645);
  assert.deepEqual(fallback.steps, [], "No steps and no registers that nobody has seen");
  assert.equal(fallback.accountDiffs.length, 2);
  assert.equal(fallback.accountDiffs[1]?.chunks[0]?.offset, 0x40);
});

test("normalizePhysicsSnapshot preserves explicit /v1/physics FEC masks and per-tile telemetry without fabricating missing fields", async () => {
  const { normalizePhysicsSnapshot } = await physicsHelpersPromise;

  const snap = normalizePhysicsSnapshot(
    {
      slot: 342_500_999,
      fecRecovered: 18,
      verifyParallel: 12_000,
      verifyMidSlotPct: 93.4,
      shmPublished: 410,
      block: {
        slot: 342_500_999,
        fecSets: [
          {
            setIndex: 0,
            dataMask: 0x0fffffff,
            repairMask: 0x30000000,
            fecMask: 0xc0000000,
            codingCount: 16,
          },
        ],
      },
      verifyTiles: [
        { tileId: 0, midSlotHitPct: 94.1, verifiedSigs: 3100, verifyUs: 118 },
        { tileId: 1, midSlotHitPct: 92.8, verifiedSigs: 2950, verifyUs: 124 },
        { tileId: 2, midSlotHitPct: 93.2, verifiedSigs: 3000, verifyUs: 121 },
        { tileId: 3, midSlotHitPct: 93.5, verifiedSigs: 2950, verifyUs: 119 },
      ],
    },
    "https://rpc.bloodclient.app/v1/physics",
  );

  assert.ok(snap);
  assert.equal(snap.source, "physics");
  assert.equal(snap.activeSlot.fecRecoveredInSlot, 2);
  assert.equal(snap.activeSlot.repairInSlot, 2);
  assert.equal(snap.activeSlot.sets[0]?.shreds[31], "fec");
  assert.equal(snap.activeSlot.sets[0]?.shreds[29], "repair");
  assert.equal(snap.activeSlot.sets[0]?.shreds[0], "turbine");
  assert.equal(snap.tiles.length, 4);
  assert.equal(snap.tiles[0]?.verifyUs, 118);
  // A stage that nobody reports is left out (never invented 42/86/310/38 us)
  assert.equal(snap.pipeline.some((p) => p.id === "stream"), false);
  assert.equal(snap.pipeline.find((p) => p.id === "bshm")?.latencyUs, null);
});

// ---------------------------------------------------------------------------
// 3. Physics Observatory Normalization (Strictly Live /v1/physics SlotPhysics)
// ---------------------------------------------------------------------------

test("normalizePhysicsSnapshot parses native node/physics.blood SlotPhysics rings and returns null on empty/unreachable payloads", async () => {
  const { normalizePhysicsSnapshot } = await physicsHelpersPromise;

  // Empty / unreachable payloads return null so UI shows honest waiting state
  assert.equal(normalizePhysicsSnapshot(null, "https://rpc.bloodclient.app/v1/physics"), null);
  assert.equal(normalizePhysicsSnapshot({}, "https://rpc.bloodclient.app/v1/physics"), null);
  assert.equal(normalizePhysicsSnapshot({ ok: false, error: "unavailable" }, "https://rpc.bloodclient.app/v1/physics"), null);
  assert.equal(normalizePhysicsSnapshot({ at: 1_767_000_000_000, active_slot: 0, slots: [] }, "https://rpc.bloodclient.app/v1/physics"), null);

  // Real node/physics.blood GET /physics payload
  const snap = normalizePhysicsSnapshot(
    {
      at: 1_767_000_000_000,
      active_slot: 342_500_012,
      ring_capacity: 64,
      tracked_slots: 16,
      active: [],
      slots: [
        {
          slot: 342_500_012,
          parent: 342_500_011,
          leader: "Vote111111111111111111111111111111111111111",
          phase: "Passed",
          verify_mid_slot_hits: 2,
          ends_block_us: 240,
          confirm_us: 410,
          bshm_pub_us: 422,
          sets_seen: 2,
          sets_closed: 2,
          turbine_shreds: 60,
          repair_shreds: 2,
          fec_recovered: 2,
          tx_count: 140,
          sets: [
            {
              set_idx: 0,
              first_shred_us: 45,
              close_us: 210,
              turbine_count: 30,
              repair_count: 2,
              coding_count: 16,
              fec_recovered_count: 0,
              data_mask: 0xffffffff,
              repair_mask: 0xc0000000,
              fec_mask: 0,
              rs_decode_us: 0,
              verify_tile_id: 0,
              verify_us: 95,
              tx_count: 72,
              sealed: true,
            },
            {
              set_idx: 1,
              first_shred_us: 65,
              close_us: 240,
              turbine_count: 30,
              repair_count: 0,
              coding_count: 20,
              fec_recovered_count: 2,
              data_mask: 0xffffffff,
              repair_mask: 0,
              fec_mask: 0xc0000000,
              rs_decode_us: 78,
              verify_tile_id: 1,
              verify_us: 105,
              tx_count: 68,
              sealed: true,
            },
          ],
        },
      ],
    },
    "https://rpc.bloodclient.app/v1/physics",
  );

  assert.ok(snap, "Native node/physics.blood payload must normalize cleanly");
  assert.equal(snap.slot, 342_500_012);
  assert.equal(snap.activeSlot.sets.length, 2);
  assert.equal(snap.activeSlot.sets[0]?.shreds.length, 32);
  assert.equal(snap.fecRecovered, 2);
  assert.equal(snap.tiles.length, 2, "Only tiles observed in live sets must be emitted");
  assert.equal(snap.tiles[0]?.tileId, 0);
  assert.equal(snap.tiles[0]?.verifyUs, 95);
  assert.equal(snap.tiles[1]?.tileId, 1);
  assert.equal(snap.tiles[1]?.verifyUs, 105);
  // Times count from the birth of the slot; a stage lasts from its first moment to its last one.
  assert.deepEqual(
    snap.pipeline.map((p) => [p.id, p.latencyUs]),
    [["turbine", 170], ["fec", 78], ["verify", 100], ["block", 170], ["bshm", 12]],
  );
  assert.deepEqual([snap.pipelineSlot, snap.totalPipelineUs], [342_500_012, 422 - 45]);
  assert.equal(snap.verifyMidSlotPct, 100);
});

test("the pipeline of the physics page is about the newest slot that has gone all the way", async () => {
  const { normalizePhysicsSnapshot } = await physicsHelpersPromise;
  const set = { set_idx: 0, first_shred_us: 100, close_us: 1_100, data_mask: 1, verify_tile_id: 0, verify_us: 50 };
  const snap = normalizePhysicsSnapshot(
    {
      active_slot: 9,
      slots: [
        { slot: 9, phase: "filling", confirm_us: null, bshm_pub_us: null, sets: [set] },
        { slot: 8, phase: "passed", ends_block_us: 5_000, confirm_us: 9_000, bshm_pub_us: 9_500, sets: [set] },
        { slot: 7, phase: "passed", ends_block_us: 1, confirm_us: 2, bshm_pub_us: 3, sets: [set] },
      ],
    },
    "https://rpc.bloodclient.app/v1/physics",
  );
  assert.deepEqual([snap?.slot, snap?.pipelineSlot, snap?.totalPipelineUs], [9, 8, 9_400]);
  assert.deepEqual(snap?.pipeline.map((p) => p.latencyUs), [1_000, null, 50, 4_000, 500]);
});

// ---------------------------------------------------------------------------
// 4. Nav MORE Wiring, ExplorerTxView Link, and Strict Hygiene Audit
// ---------------------------------------------------------------------------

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

test('ExplorerTxView.tsx wires clean "Open in sBPF Debugger" Link to /trace/${sig}', () => {
  const src = readWebFile("src/components/explorer/ExplorerTxView.tsx");
  const code = stripComments(src);

  assert.ok(
    code.includes("Open in sBPF Debugger"),
    'ExplorerTxView.tsx must include "Open in sBPF Debugger" action label',
  );
  assert.match(
    code,
    /<Link\b[^>]*href=\{`\/trace\/\$\{sig\}`\}/,
    'ExplorerTxView.tsx must render <Link href={`/trace/${sig}`}>',
  );
});

test("all physics and trace files exist, wire required endpoints/exports, and contain zero emojis or leaked IPv4 addresses", () => {
  const ownedFiles = [
    "src/app/physics/page.tsx",
    "src/components/physics/PhysicsClient.tsx",
    "src/app/trace/page.tsx",
    "src/app/trace/[sig]/page.tsx",
    "src/components/trace/TraceDebuggerClient.tsx",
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
  assert.ok(physicsSrc.includes("/v1/physics"), "PhysicsClient must poll /v1/physics");
  assert.ok(
    physicsSrc.includes("cannot be read right now"),
    "PhysicsClient must say it when /v1/physics cannot be read",
  );
  assert.equal(physicsSrc.includes("slotShredHash"), false, "PhysicsClient must NOT contain synthetic shred hashing");
  assert.equal(physicsSrc.includes("buildDerivedTiles"), false, "PhysicsClient must NOT fabricate derived verify tiles");
  assert.equal(SUB_12PX_RE.exec(physicsSrc), null, "PhysicsClient must contain ZERO sub-12px classes");
  assert.ok(physicsSrc.includes("GF(2^8)"), "PhysicsClient must label pure-Blood GF(2^8) RS-FEC");
  assert.ok(physicsSrc.includes("/dev/shm BSHM v3"), "PhysicsClient must include /dev/shm BSHM v3 pipeline stage");

  const traceSrc = readWebFile("src/components/trace/TraceDebuggerClient.tsx");
  assert.ok(traceSrc.includes("/v1/trace"), "TraceDebuggerClient must fetch /v1/trace/<sig>");
  assert.ok(traceSrc.includes("/api/explorer/overview"), "TraceDebuggerClient must fetch recent live mainnet txs from /api/explorer/overview");
  assert.ok(traceSrc.includes("/api/explorer/tx/"), "TraceDebuggerClient must gracefully fall back to /api/explorer/tx/<sig>");
  assert.ok(traceSrc.includes("Exact Pre-State") && traceSrc.includes("Tip-State Replay"), "TraceDebuggerClient must distinguish Exact Pre-State vs Tip-State Replay");
  assert.ok(traceSrc.includes("pre_state") && traceSrc.includes("tip_replay"), "TraceDebuggerClient must handle raw pre_state vs tip_replay stateMode values");
  assert.ok(traceSrc.includes("originalStatusVerified") && traceSrc.includes("originalErr"), "TraceDebuggerClient must read originalStatusVerified and originalErr");
  assert.ok(
    traceSrc.includes("Replayed against current tip state (historical pre-state outside 256-slot undo window). State-dependent transactions (such as swaps/curves) can fail replay even when they succeeded on-chain."),
    "TraceDebuggerClient must display exact factual tip_replay notice",
  );
  assert.ok(
    traceSrc.includes("Replayed against captured exact pre-slot state"),
    "TraceDebuggerClient must label pre_state replays clearly",
  );
  assert.equal(SUB_12PX_RE.exec(traceSrc), null, "TraceDebuggerClient must contain ZERO sub-12px classes");
  assert.ok(traceSrc.includes("Export Trace PNG") && traceSrc.includes("2400×1350"), "TraceDebuggerClient must provide 2400x1350 HiDPI Export Trace PNG");
});
