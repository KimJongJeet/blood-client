import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as web3 from "@solana/web3.js";
import { PublicKey } from "@solana/web3.js";
import { attachJitoTip, MAX_TX_BYTES, measureOrder, type Order } from "../src/lib/carry.ts";
import { JITO_TIP_ACCOUNTS } from "../src/lib/jito.ts";
import { follow, type Given, inWords, type Journey, type Look } from "../src/lib/journey.ts";
import {
  clampJitoTipSol,
  DEFAULT_MEV_SHIELD_CONFIG,
  formatTipSol,
  loadMevShieldConfig,
  MEV_SHIELD_CHANGE_EVENT,
  MEV_SHIELD_STORAGE_KEY,
  pickJitoTipAccount,
  saveMevShieldConfig,
  solToTipLamports,
} from "../src/lib/mev-shield.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, "..");

const SLOT = 486_871_228;
const SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
const BUNDLE_ID = "a".repeat(64);

/**
 * Strips JavaScript/TypeScript `//` and `/* ... *\/` comments while preserving string and template literals
 * so static security and wiring guards never false-positive on comments or URL literals.
 */
function stripCommentsPreserveStrings(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = source[i];
        out += c;
        if (c === "\\" && i + 1 < len) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/** Finds direct `rpc("method", ...)` or `rpc<T>("method", ...)` calls in comment-stripped source. */
function findDirectRpcCalls(source: string): string[] {
  const code = stripCommentsPreserveStrings(source);
  const found: string[] = [];
  const identRe = /\brpc\b/g;

  let match: RegExpExecArray | null;
  while ((match = identRe.exec(code)) !== null) {
    let prev = match.index - 1;
    while (prev >= 0 && /\s/.test(code[prev])) prev--;
    if (prev >= 0 && code[prev] === ".") continue;

    let pos = match.index + 3;
    while (pos < code.length && /\s/.test(code[pos])) pos++;

    if (code[pos] === "<") {
      let depth = 0;
      while (pos < code.length) {
        const ch = code[pos];
        if (ch === '"' || ch === "'" || ch === "`") {
          const quote = ch;
          pos++;
          while (pos < code.length) {
            if (code[pos] === "\\") {
              pos += 2;
              continue;
            }
            if (code[pos++] === quote) break;
          }
          continue;
        }
        if (ch === "=" && code[pos + 1] === ">") {
          pos += 2;
          continue;
        }
        if (ch === "<") depth++;
        else if (ch === ">") {
          depth--;
          if (depth === 0) {
            pos++;
            break;
          }
        }
        pos++;
      }
      while (pos < code.length && /\s/.test(code[pos])) pos++;
    }

    if (code[pos] !== "(") continue;
    pos++;
    while (pos < code.length && /\s/.test(code[pos])) pos++;

    const quote = code[pos];
    if (quote !== '"' && quote !== "'" && quote !== "`") continue;
    pos++;
    const start = pos;
    while (pos < code.length && code[pos] !== quote) {
      if (code[pos] === "\\") pos++;
      pos++;
    }
    if (pos < code.length && code[pos] === quote) {
      found.push(code.slice(start, pos));
    }
  }

  return found;
}

/** Extracts a balanced delimiter span (`{...}` or `(...)`) starting at or after `anchorIndex`. */
function extractBalanced(code: string, anchorIndex: number, openChar: "{" | "(", closeChar: "}" | ")"): string {
  const openIdx = code.indexOf(openChar, anchorIndex);
  assert.notEqual(openIdx, -1, `Expected opening '${openChar}' after offset ${anchorIndex}`);
  let depth = 0;
  for (let i = openIdx; i < code.length; i++) {
    const ch = code[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i++;
      while (i < code.length) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === quote) break;
        i++;
      }
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return code.slice(openIdx, i + 1);
    }
  }
  return code.slice(openIdx);
}

/**
 * Checks whether a `{ ... }` block unconditionally terminates with `return` (either directly as its
 * final top-level statement or via a terminating `try { ... return } catch { ... return }` block).
 */
function blockAlwaysReturns(block: string): boolean {
  assert.ok(block.startsWith("{") && block.endsWith("}"), "Expected brace-delimited block");
  const inner = block.slice(1, -1);
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let topLevelText = "";

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) topLevelText += " ";
      i++;
      while (i < inner.length) {
        if (inner[i] === "\\") {
          i += 2;
          continue;
        }
        if (inner[i] === quote) break;
        i++;
      }
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) topLevelText += ";";
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      topLevelText += ch;
    }
  }

  const statements = topLevelText
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const last = statements.at(-1) ?? "";
  if (/^return\b/.test(last)) return true;

  // Check if the final top-level construct is `try { ... } catch (...) { ... }` where both branches return.
  const trimmed = inner.trim();
  const lastTryIdx = trimmed.lastIndexOf("try");
  if (lastTryIdx !== -1 && /^try\s*\{/.test(trimmed.slice(lastTryIdx))) {
    const tryBlock = extractBalanced(trimmed, lastTryIdx, "{", "}");
    const afterTryIdx = lastTryIdx + trimmed.slice(lastTryIdx).indexOf("{") + tryBlock.length;
    const afterTry = trimmed.slice(afterTryIdx).trimStart();
    if (/^catch\b/.test(afterTry)) {
      const catchOpenOffset = afterTry.indexOf("{");
      if (catchOpenOffset !== -1) {
        const catchBlock = extractBalanced(afterTry, catchOpenOffset, "{", "}");
        const trailing = afterTry.slice(catchOpenOffset + catchBlock.length).trim();
        if (trailing === "" || /^finally\b/.test(trailing)) {
          return blockAlwaysReturns(tryBlock) && blockAlwaysReturns(catchBlock);
        }
      }
    }
  }

  return false;
}

