// Compiles Blood Prop-AMM (`propamm.main`) -> LLVM IR -> stripped runtime -> selective `-O3` on hot
// entrypoints -> Solana LLVM v1.57 (`clang --target=sbf-solana-solana -mcpu=v3` + `ld.lld`) -> `propamm.so`.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const NAME = "propamm";
// The version that package.blood pins, and that `blood` takes for this folder.
const BLOOD = /^\s*toolchain: "([\d.]+)"/m.exec(readFileSync("package.blood", "utf8"))?.[1];
const SYSCALLS = [
  "abort",
  "sol_invoke_signed_c",
  "sol_try_find_program_address",
  "sol_get_clock_sysvar",
];
const OUT = process.env.OUT ?? "build";
const SOLANA = process.env.SOLANA_LLVM_BIN ?? join(homedir(), ".cache/solana/v1.57/platform-tools/llvm/bin");
const LLVM = process.env.LLVM_BIN ?? "/usr/bin";

// Selective optimization: `entrypoint` (inlining `update_quote_fast`) compiles at full -O3 for
// sub-80 CU quote updates; all secondary helpers keep `minsize optsize` so the ELF stays ~5-6 KB.
const HOT_PATTERNS = [/^entrypoint$/, /update_quote_fast/];

const LINKER_SCRIPT = `/* sBPF v3 linker script matching Solana platform-tools layout. */
SECTIONS
{
  .rodata 0x000000000 : SUBALIGN(8) {
    BYTE(0);
    *(.rodata*)
    *(.data.rel.ro*)
    . = ALIGN(8);
  } :rodata
  .text 0x100000000 : {
    *(.text*)
  } :text
  /DISCARD/ : {
    *(.comment*)
    *(.eh_frame*)
    *(*hash*)
    *(.bss*)
    *(.data*)
    *(.rel.dyn*)
    *(.dynamic)
    *(.dynsym)
    *(.dynstr)
  }
}

PHDRS
{
  rodata PT_LOAD FLAGS(4);
  text PT_LOAD FLAGS(1);
  other PT_NULL FLAGS(0);
}
`;

function run(tool, ...args) {
  try {
    return execFileSync(tool, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 });
  } catch (error) {
    return stop(`${tool} ${args.join(" ")}\n${error.stdout ?? ""}${error.stderr ?? error}`);
  }
}

function stop(why) {
  console.error(`build stopped: ${why}`);
  process.exit(1);
}

/** Solana numbers its syscalls with the 32-bit Murmur3 hash of their C names. */
function murmur3(name) {
  const bytes = Buffer.from(name);
  const rotate = (x, by) => (x << by) | (x >>> (32 - by));
  const mix = (k) => Math.imul(rotate(Math.imul(k, 0xcc9e2d51), 15), 0x1b873593);
  let hash = 0;
  const whole = bytes.length & ~3;
  for (let i = 0; i < whole; i += 4) hash = (Math.imul(rotate(hash ^ mix(bytes.readInt32LE(i)), 13), 5) + 0xe6546b64) | 0;
  let tail = 0;
  for (let i = bytes.length - 1; i >= whole; i--) tail = (tail << 8) | bytes[i];
  hash ^= mix(tail) ^ bytes.length;
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return (hash ^ (hash >>> 16)) >>> 0;
}
if (murmur3("abort") !== 0xb6fc1a11 || murmur3("sol_memcpy_") !== 0x717cc4a3) {
  stop("syscall Murmur3 hash self-check failed");
}

