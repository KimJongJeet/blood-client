import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import * as nodeModule from "node:module";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spoiled, VIALS } from "../src/components/studio/vials.ts";
import { type Ask, brew, lineOf, plainly, written } from "../src/lib/brew.ts";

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

const { AWAY, GET: studioGet, POST: studioPost, resolveStudioEndpoint, validateStudioSource } = await import("../src/app/api/studio/[action]/route.ts");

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

// The vials

test("a black vial is the good one with its fault in it, and nothing else", () => {
  assert.equal(new Set(VIALS.map((v) => v.name)).size, VIALS.length);
  for (const vial of VIALS) {
    assert.match(vial.source, /@export\("entrypoint"\)/, vial.name);
    assert.match(vial.inputs.state, /^([0-9a-f]{2}){64}$/, vial.name);
    assert.match(vial.inputs.data, /^([0-9a-f]{2})*$/, vial.name);
    for (const program of [vial.source, spoiled(vial)]) {
      assert.equal(validateStudioSource(program).ok, true, `${vial.name}: it is for the compiler to refuse it, not for the site`);
      assert.ok(program.split("\n").every((line) => line.length <= 57), `${vial.name} fits into the editor`);
    }
    if (!vial.black) continue;
    const { good, bad } = vial.black;
    assert.equal(vial.source.split(good).length, 2, `${vial.name}: the good lines stand in it once`);
    assert.notEqual(spoiled(vial), vial.source, vial.name);
    assert.equal(spoiled(vial).replace(bad, () => good), vial.source, vial.name);
  }
  assert.ok(VIALS.filter((v) => v.black).length >= 5);
});

// One run

const GOOD = { ok: true, diagnostics: [] };
const MADE = { ok: true, so_base64: "f0VMRg==", elf_size_bytes: 632, llvm_ir: "define i64 @entrypoint", annotated_disassembly: "\n120: r0 = 0x0\n" };
const RAN = { ok: true, compute_units: 12, logs: ["Program X invoke [1]", "Program X success"], account_delta: [] };

/** Answers each step with what is given for it and writes down what was asked. */
function studio(answers: Partial<Record<"check" | "compile" | "run", { status?: number; data: Record<string, unknown> }>>) {
  const asked: { action: string; body: Record<string, string> }[] = [];
  const told: string[] = [];
  const ask: Ask = async (action, body) => {
    asked.push({ action, body });
    const answer = answers[action];
    assert.ok(answer, `${action} must not be asked`);
    return { status: answer.status ?? 200, data: answer.data };
  };
  return { asked, told, go: (source: string) => brew(source, { state: "00", data: "0102" }, ask, (step, turn) => told.push(`${step} ${turn}`)) };
}

test("a run checks, compiles and runs, and what runs is what was just compiled", async () => {
  const { asked, told, go } = studio({ check: { data: GOOD }, compile: { data: MADE }, run: { data: RAN } });
  const result = await go("namespace studio");
  assert.deepEqual(asked.map((a) => a.action), ["check", "compile", "run"]);
  assert.deepEqual(asked[2].body, { source: "namespace studio", so_base64: MADE.so_base64, state_before_hex: "00", ix_data_hex: "0102" });
  assert.deepEqual(told, ["0 works", "0 done", "1 works", "1 done", "2 works", "2 done"]);
  assert.deepEqual(result, { built: { bytes: 632, ir: MADE.llvm_ir, asm: "120: r0 = 0x0", so: MADE.so_base64 }, units: 12, logs: RAN.logs, trouble: undefined });
});

test("a refused program stops at its step, with its line and the reason", async () => {
  const message = "linear value `receipt` must be consumed before scope exit; a `linear` value must be consumed exactly once at main.blood:51:19 (expr 19)";
  const { asked, told, go } = studio({ check: { data: { ok: false, diagnostics: [{ line: 51, message, raw: `[access] rejected ${message}` }] } } });
  assert.deepEqual(await go("x"), { logs: [], trouble: undefined, refusal: { step: 0, line: 51, says: "`receipt` is never handed back.", raw: `[access] rejected ${message}` } });
  assert.deepEqual(asked.map((a) => a.action), ["check"]);
  assert.deepEqual(told, ["0 works", "0 refused"]);

  const late = studio({ check: { data: GOOD }, compile: { data: { ok: false, diagnostics: [], error: "the linker gave up" } } });
  const second = await late.go("x");
  assert.deepEqual(late.told, ["0 works", "0 done", "1 works", "1 refused"]);
  assert.equal(second.built, undefined);
  assert.equal(second.refusal?.says, "The linker gave up.");
});