interface MockBrowserHandle {
  map: Map<string, string>;
  events: Event[];
  setThrowOnRead: (shouldThrow: boolean) => void;
  setThrowOnWrite: (shouldThrow: boolean) => void;
}

function withBrowserGlobals(fn: (mock: MockBrowserHandle) => void): void {
  const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

  const map = new Map<string, string>();
  const events: Event[] = [];
  let throwOnRead = false;
  let throwOnWrite = false;

  const storage: Storage = {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      if (throwOnRead) throw new Error("SecurityError: storage read blocked");
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      if (throwOnWrite) throw new Error("QuotaExceededError: storage write blocked");
      map.set(key, String(value));
    },
  };

  const mockWindow = {
    localStorage: storage,
    dispatchEvent(event: Event) {
      events.push(event);
      return true;
    },
    addEventListener() {},
    removeEventListener() {},
  };

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: mockWindow,
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: storage,
  });

  try {
    fn({
      map,
      events,
      setThrowOnRead(next: boolean) {
        throwOnRead = next;
      },
      setThrowOnWrite(next: boolean) {
        throwOnWrite = next;
      },
    });
  } finally {
    if (prevWindowDesc) {
      Object.defineProperty(globalThis, "window", prevWindowDesc);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
    if (prevStorageDesc) {
      Object.defineProperty(globalThis, "localStorage", prevStorageDesc);
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  }
}

function withSsrGlobals(fn: () => void): void {
  const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: undefined,
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: undefined,
  });

  try {
    fn();
  } finally {
    if (prevWindowDesc) {
      Object.defineProperty(globalThis, "window", prevWindowDesc);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
    if (prevStorageDesc) {
      Object.defineProperty(globalThis, "localStorage", prevStorageDesc);
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  }
}

// ---------------------------------------------------------------------------
// 1. mev-shield.ts Pure Unit Tests
// ---------------------------------------------------------------------------

test("DEFAULT_MEV_SHIELD_CONFIG matches locked contract", () => {
  assert.deepEqual(DEFAULT_MEV_SHIELD_CONFIG, {
    enabled: false,
    tipSol: 0.001,
    dryRun: true,
  });
  assert.equal(Object.isFrozen(DEFAULT_MEV_SHIELD_CONFIG), true);
  assert.equal(typeof MEV_SHIELD_CHANGE_EVENT, "string");
  assert.ok(MEV_SHIELD_CHANGE_EVENT.length > 0);
  assert.equal(typeof MEV_SHIELD_STORAGE_KEY, "string");
  assert.ok(MEV_SHIELD_STORAGE_KEY.length > 0);
});

test("clampJitoTipSol clamps bounds [0.0001, 0.25], defaults invalid/non-positive values to 0.001, and preserves presets", () => {
  // Standard presets and valid bounds preserved
  assert.equal(clampJitoTipSol(0.0001), 0.0001);
  assert.equal(clampJitoTipSol(0.0005), 0.0005);
  assert.equal(clampJitoTipSol(0.001), 0.001);
  assert.equal(clampJitoTipSol(0.005), 0.005);
  assert.equal(clampJitoTipSol(0.01), 0.01);
  assert.equal(clampJitoTipSol(0.25), 0.25);

  // Positive values below 0.0001 clamp up to 0.0001
  assert.equal(clampJitoTipSol(0.00009), 0.0001);
  assert.equal(clampJitoTipSol(0.00005), 0.0001);
  assert.equal(clampJitoTipSol(0.00001), 0.0001);
  assert.equal(clampJitoTipSol(1e-9), 0.0001);

  // Values above 0.25 clamp down to 0.25
  assert.equal(clampJitoTipSol(0.2501), 0.25);
  assert.equal(clampJitoTipSol(0.5), 0.25);
  assert.equal(clampJitoTipSol(1), 0.25);
  assert.equal(clampJitoTipSol(99), 0.25);

  // NaN, Infinity, -Infinity, and <= 0 default to 0.001
  assert.equal(clampJitoTipSol(Number.NaN), 0.001);
  assert.equal(clampJitoTipSol(Number.POSITIVE_INFINITY), 0.001);
  assert.equal(clampJitoTipSol(Number.NEGATIVE_INFINITY), 0.001);
  assert.equal(clampJitoTipSol(0), 0.001);
  assert.equal(clampJitoTipSol(-0), 0.001);
  assert.equal(clampJitoTipSol(-0.001), 0.001);
  assert.equal(clampJitoTipSol(-5), 0.001);
});

test("solToTipLamports converts preset and edge SOL tips into exact integer lamports", () => {
  assert.equal(solToTipLamports(0.001), 1_000_000);
  assert.equal(solToTipLamports(0.0005), 500_000);
  assert.equal(solToTipLamports(0.005), 5_000_000);
  assert.equal(solToTipLamports(0.01), 10_000_000);
  assert.equal(solToTipLamports(0.0001), 100_000);
  assert.equal(solToTipLamports(0.25), 250_000_000);

  // Clamping behavior propagates into lamports
  assert.equal(solToTipLamports(0.00001), 100_000);
  assert.equal(solToTipLamports(5), 250_000_000);
  assert.equal(solToTipLamports(0), 1_000_000);
  assert.equal(solToTipLamports(-1), 1_000_000);
  assert.equal(solToTipLamports(Number.NaN), 1_000_000);
  assert.equal(Number.isSafeInteger(solToTipLamports(0.001)), true);
});

test("pickJitoTipAccount returns valid official JITO_TIP_ACCOUNTS and cycles across all 8 with seeds 0..7", () => {
  assert.equal(JITO_TIP_ACCOUNTS.length, 8);

  const cycle: string[] = [];
  for (let seed = 0; seed < 8; seed++) {
    const account = pickJitoTipAccount(seed);
    assert.ok(JITO_TIP_ACCOUNTS.includes(account), `Seed ${seed} must return an official Jito tip account`);
    assert.equal(new PublicKey(account).toBase58(), account);
    cycle.push(account);
  }
  assert.equal(new Set(cycle).size, 8, "Seeds 0..7 must cover all 8 unique official Jito tip accounts");

  // Modular cycling wraps cleanly on seeds 8..15
  for (let seed = 0; seed < 8; seed++) {
    assert.equal(pickJitoTipAccount(seed + 8), cycle[seed]);
  }

  // Unseeded selection always yields one of the 8 official accounts
  for (let i = 0; i < 24; i++) {
    const randomPick = pickJitoTipAccount();
    assert.ok(JITO_TIP_ACCOUNTS.includes(randomPick));
  }
});

test("formatTipSol formats tip presets cleanly without scientific notation or trailing zeros", () => {
  const cases: ReadonlyArray<readonly [number, string]> = [
    [0.0001, "0.0001"],
    [0.0005, "0.0005"],
    [0.001, "0.001"],
    [0.005, "0.005"],
    [0.01, "0.01"],
    [0.25, "0.25"],
  ];

  for (const [tip, expected] of cases) {
    const formatted = formatTipSol(tip);
    assert.equal(formatted, expected);
    assert.doesNotMatch(formatted, /[eE][+-]?\d+/, `formatTipSol(${tip}) must not use scientific notation`);
  }

  // Out-of-range inputs clamp cleanly without scientific notation
  assert.equal(formatTipSol(0.0000001), "0.0001");
  assert.equal(formatTipSol(10), "0.25");
  assert.equal(formatTipSol(Number.NaN), "0.001");
});

test("loadMevShieldConfig and saveMevShieldConfig are SSR-safe when window is undefined", () => {
  withSsrGlobals(() => {
    assert.equal(typeof window, "undefined");
    const loaded = loadMevShieldConfig();
    assert.deepEqual(loaded, DEFAULT_MEV_SHIELD_CONFIG);
    assert.doesNotThrow(() => {
      const saved = saveMevShieldConfig({ enabled: true, tipSol: 0.005, dryRun: false });
      assert.deepEqual(saved, { enabled: true, tipSol: 0.005, dryRun: false });
    });
  });
});

test("loadMevShieldConfig and saveMevShieldConfig persist cleanly, recover from corrupt JSON / out-of-range tips, and emit MEV_SHIELD_CHANGE_EVENT", () => {
  withBrowserGlobals((mock) => {
    // Empty storage returns default config
    assert.deepEqual(loadMevShieldConfig(), DEFAULT_MEV_SHIELD_CONFIG);

    // Save persists to localStorage and dispatches MEV_SHIELD_CHANGE_EVENT
    const saved = saveMevShieldConfig({ enabled: true, tipSol: 0.005, dryRun: false });
    assert.deepEqual(saved, { enabled: true, tipSol: 0.005, dryRun: false });
    assert.deepEqual(loadMevShieldConfig(), { enabled: true, tipSol: 0.005, dryRun: false });
    assert.equal(mock.events.length, 1);
    assert.equal(mock.events[0].type, MEV_SHIELD_CHANGE_EVENT);

    // Partial update preserves untouched fields and emits another event
    const patched = saveMevShieldConfig({ tipSol: 0.01 });
    assert.deepEqual(patched, { enabled: true, tipSol: 0.01, dryRun: false });
    assert.deepEqual(loadMevShieldConfig(), { enabled: true, tipSol: 0.01, dryRun: false });
    assert.equal(mock.events.length, 2);
    assert.equal(mock.events[1].type, MEV_SHIELD_CHANGE_EVENT);

    // Out-of-range tips clamp on save
    saveMevShieldConfig({ tipSol: 50 });
    assert.equal(loadMevShieldConfig().tipSol, 0.25);
    saveMevShieldConfig({ tipSol: 0.00001 });
    assert.equal(loadMevShieldConfig().tipSol, 0.0001);

    // Corrupt localStorage payloads recover cleanly to defaults
    for (const bad of ["{not-json", "", "null", "[]", "42", '"hello"']) {
      mock.map.set(MEV_SHIELD_STORAGE_KEY, bad);
      assert.deepEqual(loadMevShieldConfig(), DEFAULT_MEV_SHIELD_CONFIG);
    }

    // Out-of-range and wrong-typed fields in persisted JSON recover safely
    mock.map.set(
      MEV_SHIELD_STORAGE_KEY,
      JSON.stringify({ enabled: true, tipSol: 999, dryRun: false }),
    );
    assert.deepEqual(loadMevShieldConfig(), { enabled: true, tipSol: 0.25, dryRun: false });

    mock.map.set(
      MEV_SHIELD_STORAGE_KEY,
      JSON.stringify({ enabled: true, tipSol: 0.00001, dryRun: true }),
    );
    assert.deepEqual(loadMevShieldConfig(), { enabled: true, tipSol: 0.0001, dryRun: true });

    mock.map.set(
      MEV_SHIELD_STORAGE_KEY,
      JSON.stringify({ enabled: "yes", tipSol: -3, dryRun: 123 }),
    );
    assert.deepEqual(loadMevShieldConfig(), { enabled: false, tipSol: 0.001, dryRun: true });

    // Storage exceptions (private mode / quota errors) never throw
    mock.setThrowOnRead(true);
    assert.deepEqual(loadMevShieldConfig(), DEFAULT_MEV_SHIELD_CONFIG);
    mock.setThrowOnRead(false);

    mock.setThrowOnWrite(true);
    assert.doesNotThrow(() => saveMevShieldConfig({ enabled: true, tipSol: 0.005 }));
    mock.setThrowOnWrite(false);
  });
});

// ---------------------------------------------------------------------------
// 2. journey.ts Jito MEV Shield Flow & Backwards Compatibility Tests
// ---------------------------------------------------------------------------

test("follow() with Jito MEV Shield preserves jito, helped=false, bundleId, and dryRunPassed across lifecycle", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 2_000_000 });

  const told: Journey[] = [];
  let endJourney: Journey | null = null;
  let endError: unknown = null;
  let lookCount = 0;

  void follow({
    give: async (): Promise<Given> => ({
      signature: SIG,
      by: "jito",
      bundleId: BUNDLE_ID,
      dryRunPassed: true,
    }),
    look: async (): Promise<Look> => {
      lookCount += 1;
      if (lookCount < 3) return { status: "pending", node: null };
      return {
        status: "done",
        slot: SLOT,
        node: { leaders: 0, slot: SLOT, ms: 420, over: false },
      };
    },
    tell: (journey) => told.push({ ...journey }),
  }).then(
    (journey) => {
      endJourney = journey;
    },
    (error: unknown) => {
      endError = error;
    },
  );

  while (endJourney === null && endError === null) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(200);
  }

  assert.equal(endError, null);
  assert.ok(endJourney !== null);
  const done: Journey = endJourney;

  assert.equal(done.signature, SIG);
  assert.equal(done.jito, true);
  assert.equal(done.helped, false);
  assert.equal(done.bundleId, BUNDLE_ID);
  assert.equal(done.dryRunPassed, true);
  assert.equal(done.slot, SLOT);
  assert.equal(done.ms, 420);

  assert.ok(told.length >= 1, "follow() must emit initial waiting Jito journey");
  assert.equal(told[0].jito, true);
  assert.equal(told[0].helped, false);
  assert.equal(told[0].bundleId, BUNDLE_ID);
  assert.equal(told[0].dryRunPassed, true);
  assert.equal(told[0].slot, undefined);
});

