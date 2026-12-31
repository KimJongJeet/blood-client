#!/usr/bin/env node
/**
 * Runs Firedancer's official test vectors (`elf_loader`, `syscall`, `instr`, `txn`, `block`) on Blood Client's virtual machine.
 *
 *   node svm/conformance/official.mjs                       all 5 harnesses
 *   node svm/conformance/official.mjs syscall/sha256 ...    exact folder or harness prefix (`syscall`, `instr`, `instr/vote`, `txn`, `block`)
 *
 * The vectors are those of github.com/firedancer-io/test-vectors at one commit. They are fetched from there, into
 * $TEST_VECTORS or ~/.cache/blood-svm/test-vectors, and stay there for the next time.
 *
 * Then the virtual machine is built out of `svm/*.blood` as it is and gets the input of every vector. What comes out is
 * compared with all that the vector expects (`compareCase` in runner.mjs). A line for each folder says how many agree, and
 * every vector that does not is named. One that cannot be read, or that stops the virtual machine, does not agree either.
 * The command ends with 0 only if all of them agree.
 *
 * Needs Linux, git, Node and Blood 0.0.28. It runs $JOBS processes at a time, by default one for every two processors and
 * at most 8.
 */

import { execFileSync, fork } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { availableParallelism, homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeFixture } from "./proto.mjs";
import { compareCase, ensureBloodBinary, executeCasesBatch } from "./runner.mjs";

const REPOSITORY = "https://github.com/firedancer-io/test-vectors";
const COMMIT = "6255a657ab11f9ccdebd12888b14583be3621605";
const HARNESSES = ["elf_loader", "syscall", "instr", "txn", "block"];

const FOLDER = process.env.TEST_VECTORS || join(homedir(), ".cache/blood-svm/test-vectors");
const JOBS = Number(process.env.JOBS) || Math.min(8, Math.max(1, availableParallelism() >> 1));
/** Maximum vectors sent to a worker process in one piece. */
const PIECE = 200;

