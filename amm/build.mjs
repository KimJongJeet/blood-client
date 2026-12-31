// Turns the Blood package in the current folder into a Solana program. Runs on Linux: see amm.sh.
//
// Blood cannot build for Solana. It can print the LLVM code it makes for 64-bit Linux, though, and Solana's own LLVM
// can finish from there once Blood's host runtime (threads, crash reports) is taken out. The way was found by
// github.com/arihantbansal/blood-token (MIT). Whatever this script does not expect stops the build.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const NAME = "plasmamm";
// The version that package.blood pins, and that `blood` takes for this folder.
const BLOOD = /^\s*toolchain: "([\d.]+)"/m.exec(readFileSync("package.blood", "utf8"))?.[1];
const SYSCALLS = ["abort", "sol_invoke_signed_c", "sol_try_find_program_address"];
const OUT = process.env.OUT ?? "build";
const SOLANA = process.env.SOLANA_LLVM_BIN ?? join(homedir(), ".cache/solana/v1.57/platform-tools/llvm/bin");
const LLVM = process.env.LLVM_BIN ?? "/usr/bin";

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

/** Solana numbers its system calls with the 32-bit Murmur3 hash of their names. */
function number(name) {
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
if (number("abort") !== 0xb6fc1a11 || number("sol_memcpy_") !== 0x717cc4a3) stop("the hash of system calls is wrong");

/** Blood's code for Linux, made ready for Solana's VM: one thread, nothing to restore, a trap is an abort. */
function retarget(code) {
  code = code.replace(/^@llvm\.global_ctors.*\n/gm, "").replace(/^target (triple|datalayout).*\n/gm, "");
  code = `target datalayout = "e-m:e-p:64:64-i64:64-n32:64-S128"\n${code}`;
  code = code.replace(/"(target-cpu|target-features|tune-cpu|probe-stack|stack-probe-size|frame-pointer)"="[^"]*"/g, "");
  // Zero bytes between functions are an unknown instruction to Solana's verifier.
  code = code.replace(/^(define .*\)[^)\n]*?) align \d+([^)\n]*\{)$/gm, "$1$2");
  code = code.replace(/thread_local(\([a-z]+\))? /g, "");
  code = code.replace(/call [\w() ]*?ptr @llvm\.threadlocal\.address\.p0\(ptr [^@]*(@[\w.$"]+)\)/g, "getelementptr i8, ptr $1, i64 0");
  code = code.replace(/^declare .*@llvm\.threadlocal.*\n/gm, "");
  code = code.replace(/^@__blood_rt_tls = .*/gm, "@__blood_rt_tls = internal constant [64 x i64] zeroinitializer");
  code = code.replace(/^@(__blood_arena_wm|__blood_arena_base) = external .*global (i64|ptr).*/gm, "@$1 = internal constant $2 zeroinitializer");
  code = code.replace(/\b(store|load) volatile ([^\n]*ptr %cs_save\b)/g, "$1 $2");
  // Rent is paid for every byte, and a swap is far below what a transaction may compute: small beats fast.
  code = code.replace(/^(attributes #\d+ = \{)/gm, "$1 minsize optsize");
  // One load or one store each: a call would be longer than what it calls.
  code = code.replace(/^(define [^\n]*@"?blood\$std\.ffi\.[^\n]*\)[^)\n]*?)( #\d+)/gm, "$1 alwaysinline$2");
  const define = (names, body) => {
    const hook = new RegExp(String.raw`^declare [^\n@]*void (@__blood_(?:${names})\w*)\((.*?)\)[^)\n]*$`, "gm");
    code = code.replace(hook, (_, name, takes) => `define internal void ${name}(${takes}) {\n${body}\n}`);
  };
  define("trap", "  call void @abort()\n  unreachable");
  define("blame|export_enter|export_leave|arena_restore|arena_foreign_exit", "  ret void");
  return `${code}\ndeclare void @abort() noreturn\n`;
}

const said = run("blood", "--version").trim();
if (!said.split(/\s+/).includes(BLOOD)) stop(`Blood ${BLOOD} is needed, because its output is patched by hand. Found: ${said}`);

mkdirSync(OUT, { recursive: true });
const at = (name) => join(OUT, name);
rmSync(at("ir"), { recursive: true, force: true });
run("blood", "build", `${NAME}.main`, "--target", "linux-arm64", "--emit", "ir", "-o", at("ir"));
const pieces = readdirSync(at("ir")).filter((f) => f.endsWith(".ll") && !f.endsWith("-rt.ll")).sort().map((f) => at(`ir/${f}`));
run(join(LLVM, "llvm-link"), "-S", ...pieces, "-o", at("linked.ll"));
writeFileSync(at("solana.ll"), retarget(readFileSync(at("linked.ll"), "utf8")));
run(join(LLVM, "opt"), "-S", "-passes=internalize,globaldce", "-internalize-public-api-list=entrypoint", at("solana.ll"), "-o", at("small.ll"));
for (const body of readFileSync(at("small.ll"), "utf8").match(/^define .*?^}/gms) ?? []) {
  const name = body.match(/@("[^"]+"|[\w.$]+)/)[1];
  if (/@__blood_(rt_tls|arena_wm|arena_base)\b/.test(body) && name !== "entrypoint") stop(`${name} uses the state of a thread or an arena`);
}

// Version 3 is the only one mainnet takes for a new program.
const solana = (...args) => run(join(SOLANA, "clang"), "--target=sbf-solana-solana", "-mcpu=v3", "-Oz", "-fPIC", "-w", "-x", "ir", ...args);
const [ll, object, program] = [`${NAME}.ll`, `${NAME}.o`, `${NAME}.so`].map(at);
solana("-S", "-emit-llvm", at("small.ll"), "-o", ll);
let code = readFileSync(ll, "utf8");
if (!/^define .*@entrypoint\(/m.test(code)) stop("there is no entrypoint");
if (/^@\S+ = .*\bglobal\b/m.test(code)) stop("a Solana program cannot have globals it writes to");
if (/ asm |llvm\.aarch64/.test(code)) stop("a function is written for Arm only");
// A system call is a number in the instruction, so there is no name to look up later.
for (const name of SYSCALLS) code = code.replace(new RegExp(String.raw`(call [^\n@]*)@${name}\(`, "g"), `$1inttoptr (i64 ${number(name)} to ptr)(`);
writeFileSync(ll, code);
solana("-c", ll, "-o", object);
const lost = run(join(SOLANA, "llvm-readelf"), "--syms", "--wide", object).match(/ UND \S+/g) ?? [];
if (lost.length) stop(`Solana has no ${lost.map((s) => s.slice(5)).join(", ")}`);
run(join(SOLANA, "ld.lld"), "--threads=1", "-z", "notext", "-shared", "--Bdynamic", "-s", "program.ld", "--entry", "entrypoint", "-o", program, object);
console.log(`${program}: ${statSync(program).size.toLocaleString("en")} bytes`);