test("follow() keeps helped=false and jito=true even if confirmation passes HELP_MS and retries give(true)", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 2_500_000 });
  const start = Date.now();
  let giveAgainCalls = 0;
  let endJourney: Journey | null = null;
  let endError: unknown = null;

  void follow({
    give: async (again): Promise<Given> => {
      if (again) giveAgainCalls += 1;
      return {
        signature: SIG,
        by: "jito",
        bundleId: BUNDLE_ID,
        dryRunPassed: true,
      };
    },
    look: async (): Promise<Look> => {
      if (Date.now() - start < 5_000) return { status: "pending", node: null };
      return {
        status: "done",
        slot: SLOT,
        node: { leaders: 0, slot: SLOT, ms: 5_050, over: false },
      };
    },
    tell: () => {},
  }).then(
    (journey) => {
      endJourney = journey;
    },
    (error: unknown) => {
      endError = error;
    },
  );

  while (endJourney === null && endError === null) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(200);
  }

  assert.equal(endError, null);
  assert.ok(endJourney !== null);
  const done: Journey = endJourney;
  assert.equal(done.jito, true);
  assert.equal(done.helped, false);
  assert.equal(done.bundleId, BUNDLE_ID);
  assert.equal(done.dryRunPassed, true);
  assert.equal(giveAgainCalls <= 1, true);
});

