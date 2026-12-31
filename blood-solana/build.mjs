#!/usr/bin/env node
// Standalone Blood 0.0.28 -> LLVM IR -> Solana LLVM v1.57 -> sBPF v3 ELF compiler for `blood-solana`.
//
// Works directly inside Linux/WSL, or transparently delegates into WSL when invoked from Windows.
// Reuses the proven zero-bloat LLVM IR retargeting pipeline from `amm/build.mjs`.
//
// Usage:
//   node blood-solana/build.mjs [--dir <pkgDir>] [--entry <ns.main>] [--name <outName>] [--out <outDir>] [--json]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
// The version that the SDK pins in its own manifest. A program that is built with the SDK (--dir) has to pin the same one.
const BLOOD_VERSION = /^\s*toolchain: "([\d.]+)"/m.exec(readFileSync(join(HERE, "package.blood"), "utf8"))?.[1];
const SYSCALLS = [
  "abort",
  "sol_invoke_signed_c",
  "sol_try_find_program_address",
  "sol_get_clock_sysvar",
];

function winToWsl(p) {
  const abs = resolve(p).replace(/\\/g, "/");
  const m = /^([A-Za-z]):\/(.*)$/.exec(abs);
  return m ? `/mnt/${m[1].toLowerCase()}/${m[2]}` : abs;
}

if (process.platform === "win32") {
  const scriptWsl = winToWsl(fileURLToPath(import.meta.url));
  const rawArgs = process.argv.slice(2);
  const translated = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if ((a === "--dir" || a === "--out") && i + 1 < rawArgs.length) {
      translated.push(a, winToWsl(rawArgs[++i]));
    } else {
      translated.push(a);
    }
  }
  const cmd = [
    'export PATH="$HOME/.blood/bin:$HOME/.local/node/bin:$PATH"',
    `node ${JSON.stringify(scriptWsl)} ${translated.map((x) => JSON.stringify(x)).join(" ")}`,
  ].join("; ");
  try {
    const out = execFileSync("wsl", ["-e", "bash", "-lc", cmd], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 1 << 28,
    });
    process.stdout.write(out);
    process.exit(0);
  } catch (err) {
    if (err.stdout) process.stdout.write(err.stdout);
    if (err.stderr) process.stderr.write(err.stderr);
    process.exit(err.status ?? 1);
  }
}

function parseArgs(argv) {
  const opts = {
    dir: HERE,
    entry: "sol.main",
    name: "blood_solana_vault",
    out: process.env.OUT ?? "",
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dir") opts.dir = resolve(argv[++i]);
    else if (a === "--entry") opts.entry = argv[++i];
    else if (a === "--name") opts.name = argv[++i];
    else if (a === "--out") opts.out = resolve(argv[++i]);
    else if (a === "--json") opts.json = true;
    else stop(`unknown option: ${a}`);
  }
  return opts;
}

function stop(why) {
  console.error(`blood-solana build stopped: ${why}`);
  process.exit(1);
}

function run(tool, args, cwd) {
  try {
    return execFileSync(tool, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 1 << 28,
    });
  } catch (error) {
    return stop(`${tool} ${args.join(" ")}\n${error.stdout ?? ""}${error.stderr ?? error}`);
  }
}

/** Solana Murmur3-32 syscall hash. */
function syscallHash(name) {
  const bytes = Buffer.from(name);
  const rotate = (x, by) => (x << by) | (x >>> (32 - by));
  const mix = (k) => Math.imul(rotate(Math.imul(k, 0xcc9e2d51), 15), 0x1b873593);
  let hash = 0;
  const whole = bytes.length & ~3;
  for (let i = 0; i < whole; i += 4) {
    hash = (Math.imul(rotate(hash ^ mix(bytes.readInt32LE(i)), 13), 5) + 0xe6546b64) | 0;
  }
  let tail = 0;
  for (let i = bytes.length - 1; i >= whole; i--) tail = (tail << 8) | bytes[i];
  hash ^= mix(tail) ^ bytes.length;
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return (hash ^ (hash >>> 16)) >>> 0;
}
if (syscallHash("abort") !== 0xb6fc1a11 || syscallHash("sol_memcpy_") !== 0x717cc4a3) {
  stop("Solana Murmur3 syscall hash self-check failed");
}