test("a program that gives back an error has run, and is not called a success", async () => {
  const { told, go } = studio({ check: { data: GOOD }, compile: { data: MADE }, run: { data: { ...RAN, ok: false, return_code: 4, outcome: "ProgramError(4)" } } });
  const result = await go("x");
  assert.equal(told.at(-1), "2 refused");
  assert.equal(result.units, 12);
  assert.deepEqual(result.refusal, { step: 2, line: null, says: "It ran and gave back 4.", raw: "ProgramError(4)" });
});

test("a busy or absent compiler is said in a few words, and nothing looks like a run", async () => {
  for (const [status, data, words] of [
    [429, { code: "studio_busy" }, "Others are building. Try again."],
    [429, { code: "rate_limited" }, "Others are building. Try again."],
    [503, { code: "compiler_away" }, "It cannot build right now."],
    [503, { code: "SANDBOX_UNAVAILABLE" }, "It cannot build right now."],
    [400, { ok: false, code: "sandbox_timeout", error: "A step of the build took longer than 20 seconds and was stopped." }, "That took too long."],
    [400, { ok: false, code: "output_limit_exceeded" }, "That is too much to build here."],
    [400, { ok: false, code: "sandbox_io" }, "It cannot build right now."],
  ] as const) {
    const { told, go } = studio({ check: { data: GOOD }, compile: { status, data } });
    assert.deepEqual(await go("x"), { logs: [], trouble: words });
    assert.deepEqual(told, ["0 works", "0 done", "1 works", "1 idle"]);
  }
});

test("the compiler's messages are said plainly and find their line", () => {
  assert.equal(plainly("this call needs `std.sys.Clock`, which the enclosing definition does not hold \u2014 write `needs { std.sys.Clock }` on it"), "This needs `std.sys.Clock`, which nobody gave it.");
  assert.equal(plainly("priv struct literal is sealed to its own package and namespace: call a function from there that does this (studio.open) at main.blood:10:17 (expr 3)"), "Only its own namespace can make this.");
  assert.equal(plainly("the arguments here always break a `requires` of the function called: pass values that meet it, or correct the rule (studio.entrypoint) at main.blood:33:19 (expr 52)"), "These values always break its `requires` rule.");
  assert.equal(plainly("cannot provide `std.sys.Clock.Live`: package does not declare capability `.Clock` (studio:studio.accrue_yield) at main.blood:30:19 (expr 1)"), "Cannot provide `std.sys.Clock.Live`: package does not declare capability `.Clock`.");
  assert.equal(lineOf("namespace studio\nuse std.sys.Net", "host `std.sys.Net` network access is forbidden in Blood Studio"), 2);
  assert.equal(lineOf("namespace studio", "no word is named"), null);
});

test("what a program wrote has the names of the program, as long as there is no doubt about them", () => {
  const logs = ["Program X invoke [1]", "Program log: 0x3b9aca00, 0x9, 0x0, 0x0, 0x0", "Program X success"];
  const service = 'priv extern service Solana {\n    fn log_64(\n        a: u64, b: u64, c: u64, d: u64, e: u64\n    ) = "sol_log_64_"\n}\n';
  assert.deepEqual(written(`${service}Solana.log_64(paid_out, left, 0, 0, 0)`, logs), [["paid out", "1,000,000,000"], ["left", "9"]]);
  const bare = [["", "1,000,000,000  9  0  0  0"]];
  assert.deepEqual(written(`${service}Solana.log_64(a, b, 0, 0, 0) Solana.log_64(c, d, 0, 0, 0)`, logs), bare);
  assert.deepEqual(written(service, logs), bare);
  assert.deepEqual(written(service, ["Program log: hello", "Program X success"]), [["", "hello"]]);
});

// The way to the compiler

const post = (action: string, body: unknown) =>
  studioPost(new Request(`http://localhost/api/studio/${action}`, { method: "POST", headers: { "content-type": "application/json", "x-real-ip": "203.0.113.7" }, body: JSON.stringify(body) }), { params: Promise.resolve({ action }) });
const health = () => studioGet(new Request("http://localhost/api/studio/health"), { params: Promise.resolve({ action: "health" }) });