test("inWords(journey) formats Jito MEV Shield waiting & landed states accurately without claiming an RPC server sent it", () => {
  const waitingWords = inWords({
    signature: SIG,
    helped: false,
    leaders: 0,
    jito: true,
    bundleId: BUNDLE_ID,
    dryRunPassed: true,
  });
  assert.match(waitingWords, /Jito MEV Shield/i);
  assert.match(waitingWords, /waiting|bundle/i);
  assert.equal(waitingWords.includes("An RPC server sent it"), false);

  const landedWords = inWords({
    signature: SIG,
    helped: false,
    leaders: 0,
    slot: SLOT,
    ms: 612,
    jito: true,
    bundleId: BUNDLE_ID,
    dryRunPassed: true,
  });
  assert.match(landedWords, /Jito MEV Shield/i);
  assert.ok(landedWords.includes("486,871,228"));
  assert.ok(landedWords.includes("0.6 s"));
  assert.equal(landedWords.includes("An RPC server sent it"), false);

  const landedWsWords = inWords({
    signature: SIG,
    helped: false,
    leaders: 0,
    slot: SLOT,
    ms: 410,
    viaWs: true,
    jito: true,
    bundleId: BUNDLE_ID,
    dryRunPassed: true,
  });
  assert.match(landedWsWords, /Jito MEV Shield/i);
  assert.ok(landedWsWords.includes("Confirmed directly in block 486,871,228, 0.4 s after it was sent."));
  assert.equal(landedWsWords.includes("An RPC server sent it"), false);

  const doubtWords = inWords({
    signature: SIG,
    helped: false,
    leaders: 0,
    jito: true,
    doubt: "The price moved. Try again or allow more slippage.",
  });
  assert.equal(doubtWords, "It may not go through. The price moved.");
});

