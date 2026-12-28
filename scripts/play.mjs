// Opens Blood Client on this computer: the node, then the site that shows what it sees.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { linux, ROOT } from "./wsl.mjs";

const NODE = "http://127.0.0.1:4790/live";
const SITE = "http://localhost:4710";
const WEB = join(ROOT, "web");
const NEXT = join(WEB, "node_modules", "next", "dist", "bin", "next");
const children = [];
/** The node takes transactions from this site only: both know the same word, a new one at every start. */
process.env.SEND_KEY ??= randomBytes(24).toString("base64url");

const answers = (url) => fetch(url, { signal: AbortSignal.timeout(1500) }).then((answer) => answer.ok, () => false);

async function until(url, what) {
  for (let i = 0; i < 120; i++) {
    if (await answers(url)) return;
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(`${what} did not start`);
}

function run(command, args, options = {}) {
  const { status } = spawnSync(command, args, { stdio: "inherit", ...options });
  if (status !== 0) stop(status ?? 1);
}

function keep(command, args, options = {}) {
  const child = spawn(command, args, { stdio: "inherit", ...options });
  child.on("exit", (code) => stop(code ?? 0));
  children.push(child);
}

function stop(code = 0) {
  for (const child of children) child.kill();
  process.exit(code);
}
process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());

/** When the newest file under `folder` was written. */
function newest(folder) {
  return Math.max(0, ...readdirSync(folder, { withFileTypes: true }).map((entry) => {
    const path = join(folder, entry.name);
    return entry.isDirectory() ? newest(path) : statSync(path).mtimeMs;
  }));
}

if (!(await answers(NODE))) {
  run(...linux('exec bash "$1/node/blood.sh" build --release'));
  keep(...linux('exec "${BLOOD_CLIENT_WORK:-$HOME/.cache/blood-client}/bin/bloodclient"'));
  await until(NODE, "The node");
}

if (!(await answers(SITE))) {
  if (!existsSync(NEXT)) run("npm", ["ci", "--no-audit", "--no-fund"], { cwd: WEB, shell: process.platform === "win32" });
  const built = join(WEB, ".next", "BUILD_ID");
  const changed = Math.max(newest(join(WEB, "src")), newest(join(WEB, "public")), newest(join(ROOT, "node")), statSync(join(WEB, "package.json")).mtimeMs);
  if (!existsSync(built) || statSync(built).mtimeMs < changed) run(process.execPath, [NEXT, "build"], { cwd: WEB });
  keep(process.execPath, [NEXT, "start", "-p", "4710"], { cwd: WEB });
  await until(SITE, "The site");
}

console.log(`\nBlood Client is open: ${SITE}\n`);
if (!children.length) console.log("It was already running.");