/** Retargets Blood's Linux LLVM IR for single-threaded Solana sBPF v3 with selective -O3 vs -Oz. */
function retarget(code) {
  code = code.replace(/^@llvm\.global_ctors.*\n/gm, "").replace(/^target (triple|datalayout).*\n/gm, "");
  code = `target datalayout = "e-m:e-p:64:64-i64:64-n32:64-S128"\n${code}`;
  code = code.replace(/"(target-cpu|target-features|tune-cpu|probe-stack|stack-probe-size|frame-pointer)"="[^"]*"/g, "");
  // Zero padding bytes between functions fail Solana's sBPF verifier.
  code = code.replace(/^(define .*\)[^)\n]*?) align \d+([^)\n]*\{)$/gm, "$1$2");
  code = code.replace(/thread_local(\([a-z]+\))? /g, "");
  code = code.replace(/call [\w() ]*?ptr @llvm\.threadlocal\.address\.p0\(ptr [^@]*(@[\w.$"]+)\)/g, "getelementptr i8, ptr $1, i64 0");
  code = code.replace(/^declare .*@llvm\.threadlocal.*\n/gm, "");
  code = code.replace(/^@__blood_rt_tls = .*/gm, "@__blood_rt_tls = internal constant [64 x i64] zeroinitializer");
  code = code.replace(/^@(__blood_arena_wm|__blood_arena_base) = external .*global (i64|ptr).*/gm, "@$1 = internal constant $2 zeroinitializer");
  code = code.replace(/\b(store|load) volatile ([^\n]*ptr %cs_save\b)/g, "$1 $2");

  // Always inline tiny FFI ptr helpers and all zero-sized linear witness helpers so they erase to 0 CU.
  code = code.replace(/^(define [^\n]*@"?blood\$std\.ffi\.[^\n]*\)[^)\n]*?)( #\d+)/gm, "$1 alwaysinline$2");
  code = code.replace(/^(define [^\n]*@"?blood\$propamm\.linear\.[^\n]*\)[^)\n]*?)( #\d+)/gm, "$1 alwaysinline$2");

  // Solana's sBPF VM enforces strict virtual memory bounds on every load/store (address 0 is unmapped
  // and immediately traps with AccessViolation), making Blood's host-side software null check redundant.
  code = code.replace(
    /^define [^\n]*@"?blood\$std\.ffi\.ffi_ptr_nonnull[^\n]*\{[\s\S]*?^\}/gm,
    (fn) => `${fn.slice(0, fn.indexOf("{") + 1)}\n  ret i8 0\n}`,
  );

  // Selective optimization: attach `minsize optsize` to non-hot functions while letting hot
  // entrypoints (`entrypoint`, `update_quote_fast`, `swap_ix`, `quote_*`, `mul_wide`) run full -O3.
  code = code.replace(/^(define [^\n]*@("[^"]+"|[\w.$]+)[^\n]*\))([^)\n]*)( \{)$/gm, (line, head, fnName, attrs, brace) => {
    const cleanName = fnName.replace(/^"|"$/g, "");
    const isHot = HOT_PATTERNS.some((rx) => rx.test(cleanName));
    if (!isHot && !/\bminsize\b/.test(attrs)) {
      return `${head} minsize optsize${attrs}${brace}`;
    }
    return line;
  });

  const define = (names, body) => {
    const hook = new RegExp(String.raw`^declare [^\n@]*void (@__blood_(?:${names})\w*)\((.*?)\)[^)\n]*$`, "gm");
    code = code.replace(hook, (_, name, takes) => `define internal void ${name}(${takes}) {\n${body}\n}`);
  };
  define("trap", "  call void @abort()\n  unreachable");
  define("blame|export_enter|export_leave|arena_restore|arena_foreign_exit", "  ret void");
  return `${code}\ndeclare void @abort() noreturn\n`;
}

const bloodVer = run("blood", "--version").trim();
if (!bloodVer.split(/\s+/).includes(BLOOD)) {
  stop(`Blood ${BLOOD} is required. Found: ${bloodVer}`);
}

mkdirSync(OUT, { recursive: true });
const at = (name) => join(OUT, name);
rmSync(at("ir"), { recursive: true, force: true });

run("blood", "build", `${NAME}.main`, "--target", "linux-arm64", "--emit", "ir", "-o", at("ir"));
const pieces = readdirSync(at("ir"))
  .filter((f) => f.endsWith(".ll") && !f.endsWith("-rt.ll"))
  .sort()
  .map((f) => at(`ir/${f}`));
run(join(LLVM, "llvm-link"), "-S", ...pieces, "-o", at("linked.ll"));
writeFileSync(at("solana.ll"), retarget(readFileSync(at("linked.ll"), "utf8")));
run(
  join(LLVM, "opt"),
  "-S",
  "-passes=internalize,globaldce",
  "-internalize-public-api-list=entrypoint",
  at("solana.ll"),
  "-o",
  at("small.ll"),
);

for (const body of readFileSync(at("small.ll"), "utf8").match(/^define .*?^}/gms) ?? []) {
  const name = body.match(/@("[^"]+"|[\w.$]+)/)[1];
  if (/@__blood_(rt_tls|arena_wm|arena_base)\b/.test(body) && name !== "entrypoint") {
    stop(`${name} references thread-local or arena runtime state`);
  }
}

// Compile with Solana LLVM v1.57 at -O3 (cold functions retain minsize/optsize attributes).
const solana = (...args) =>
  run(join(SOLANA, "clang"), "--target=sbf-solana-solana", "-mcpu=v3", "-O3", "-fPIC", "-w", "-x", "ir", ...args);

const [ll, object, program, ldScript] = [`${NAME}.ll`, `${NAME}.o`, `${NAME}.so`, "program.ld"].map(at);
solana("-S", "-emit-llvm", at("small.ll"), "-o", ll);

let code = readFileSync(ll, "utf8");
if (!/^define .*@entrypoint\(/m.test(code)) stop("missing entrypoint symbol");
if (/^@\S+ = .*\bglobal\b/m.test(code)) stop("Solana programs cannot hold mutable globals");
if (/ asm |llvm\.aarch64/.test(code)) stop("found target-specific Arm64 IR");

for (const name of SYSCALLS) {
  code = code.replace(new RegExp(String.raw`(call [^\n@]*)@${name}\(`, "g"), `$1inttoptr (i64 ${murmur3(name)} to ptr)(`);
}
writeFileSync(ll, code);

solana("-c", ll, "-o", object);
const undefs = run(join(SOLANA, "llvm-readelf"), "--syms", "--wide", object).match(/ UND \S+/g) ?? [];
if (undefs.length) stop(`unresolved symbols for Solana: ${undefs.map((s) => s.slice(5)).join(", ")}`);

writeFileSync(ldScript, LINKER_SCRIPT);
run(
  join(SOLANA, "ld.lld"),
  "--threads=1",
  "-z",
  "notext",
  "-shared",
  "--Bdynamic",
  "-s",
  ldScript,
  "--entry",
  "entrypoint",
  "-o",
  program,
  object,
);

const elfBytes = statSync(program).size;
const sha256 = createHash("sha256").update(readFileSync(program)).digest("hex");
console.log(`${program}: ${elfBytes.toLocaleString("en-US")} bytes (sha256: ${sha256})`);