test("non-Jito follow() and inWords() behavior remains 100% preserved", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 3_000_000 });

  let nodeDone: Journey | null = null;
  let nodeErr: unknown = null;
  void follow({
    give: async () => ({ signature: SIG, by: "node" }),
    look: async () => ({
      status: "done",
      slot: SLOT,
      node: { leaders: 1, slot: SLOT, ms: 612, over: false },
    }),
    tell: () => {},
  }).then(
    (j) => {
      nodeDone = j;
    },
    (e: unknown) => {
      nodeErr = e;
    },
  );

  while (nodeDone === null && nodeErr === null) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(100);
  }
  assert.equal(nodeErr, null);
  assert.ok(nodeDone !== null);
  const nodeJourney: Journey = nodeDone;
  assert.equal(nodeJourney.helped, false);
  assert.equal(Boolean(nodeJourney.jito), false);
  assert.equal(nodeJourney.leaders, 1);
  assert.equal(nodeJourney.slot, SLOT);

  let rpcDone: Journey | null = null;
  let rpcErr: unknown = null;
  void follow({
    give: async () => ({ signature: SIG, by: "rpc" }),
    look: async () => ({ status: "done", slot: SLOT, node: null }),
    tell: () => {},
  }).then(
    (j) => {
      rpcDone = j;
    },
    (e: unknown) => {
      rpcErr = e;
    },
  );

  while (rpcDone === null && rpcErr === null) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(100);
  }
  assert.equal(rpcErr, null);
  assert.ok(rpcDone !== null);
  const rpcJourney: Journey = rpcDone;
  assert.equal(rpcJourney.helped, true);
  assert.equal(Boolean(rpcJourney.jito), false);
  assert.equal(rpcJourney.slot, SLOT);

  // Exact non-Jito copy regression checks
  assert.equal(
    inWords({ signature: SIG, helped: false, leaders: 0 }),
    "Our node has it and waits for the next leader.",
  );
  assert.equal(
    inWords({ signature: SIG, helped: false, leaders: 1, slot: SLOT, ms: 612 }),
    "Our node sent it straight to the leader. In block 486,871,228, 0.6 s after it was sent.",
  );
  assert.equal(
    inWords({ signature: SIG, helped: false, leaders: 1, slot: SLOT, ms: 410, viaWs: true }),
    "Our node sent it straight to the leader. Confirmed directly in block 486,871,228, 0.4 s after it was sent.",
  );
  assert.equal(
    inWords({ signature: SIG, helped: true, leaders: 0, slot: SLOT }),
    "An RPC server sent it this time. In block 486,871,228.",
  );
  assert.equal(
    inWords({ signature: SIG, helped: true, leaders: 2, slot: SLOT, ms: 5_013 }),
    "Our node and an RPC server both sent it. In block 486,871,228, 5.0 s after it was sent.",
  );
});

// ---------------------------------------------------------------------------
// 3. carry.ts Runtime Unit Test (`attachJitoTip`)
// ---------------------------------------------------------------------------