const git = (folder, ...args) =>
  execFileSync("git", ["-C", folder, ...args], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();

/** Makes sure that the folder holds the vectors of the commit and nothing else. */
function fetchVectors() {
  const wantedPaths = HARNESSES.map((name) => `stable/${name}`);
  if (!existsSync(FOLDER)) {
    console.log(`Fetching ${REPOSITORY} at ${COMMIT}`);
    const part = `${FOLDER}.part`;
    rmSync(part, { recursive: true, force: true });
    mkdirSync(part, { recursive: true });
    git(part, "init", "-q");
    git(part, "remote", "add", "origin", REPOSITORY);
    git(part, "sparse-checkout", "set", ...wantedPaths);
    git(part, "fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", COMMIT);
    git(part, "-c", "advice.detachedHead=false", "checkout", "-q", "FETCH_HEAD");
    renameSync(part, FOLDER);
  }
  if (!existsSync(join(FOLDER, ".git")) || git(FOLDER, "rev-parse", "HEAD") !== COMMIT || git(FOLDER, "status", "--porcelain")) {
    throw new Error(`${FOLDER} is not ${REPOSITORY} at ${COMMIT} without a change. Remove it, or name another in TEST_VECTORS.`);
  }
  const checkedOut = new Set(git(FOLDER, "sparse-checkout", "list").split("\n").filter(Boolean));
  const missing = wantedPaths.filter((p) => !checkedOut.has(p));
  if (missing.length > 0) {
    console.log(`Extending sparse-checkout with ${missing.join(", ")}`);
    git(FOLDER, "sparse-checkout", "add", ...missing);
    if (git(FOLDER, "rev-parse", "HEAD") !== COMMIT || git(FOLDER, "status", "--porcelain")) {
      throw new Error(`${FOLDER} is not ${REPOSITORY} at ${COMMIT} without a change after sparse-checkout update.`);
    }
  }
}

/** Whether `folder` matches an exact folder name or harness prefix filter (e.g. `instr` matches `instr/*`). */
function matchesFilter(folder, filter) {
  const clean = filter.replace(/\/+$/, "");
  return folder === clean || folder.startsWith(`${clean}/`);
}

/** Every vector of the commit, also one that is missing on the disk: `[folder, path]`. */
function listVectors(wanted) {
  const paths = git(FOLDER, "ls-tree", "-r", "--name-only", "HEAD", ...HARNESSES.map((name) => `stable/${name}/`))
    .split("\n")
    .filter(Boolean);
  const all = paths.map((path) => {
    const parts = path.split("/");
    const harness = parts[1];
    const folder = (harness === "syscall" || harness === "instr") && parts.length >= 5 ? `${harness}/${parts[3]}` : harness;
    return [folder, path];
  });
  for (const name of wanted) {
    if (!all.some(([folder]) => matchesFilter(folder, name))) throw new Error(`There is no folder ${name}.`);
  }
  return wanted.length ? all.filter(([folder]) => wanted.some((name) => matchesFilter(folder, name))) : all;
}

/** Runs vectors together, and if that stops the virtual machine, in smaller and smaller parts, until it is clear which one did. */
function execute(cases) {
  if (cases.length === 0) return [];
  try {
    return executeCasesBatch(cases);
  } catch (error) {
    if (cases.length === 1) return [{ stopped: String(error.stderr || error.message).trim().split("\n").pop() }];
    const half = cases.length >> 1;
    return [...execute(cases.slice(0, half)), ...execute(cases.slice(half))];
  }
}

/** What does not agree in each of these vectors: `[path, differences]`. */
function check(paths) {
  const answers = [];
  const cases = [];
  for (const path of paths) {
    try {
      cases.push({ id: path, meta: { golden: false }, ...decodeFixture(readFileSync(join(FOLDER, path))) });
    } catch (error) {
      answers.push([path, [`cannot be read: ${error.message}`]]);
    }
  }
  execute(cases).forEach((actual, i) => {
    const differences = actual.stopped ? [`the virtual machine stopped: ${actual.stopped}`] : compareCase(cases[i], actual);
    answers.push([cases[i].id, differences]);
  });
  return answers;
}

/** Shares the vectors out among the processes: path -> differences. */
function checkAll(paths) {
  const pieceSize = Math.min(PIECE, Math.max(10, Math.ceil(paths.length / (JOBS * 4))));
  const pieces = [];
  for (let from = 0; from < paths.length; from += pieceSize) pieces.push(paths.slice(from, from + pieceSize));
  const answers = new Map();
  const work = () =>
    new Promise((resolve, reject) => {
      const worker = fork(fileURLToPath(import.meta.url), ["--worker"]);
      const next = () => (pieces.length ? worker.send(pieces.shift()) : worker.disconnect());
      worker.on("message", (piece) => {
        for (const [path, differences] of piece) answers.set(path, differences);
        next();
      });
      worker.on("error", reject);
      worker.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`A process ended with ${code}.`))));
      next();
    });
  return Promise.all(Array.from({ length: Math.min(JOBS, pieces.length) }, work)).then(() => answers);
}

async function main(wanted) {
  const began = Date.now();
  fetchVectors();
  const vectors = listVectors(wanted);
  console.log(`${vectors.length} vectors of ${REPOSITORY} at ${COMMIT}`);
  const { stamp } = ensureBloodBinary();
  console.log(`The virtual machine is built, sources ${stamp.slice(0, 16)}\n`);
  const answers = await checkAll(vectors.map(([, path]) => path));

  const folders = new Map();
  const wrong = [];
  for (const [folder, path] of vectors) {
    const count = folders.get(folder) ?? { agree: 0, of: 0 };
    folders.set(folder, count);
    count.of++;
    const differences = answers.get(path) ?? ["was not run"];
    if (differences.length === 0) count.agree++;
    else wrong.push([path, differences]);
  }

  const line = (name, agree, of) => console.log(name.padEnd(42) + String(agree).padStart(7) + String(of).padStart(7));
  line("", "agree", "of");
  for (const [folder, { agree, of }] of folders) line(folder, agree, of);
  line("all", vectors.length - wrong.length, vectors.length);
  if (wrong.length) console.log("\nThese do not agree:");
  for (const [path, differences] of wrong) console.log(`${path}\n    ${differences.join("\n    ")}`);
  console.log(`\n${vectors.length - wrong.length} of ${vectors.length} agree, after ${Math.round((Date.now() - began) / 1000)} s.`);
  return wrong.length === 0 ? 0 : 1;
}

if (process.argv[2] === "--worker") {
  process.on("message", (paths) => process.send(check(paths)));
} else {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (error) => {
      console.error(error.message);
      process.exitCode = 2;
    }
  );
}