test("the route refuses what may not reach the compiler", async () => {
  assert.equal(validateStudioSource("").code, "empty_source");
  assert.equal(validateStudioSource("x".repeat(32 * 1024 + 1)).status, 413);
  for (const word of ["allow_ffi", "allow_callbacks", "std.os.Libc", "std.sys.Process", "std.sys.Net", "std.rt.panic", "@c_fn"]) assert.equal(validateStudioSource(`namespace studio\n// ${word}`).ok, false, word);
  assert.equal((await post("compile", { source: "namespace studio\nallow_ffi" })).status, 400);
  assert.equal((await post("run", { source: "namespace studio\nallow_ffi", so_base64: "f0VMRg==" })).status, 400);
  assert.equal((await post("deploy", { source: "namespace studio" })).status, 404);
  for (let n = 0; n < 500; n++) assert.equal((await post("compile", { source: "" })).status, 400, "nobody clicks so often that he is sent away");
  assert.equal(resolveStudioEndpoint("https://studio.bloodclient.app/", "compile"), "https://studio.bloodclient.app/compile");
  assert.equal(resolveStudioEndpoint("https://rpc.bloodclient.app/studio-api/", "health"), "https://rpc.bloodclient.app/studio-api/health");
});

test("without the compiler no program has a result, not even one from the shelf", async () => {
  const before = process.env.STUDIO_COMPILER_URL;
  try {
    // Not set at all, and an address where nobody answers.
    for (const url of [undefined, "http://127.0.0.1:9"]) {
      if (url) process.env.STUDIO_COMPILER_URL = url;
      else delete process.env.STUDIO_COMPILER_URL;
      const answers = [await health()];
      for (const action of ["check", "compile", "run"]) answers.push(await post(action, { source: VIALS[0].source }));
      for (const answer of answers) {
        assert.equal(answer.status, 503);
        assert.deepEqual(await answer.json(), { ok: false, code: "compiler_away", error: AWAY, compilerConnected: false, sandboxed: false, mode: "away" });
      }
    }
  } finally {
    if (before === undefined) delete process.env.STUDIO_COMPILER_URL;
    else process.env.STUDIO_COMPILER_URL = before;
  }
});

test("what the compiler answers goes through as it is, and a missing sandbox is never passed over", async () => {
  const before = process.env.STUDIO_COMPILER_URL;
  const say: Record<string, [number, unknown]> = {
    "/studio-api/health": [200, { ok: true, bwrap_available: true, bwrap_enabled: true, sandboxed: true, mode: "live_sandboxed" }],
    "/studio-api/compile": [200, { ok: true, cache_hit: false, sandboxed: true, elf_size_bytes: 632 }],
    "/studio-api/check": [503, { ok: false, code: "SANDBOX_UNAVAILABLE", error: "bubblewrap is required" }],
    "/studio-api/run": [429, { ok: false, code: "studio_busy", error: "busy" }],
  };
  const asked: unknown[] = [];
  const server = createServer((request, response) => {
    asked.push(request.headers["x-studio-visitor"]);
    const [status, body] = say[request.url ?? ""] ?? [404, {}];
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    process.env.STUDIO_COMPILER_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/studio-api`;
    const source = VIALS[0].source;

    const alive = await (await health()).json();
    assert.deepEqual([alive.mode, alive.sandboxed, alive.compilerConnected], ["live_sandboxed", true, true]);

    const compiled = await post("compile", { source });
    assert.equal(compiled.status, 200);
    assert.deepEqual(await compiled.json(), { ok: true, cache_hit: false, sandboxed: true, elf_size_bytes: 632, mode: "live_sandboxed", compilerConnected: true });

    const denied = await post("check", { source });
    assert.equal(denied.status, 503);
    const { code, sandboxed, mode } = await denied.json();
    assert.deepEqual([code, sandboxed, mode], ["SANDBOX_UNAVAILABLE", false, "sandbox_unavailable"]);

    const busy = await post("run", { source });
    assert.equal(busy.status, 429);
    assert.equal((await busy.json()).code, "studio_busy");

    assert.deepEqual(asked, [undefined, ...Array(3).fill("203.0.113.7")], "the compiler hears for whom each program is, so nobody waits for the others");
  } finally {
    if (before === undefined) delete process.env.STUDIO_COMPILER_URL;
    else process.env.STUDIO_COMPILER_URL = before;
    await new Promise<void>((done) => server.close(() => done()));
  }
});

test("the studio names no host of ours, holds no emoji and claims nothing about others", () => {
  for (const rel of ["src/app/studio/page.tsx", "src/components/studio/StudioClient.tsx", "src/components/studio/Editor.tsx", "src/components/studio/vials.ts", "src/lib/brew.ts", "src/app/api/studio/[action]/route.ts", "../studio/src/presets.rs"]) {
    const source = readWebFile(rel);
    assert.doesNotMatch(source, EMOJI_RE, rel);
    assert.doesNotMatch(source, PRIVATE_HOST_RE, rel);
    assert.deepEqual(findLeakedIpv4(source), [], rel);
    assert.doesNotMatch(source, /26\.5x|Anchor|Pinocchio|cuBenchmark|anchorSizeBytes|faster than|smaller than|leaner than/i, rel);
  }
});