test("attachJitoTip appends a SystemProgram.transfer to an official Jito tip account, stays idempotent, and honors MAX_TX_BYTES", () => {
  const user = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => i + 11));
  const recipient = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => i + 45));
  const memoProgram = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

  const baseOrder: Order = {
    instructions: [
      web3.SystemProgram.transfer({
        fromPubkey: user,
        toPubkey: recipient,
        lamports: 2_500,
      }),
    ],
  };

  // Non-positive or NaN tip leaves the order unchanged
  assert.equal(attachJitoTip(web3, user, baseOrder, 0), baseOrder);
  assert.equal(attachJitoTip(web3, user, baseOrder, -100), baseOrder);
  assert.equal(attachJitoTip(web3, user, baseOrder, Number.NaN), baseOrder);

  // Positive tip appends a SystemProgram.transfer to one of the 8 official Jito tip accounts
  const tipped = attachJitoTip(web3, user, baseOrder, 1_000_000);
  assert.equal(tipped.instructions.length, 2);
  const tipIx = tipped.instructions[1];
  assert.equal(tipIx.programId.toBase58(), web3.SystemProgram.programId.toBase58());
  assert.equal(tipIx.keys[0].pubkey.toBase58(), user.toBase58());
  assert.ok(
    JITO_TIP_ACCOUNTS.includes(tipIx.keys[1].pubkey.toBase58()),
    "Tip destination must be one of the 8 official Jito tip accounts",
  );
  const view = new DataView(tipIx.data.buffer, tipIx.data.byteOffset, tipIx.data.byteLength);
  assert.equal(view.getUint32(0, true), 2, "SystemProgram instruction opcode must be Transfer (2)");
  assert.equal(view.getBigUint64(4, true), 1_000_000n);
  assert.ok(measureOrder(web3, user, tipped) <= MAX_TX_BYTES);

  // Idempotent: calling attachJitoTip again must not append a duplicate tip
  const tippedTwice = attachJitoTip(web3, user, tipped, 1_000_000);
  assert.equal(tippedTwice, tipped);
  assert.equal(tippedTwice.instructions.length, 2);

  // Near MAX_TX_BYTES with leading Blood attribution memo: drops memo so the Jito tip fits within 1,232 bytes
  const memoIx = new web3.TransactionInstruction({
    programId: memoProgram,
    keys: [],
    data: Buffer.from("blood"),
  });
  const payloadLen = 900;
  const heavyIx = new web3.TransactionInstruction({
    programId: new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => i + 90)),
    keys: [{ pubkey: user, isSigner: true, isWritable: true }],
    data: Buffer.alloc(payloadLen, 1),
  });
  // Tune payload length until [memoIx, heavyIx] fits without tip, overflows with memo+tip, and fits without memo+tip
  let tunedOrder: Order | null = null;
  for (let extra = 0; extra < 200; extra++) {
    const candidate: Order = {
      instructions: [
        memoIx,
        new web3.TransactionInstruction({
          programId: heavyIx.programId,
          keys: heavyIx.keys,
          data: Buffer.alloc(payloadLen + extra, 1),
        }),
      ],
    };
    const withBoth: Order = {
      instructions: [
        ...candidate.instructions,
        web3.SystemProgram.transfer({
          fromPubkey: user,
          toPubkey: new PublicKey(JITO_TIP_ACCOUNTS[0]),
          lamports: 1_000_000,
        }),
      ],
    };
    const withoutMemo: Order = {
      instructions: [
        candidate.instructions[1],
        web3.SystemProgram.transfer({
          fromPubkey: user,
          toPubkey: new PublicKey(JITO_TIP_ACCOUNTS[0]),
          lamports: 1_000_000,
        }),
      ],
    };
    if (
      measureOrder(web3, user, candidate) <= MAX_TX_BYTES &&
      measureOrder(web3, user, withBoth) > MAX_TX_BYTES &&
      measureOrder(web3, user, withoutMemo) <= MAX_TX_BYTES
    ) {
      tunedOrder = candidate;
      break;
    }
  }
  assert.ok(tunedOrder !== null, "Expected boundary test order near MAX_TX_BYTES");
  const fitted = attachJitoTip(web3, user, tunedOrder, 1_000_000);
  assert.ok(measureOrder(web3, user, fitted) <= MAX_TX_BYTES);
  assert.equal(
    fitted.instructions.some((ix) => ix.programId.toBase58() === memoProgram.toBase58()),
    false,
    "Optional Blood memo should be dropped when needed to fit Jito tip inside MAX_TX_BYTES",
  );
});

// ---------------------------------------------------------------------------
// 4. Static Security & Wiring Regression Guards
// ---------------------------------------------------------------------------