/** Strip Blood host runtime artifacts (TLS, arena, ctors, ARM64 attrs) for single-threaded sBPF v3. */
function retargetIr(code) {
  code = code.replace(/^@llvm\.global_ctors.*\n/gm, "").replace(/^target (triple|datalayout).*\n/gm, "");
  code = `target datalayout = "e-m:e-p:64:64-i64:64-n32:64-S128"\n${code}`;
  code = code.replace(/"(target-cpu|target-features|tune-cpu|probe-stack|stack-probe-size|frame-pointer)"="[^"]*"/g, "");
  code = code.replace(/^(define .*\)[^)\n]*?) align \d+([^)\n]*\{)$/gm, "$1$2");
  code = code.replace(/thread_local(\([a-z]+\))? /g, "");
  code = code.replace(/call [\w() ]*?ptr @llvm\.threadlocal\.address\.p0\(ptr [^@]*(@[\w.$"]+)\)/g, "getelementptr i8, ptr $1, i64 0");
  code = code.replace(/^declare .*@llvm\.threadlocal.*\n/gm, "");
  code = code.replace(/^@__blood_rt_tls = .*/gm, "@__blood_rt_tls = internal constant [64 x i64] zeroinitializer");
  code = code.replace(/^@(__blood_arena_wm|__blood_arena_base) = external .*global (i64|ptr).*/gm, "@$1 = internal constant $2 zeroinitializer");
  code = code.replace(/\b(store|load) volatile ([^\n]*ptr %cs_save\b)/g, "$1 $2");
  code = code.replace(/^(attributes #\d+ = \{)/gm, "$1 minsize optsize");
  code = code.replace(/^(define [^\n]*@"?blood\$std\.ffi\.[^\n]*\)[^)\n]*?)( #\d+)/gm, "$1 alwaysinline$2");
  const define = (names, body) => {
    const hook = new RegExp(String.raw`^declare [^\n@]*void (@__blood_(?:${names})\w*)\((.*?)\)[^)\n]*$`, "gm");
    code = code.replace(hook, (_, name, takes) => `define internal void ${name}(${takes}) {\n${body}\n}`);
  };
  define("trap", "  call void @abort()\n  unreachable");
  define("blame|export_enter|export_leave|arena_restore|arena_foreign_exit", "  ret void");
  return `${code}\ndeclare void @abort() noreturn\n`;
}

function inspectElf(soPath) {
  const buf = readFileSync(soPath);
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const eMachine = buf.readUInt16LE(18);
  const eFlags = buf.readUInt32LE(48);
  const phOff = Number(buf.readBigUInt64LE(32));
  const phNum = buf.readUInt16LE(56);
  let codeBytes = 0;
  let rodataBytes = 0;
  for (let i = 0; i < phNum; i++) {
    const off = phOff + i * 56;
    const pType = buf.readUInt32LE(off);
    const pFlags = buf.readUInt32LE(off + 4);
    const pFileSz = Number(buf.readBigUInt64LE(off + 32));
    if (pType === 1 && pFlags === 1) codeBytes = pFileSz;
    if (pType === 1 && pFlags === 4) rodataBytes = pFileSz;
  }
  return {
    path: soPath,
    elfBytes: buf.length,
    codeBytes,
    rodataBytes,
    instructionCount: Math.floor(codeBytes / 8),
    eMachine,
    sbpfVersion: eFlags,
    sha256,
  };
}

function stageLinuxPackage(srcDir, workSrcDir) {
  rmSync(workSrcDir, { recursive: true, force: true });
  mkdirSync(workSrcDir, { recursive: true });
  for (const entry of readdirSync(srcDir)) {
    if (entry.endsWith(".blood") || entry === "program.ld") {
      copyFileSync(join(srcDir, entry), join(workSrcDir, entry));
    }
  }
  const exploitsSrc = join(srcDir, "exploits");
  if (existsSync(exploitsSrc)) {
    mkdirSync(join(workSrcDir, "exploits"), { recursive: true });
    for (const entry of readdirSync(exploitsSrc)) {
      if (entry.endsWith(".blood")) {
        copyFileSync(join(exploitsSrc, entry), join(workSrcDir, "exploits", entry));
      }
    }
  }
  if (!existsSync(join(workSrcDir, "program.ld"))) {
    copyFileSync(join(HERE, "program.ld"), join(workSrcDir, "program.ld"));
  }
}

const opts = parseArgs(process.argv.slice(2));
const SOLANA = process.env.SOLANA_LLVM_BIN ?? join(homedir(), ".cache/solana/v1.57/platform-tools/llvm/bin");
const LLVM = process.env.LLVM_BIN ?? "/usr/bin";
const BLOOD_BIN = process.env.BLOOD_BIN ?? (existsSync(join(homedir(), ".blood/bin/blood")) ? join(homedir(), ".blood/bin/blood") : "blood");

const cacheRoot = process.env.BLOOD_SOLANA_WORK ?? join(homedir(), ".cache/blood-solana-build");
const workSrc = join(cacheRoot, "src");
const outDir = opts.out || join(cacheRoot, "out");
stageLinuxPackage(opts.dir, workSrc);
mkdirSync(outDir, { recursive: true });

// Asked in the package's folder: there `blood` is the version that the manifest pins.
const bloodVer = run(BLOOD_BIN, ["--version"], workSrc).trim();
if (!bloodVer.split(/\s+/).includes(BLOOD_VERSION)) {
  stop(`Blood ${BLOOD_VERSION} is required (toolchain: in package.blood); found: ${bloodVer}`);
}

const at = (name) => join(outDir, name);
rmSync(at("ir"), { recursive: true, force: true });

run(BLOOD_BIN, ["build", opts.entry, "--target", "linux-arm64", "--emit", "ir", "-o", at("ir")], workSrc);
const pieces = readdirSync(at("ir")).filter((f) => f.endsWith(".ll") && !f.endsWith("-rt.ll")).sort().map((f) => at(`ir/${f}`));
run(join(LLVM, "llvm-link"), ["-S", ...pieces, "-o", at("linked.ll")], workSrc);
writeFileSync(at("solana.ll"), retargetIr(readFileSync(at("linked.ll"), "utf8")));
run(join(LLVM, "opt"), ["-S", "-passes=internalize,globaldce", "-internalize-public-api-list=entrypoint", at("solana.ll"), "-o", at("small.ll")], workSrc);

for (const body of readFileSync(at("small.ll"), "utf8").match(/^define .*?^}/gms) ?? []) {
  const name = body.match(/@("[^"]+"|[\w.$]+)/)?.[1] ?? "<unknown>";
  if (/@__blood_(rt_tls|arena_wm|arena_base)\b/.test(body) && name !== "entrypoint") {
    stop(`${name} touches thread-local or arena runtime state`);
  }
}

const solanaClang = (...args) =>
  run(join(SOLANA, "clang"), ["--target=sbf-solana-solana", "-mcpu=v3", "-Oz", "-fPIC", "-w", "-x", "ir", ...args], workSrc);

const [ll, object, program] = [`${opts.name}.ll`, `${opts.name}.o`, `${opts.name}.so`].map(at);
solanaClang("-S", "-emit-llvm", at("small.ll"), "-o", ll);

let code = readFileSync(ll, "utf8");
if (!/^define .*@entrypoint\(/m.test(code)) stop("no @entrypoint symbol found after globaldce");
if (/^@\S+ = .*\bglobal\b/m.test(code)) stop("sBPF v3 program cannot contain writable globals");
if (/ asm |llvm\.aarch64/.test(code)) stop("ARM64-specific intrinsic leaked into sBPF IR");

for (const name of SYSCALLS) {
  code = code.replace(new RegExp(String.raw`(call [^\n@]*)@${name}\(`, "g"), `$1inttoptr (i64 ${syscallHash(name)} to ptr)(`);
}
writeFileSync(ll, code);
solanaClang("-c", ll, "-o", object);

const undefs = run(join(SOLANA, "llvm-readelf"), ["--syms", "--wide", object], workSrc).match(/ UND \S+/g) ?? [];
if (undefs.length) stop(`undefined sBPF symbols: ${undefs.map((s) => s.slice(5)).join(", ")}`);

run(
  join(SOLANA, "ld.lld"),
  ["--threads=1", "-z", "notext", "-shared", "--Bdynamic", "-s", join(workSrc, "program.ld"), "--entry", "entrypoint", "-o", program, object],
  workSrc,
);

const elf = inspectElf(program);
if (opts.json) {
  process.stdout.write(`${JSON.stringify(elf, null, 2)}\n`);
} else {
  console.log(
    `${elf.path}: ${elf.elfBytes.toLocaleString("en-US")} bytes (.text ${elf.codeBytes.toLocaleString("en-US")} bytes, ` +
    `${elf.instructionCount.toLocaleString("en-US")} sBPF v${elf.sbpfVersion} instructions, e_machine=${elf.eMachine}, sha256=${elf.sha256.slice(0, 16)}...)`,
  );
}