test("Security Guard: /api/send supports jito + dryRun, uses bundleOnly Jito Amsterdam relay, returns X-Blood-Source, and NEVER falls back to public rpc('sendTransaction') when jito is requested", () => {
  const source = readFileSync(resolve(WEB_ROOT, "src/app/api/send/route.ts"), "utf8");
  const code = stripCommentsPreserveStrings(source);

  // 1. Supports jito and dryRun flags
  assert.match(code, /\bjito\b/, "route.ts must handle the `jito` request flag");
  assert.match(code, /\bdryRun\b/, "route.ts must handle the `dryRun` pre-flight flag");

  // 2. Uses jitoSendTransaction with bundleOnly: true and Amsterdam postState relay
  assert.match(
    code,
    /import\s*\{[^}]*\bjitoSendTransaction\b[^}]*\}\s*from\s*["'][^"']*jito["']/s,
    "route.ts must import jitoSendTransaction from jito",
  );
  assert.match(
    code,
    /import\s*\{[^}]*\bpostState\b[^}]*\}\s*from\s*["'][^"']*node["']/s,
    "route.ts must import postState from node for the Amsterdam Jito relay",
  );

  const jitoCallIdx = code.indexOf("jitoSendTransaction(");
  assert.notEqual(jitoCallIdx, -1, "route.ts must call jitoSendTransaction(...)");
  const jitoCallArgs = extractBalanced(code, jitoCallIdx, "(", ")");
  assert.match(
    jitoCallArgs,
    /\bbundleOnly\s*:\s*true\b/,
    "jitoSendTransaction must enforce bundleOnly: true to guarantee private Jito inclusion",
  );
  assert.match(
    jitoCallArgs,
    /\brelay\b/,
    "jitoSendTransaction must pass the Amsterdam relay option",
  );
  assert.ok(
    code.includes("postState("),
    "route.ts must invoke postState(...) inside the Amsterdam Jito relay",
  );

  // 3. Returns X-Blood-Source supporting blood-jito and blood-quic
  assert.ok(code.includes("X-Blood-Source"), "route.ts must emit X-Blood-Source header");
  assert.ok(code.includes('"blood-jito"') || code.includes("'blood-jito'"), "route.ts must emit X-Blood-Source: blood-jito");
  assert.ok(code.includes('"blood-quic"') || code.includes("'blood-quic'"), "route.ts must emit X-Blood-Source: blood-quic");

  // 4. Pre-flight dryRun must never call legacy public rpc("simulateTransaction")
  const allRpcCalls = findDirectRpcCalls(source);
  assert.equal(
    allRpcCalls.includes("simulateTransaction"),
    false,
    'route.ts must never fall back to public rpc("simulateTransaction") for 0-RPC pre-flight dryRun',
  );

  // 5. CRITICAL MEV-LEAK GUARD: when `jito` is requested, execution must NEVER fall back to rpc("sendTransaction")
  const postIdx = code.indexOf("export async function POST");
  assert.notEqual(postIdx, -1, "route.ts must export async function POST");
  const postBody = extractBalanced(code, postIdx, "{", "}");

  const jitoBindingMatch = /\bconst\s+(\w+)\s*=\s*body\??\.jito\s*===\s*true\b/.exec(postBody);
  const jitoFlagVar = jitoBindingMatch ? jitoBindingMatch[1] : "jito";
  const jitoIfRe = new RegExp(`\\bif\\s*\\(\\s*${jitoFlagVar}\\b[^)]*\\)`);
  const jitoIfMatch = jitoIfRe.exec(postBody);
  assert.ok(jitoIfMatch, `POST handler must branch explicitly on \`if (${jitoFlagVar})\``);

  const afterCondIdx = jitoIfMatch.index + jitoIfMatch[0].length;
  const restAfterCond = postBody.slice(afterCondIdx).trimStart();

  let jitoBranchCode: string;
  let jitoBranchAlwaysReturns: boolean;
  if (restAfterCond.startsWith("{")) {
    jitoBranchCode = extractBalanced(postBody, afterCondIdx, "{", "}");
    jitoBranchAlwaysReturns = blockAlwaysReturns(jitoBranchCode);
  } else {
    const semiIdx = restAfterCond.indexOf(";");
    jitoBranchCode = semiIdx === -1 ? restAfterCond : restAfterCond.slice(0, semiIdx + 1);
    jitoBranchAlwaysReturns = /^return\b/.test(jitoBranchCode);
  }

  assert.equal(
    jitoBranchAlwaysReturns,
    true,
    `The \`if (${jitoFlagVar})\` branch MUST unconditionally return on both success and failure so a Jito transaction can never fall through to public rpc("sendTransaction")`,
  );

  const jitoDirectRpcCalls = findDirectRpcCalls(jitoBranchCode);
  assert.equal(
    jitoDirectRpcCalls.includes("sendTransaction"),
    false,
    `The \`if (${jitoFlagVar})\` branch must NEVER invoke public rpc("sendTransaction")`,
  );
  assert.equal(
    jitoBranchCode.includes("giveToNode("),
    false,
    `The \`if (${jitoFlagVar})\` branch must NEVER leak Jito transactions to public QUIC giveToNode()`,
  );

  // Verify any public rpc("sendTransaction") in POST appears strictly after the unconditionally-returning Jito guard
  const publicSendIdx = postBody.search(/\brpc\s*(?:<[^>]*>)?\s*\(\s*["'`]sendTransaction["'`]/);
  if (publicSendIdx !== -1) {
    assert.ok(
      jitoIfMatch.index < publicSendIdx,
      `Public rpc("sendTransaction") must only be reachable after the unconditionally-returning \`if (${jitoFlagVar})\` guard`,
    );
  }
});

test("Wiring Guard: carry.ts extends SwapOptions, attaches bounded Jito tip transfer to pickJitoTipAccount(), and sends jito + dryRun to /api/send", () => {
  const source = readFileSync(resolve(WEB_ROOT, "src/lib/carry.ts"), "utf8");
  const code = stripCommentsPreserveStrings(source);

  // 1. SwapOptions contract
  const optsIdx = code.indexOf("export interface SwapOptions");
  assert.notEqual(optsIdx, -1, "carry.ts must export interface SwapOptions");
  const optsBody = extractBalanced(code, optsIdx, "{", "}");
  assert.match(optsBody, /\bmevShield\s*\?\s*:\s*boolean\b/, "SwapOptions must accept mevShield?: boolean");
  assert.match(optsBody, /\bjitoTipLamports\s*\?\s*:\s*number\b/, "SwapOptions must accept jitoTipLamports?: number");
  assert.match(optsBody, /\bdryRun\s*\?\s*:\s*boolean\b/, "SwapOptions must accept dryRun?: boolean");

  // 2. Jito tip SystemProgram.transfer to pickJitoTipAccount() bounded by MAX_TX_BYTES
  assert.ok(
    code.includes("pickJitoTipAccount("),
    "carry.ts must select a Jito tip destination via pickJitoTipAccount()",
  );
  assert.match(
    code,
    /SystemProgram\.transfer\s*\(/,
    "carry.ts must construct the Jito tip with SystemProgram.transfer(...)",
  );
  assert.ok(
    code.includes("MAX_TX_BYTES"),
    "carry.ts must bound Jito tip attachment by MAX_TX_BYTES",
  );
  assert.match(
    code,
    /measureOrder\s*\([^)]*\)[\s\S]{0,40}MAX_TX_BYTES/,
    "carry.ts must verify transaction packet size with measureOrder(...) <= MAX_TX_BYTES",
  );

  // 3. Forwards jito and dryRun flags to /api/send
  const sendIdx = code.indexOf('"/api/send"');
  const sendSingleIdx = sendIdx !== -1 ? sendIdx : code.indexOf("'/api/send'");
  assert.notEqual(sendSingleIdx, -1, "carry.ts must POST signed transactions to /api/send");
  const sendCallStart = code.lastIndexOf("ask", sendSingleIdx);
  assert.notEqual(sendCallStart, -1, "Expected ask<Given>('/api/send', ...) call");
  const sendCallArgs = extractBalanced(code, sendCallStart, "(", ")");
  assert.match(sendCallArgs, /\bjito\b/, "carry.ts /api/send payload must include `jito` flag");
  assert.match(sendCallArgs, /\bdryRun\b/, "carry.ts /api/send payload must include `dryRun` flag");
});

test("Wiring Guard: SwapCard.tsx, TradeBox.tsx, and QuickBuy.tsx all wire MEV Shield options cleanly into doSwap", () => {
  const targets = [
    "src/components/trade/SwapCard.tsx",
    "src/components/market/TradeBox.tsx",
    "src/components/screener/QuickBuy.tsx",
  ] as const;

  for (const relPath of targets) {
    const source = readFileSync(resolve(WEB_ROOT, relPath), "utf8");
    const code = stripCommentsPreserveStrings(source);

    assert.match(
      code,
      /\buseMevShield\b/,
      `${relPath} must integrate useMevShield for reactive MEV Shield UI and state`,
    );

    const doSwapIdx = code.indexOf("doSwap(");
    assert.notEqual(doSwapIdx, -1, `${relPath} must call doSwap(...)`);
    const doSwapArgs = extractBalanced(code, doSwapIdx, "(", ")");

    // Allow either inline SwapOptions object or an options object built right above doSwap(...)
    const hasInlineAll =
      /\bmevShield\b/.test(doSwapArgs) &&
      /\bjitoTipLamports\b/.test(doSwapArgs) &&
      /\bdryRun\b/.test(doSwapArgs);

    if (!hasInlineAll) {
      const windowStart = Math.max(0, doSwapIdx - 800);
      const localContext = code.slice(windowStart, doSwapIdx + doSwapArgs.length);
      assert.match(localContext, /\bmevShield\b/, `${relPath} must wire mevShield into doSwap`);
      assert.match(localContext, /\bjitoTipLamports\b/, `${relPath} must wire jitoTipLamports into doSwap`);
      assert.match(localContext, /\bdryRun\b/, `${relPath} must wire dryRun into doSwap`);
    } else {
      assert.match(doSwapArgs, /\bmevShield\b/, `${relPath} doSwap call must pass mevShield`);
      assert.match(doSwapArgs, /\bjitoTipLamports\b/, `${relPath} doSwap call must pass jitoTipLamports`);
      assert.match(doSwapArgs, /\bdryRun\b/, `${relPath} doSwap call must pass dryRun`);
    }
  }
});
