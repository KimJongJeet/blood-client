// The heart's commands. `npm run heart:start` puts it online and lets it send transactions, so only the owner runs it.
// `heart:stop` takes it down, `heart:look` says how it stands. With HEART_DRY=1 the first two only show their steps.
import { spawnSync } from "node:child_process";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { linux, ROOT } from "./wsl.mjs";

const APP = "plasmaclient-heart";
const FEED = process.env.HEART_FEED ?? `https://${APP}.fly.dev`;
const KEYS = join(homedir(), ".plasmaclient");
const SITE = join(ROOT, "web", "src", "lib", "addresses.ts");
const DRY = process.env.HEART_DRY === "1";

const say = (...lines) => console.log(lines.join("\n"));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// Keys. They are read here, handed to Fly over standard input, and never shown.

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes) {
  let number = BigInt(`0x${bytes.toString("hex")}`);
  let text = "";
  for (; number > 0n; number /= 58n) text = ALPHABET[Number(number % 58n)] + text;
  return "1".repeat(bytes.findIndex((byte) => byte !== 0)) + text;
}

/** The one address that has a key in this folder. The name of the file is the address. */
function only(folder, what) {
  const names = existsSync(folder) ? readdirSync(folder) : [];
  const found = names.flatMap((name) => /^([1-9A-HJ-NP-Za-km-z]{32,44})\.json$/.exec(name)?.[1] ?? []);
  if (!found.length) throw new Error(`There is no key of ${what} in ${folder}.`);
  if (found.length > 1) throw new Error(`${folder} holds ${found.length} keys. Only the one of ${what} may be in it.`);
  return found[0];
}

/** The key of a wallet in base58. Whatever is wrong with the file, its text does not get into the message. */
function keyOf(address) {
  try {
    const bytes = Buffer.from(JSON.parse(readFileSync(join(KEYS, "heart", `${address}.json`), "utf8")));
    const seed = { key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), bytes.subarray(0, 32)]), format: "der", type: "pkcs8" };
    const made = createPublicKey(createPrivateKey(seed)).export({ format: "der", type: "spki" }).subarray(-32);
    if (bytes.length === 64 && base58(made) === address && base58(bytes.subarray(32)) === address) return base58(bytes);
  } catch {
    // Said below.
  }
  throw new Error(`The key file of ${address} does not hold the key of that wallet.`);
}

/** The address the site looks at. */
const siteSays = (name) => (existsSync(SITE) ? new RegExp(`\\b${name}\\s*=\\s*"([^"]+)"`).exec(readFileSync(SITE, "utf8"))?.[1] : undefined);

// Fly.io. flyctl lives in Linux only.

/** Runs a line in Linux. The owner sees it work, or with `quiet` its answer comes back. */
function run(line, { input = "", quiet = false } = {}) {
  const [command, args] = linux(line);
  const { status, stdout, error } = spawnSync(command, args, { input, encoding: "utf8", stdio: ["pipe", quiet ? "pipe" : "inherit", "inherit"], cwd: ROOT });
  if (error) throw error;
  if (status !== 0) throw new Error(`That did not work. The lines above say why. Nothing was changed after them.`);
  return stdout ?? "";
}
const flyctl = (words) => `exec "$HOME/.fly/bin/flyctl" ${words}`;

/** One step that changes something. */
function step(what, line, input) {
  say("", `${what} ...`);
  if (!DRY) return void run(line, { input });
  say(`  ${line}`);
  if (input) say(`  standard input: ${input.trim().split("\n").map((one) => one.replace(/=.*/, "=(hidden)")).join(", ")}`);
}
const machines = () => JSON.parse(run(flyctl(`machine list --app ${APP} --json`), { quiet: true })).filter(({ state }) => state !== "destroyed");

// The feed.

async function read() {
  const ask = async (path) => {
    const answer = await fetch(`${FEED}${path}`, { signal: AbortSignal.timeout(8_000) });
    if (!answer.ok) throw new Error(`status ${answer.status}`);
    return answer.json();
  };
  try {
    const [health, bank] = await Promise.all([ask("/health"), ask("/bank")]);
    return { health, bank };
  } catch {
    return null;
  }
}

const number = (value) => value.toLocaleString("en-US", value >= 1_000 ? { maximumFractionDigits: 0 } : { maximumSignificantDigits: 4 });
const plural = (count, word) => `${number(count)} ${word}${count === 1 ? "" : "s"}`;
function ago(at) {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1_000));
  if (seconds < 120) return `${plural(seconds, "second")} ago`;
  if (seconds < 7_200) return `${plural(Math.round(seconds / 60), "minute")} ago`;
  return `${plural(Math.round(seconds / 3_600), "hour")} ago`;
}

function told({ health, bank }) {
  const { coin, usd, earned, waiting, spent, bought, node, next, buys, at } = bank;
  const lines = [];
  if (!coin) {
    lines.push(`The coin ${health.coin} is not launched yet. The heart looks for it every second.`);
  } else {
    const amount = (value) => `${number(value)} ${coin.quote}`;
    lines.push(
      `${coin.name} (${coin.symbol}) has a market cap of $${number(coin.cap)}, ${coin.stage === "pool" ? "in its pool" : `with ${Math.round(coin.progress * 100)}% of its bonding curve full`}.`,
      `Creator fees so far: ${amount(earned)}, $${number(earned * usd)}. ${amount(waiting)} of that still wait on pump.fun.`,
      buys.length ? `Bought back: ${number(bought)} ${coin.symbol} for ${amount(spent)}, the last time ${ago(buys[0][1])}.` : "Nothing was bought back yet.",
      `The next buy comes at ${amount(next.needs)}, and ${amount(next.has)} are there. Every fee goes into the buys${node ? `; ${amount(node)} went to the owner before that` : ""}.`,
    );
  }
  if (!health.live) lines.push("The heart only watches: it sends nothing.");
  if (!at) lines.push("It has not reached Solana yet.");
  else if (Date.now() - at > 90_000) lines.push(`It last saw the chain ${ago(at)}. It goes on by itself as soon as Solana answers.`);
  else lines.push(`It looked ${ago(at)}.`);
  return lines;
}

// The commands.

async function start() {
  const coin = only(join(KEYS, "coin"), "the coin");
  const wallet = only(join(KEYS, "heart"), "the heart's wallet");
  for (const [name, address] of [["COIN", coin], ["HEART", wallet]]) {
    const said = siteSays(name);
    if (said && said !== address) throw new Error(`The site looks at ${said} (${name} in web/src/lib/addresses.ts), but the key here is the one of ${address}.`);
  }
  const secrets = `HEART_KEY=${keyOf(wallet)}\n`;
  say(`Coin: ${coin}`, `Wallet: ${wallet}`);

  if (DRY || !JSON.parse(run(flyctl("apps list --json"), { quiet: true })).some(({ Name }) => Name === APP)) {
    step(`Making ${APP} on Fly.io${DRY ? ", if it is not there yet" : ""}`, flyctl(`apps create ${APP} --org personal`));
  }
  step("Handing over the key", flyctl(`secrets import --stage --app ${APP}`), secrets);
  step("Sending the heart", `exec bash "$1/heart/ship.sh" --env LIVE=true --env COIN=${coin} --env HEART=${wallet}`);
  if (DRY || machines().length > 1) step(`Leaving one machine${DRY ? ", if there are more" : ""}`, flyctl(`scale count 1 --app ${APP} --yes`));
  if (DRY) return say("", `Then it would wait until ${FEED}/bank answers. Nothing was sent.`);

  say("", "Waiting for its first beats ...");
  let seen = null;
  for (const until = Date.now() + 240_000; Date.now() < until; await sleep(2_500)) {
    const now = await read();
    if (!now?.health.live || now.health.coin !== coin || now.health.wallet !== wallet) continue;
    // Two looks that differ: it is awake and Solana answers it.
    if (seen && now.bank.at > seen.bank.at) {
      say("", "The heart is awake and may send transactions.", ...told(now));
      if (!now.bank.coin) say(`Launch the coin from ${wallet}. The site shows it seconds later, and the heart does the rest.`);
      return;
    }
    seen ??= now;
  }
  throw new Error(seen ? "The heart is up, but Solana does not answer it. It keeps trying by itself." : `The heart does not answer at ${FEED}. Its log: wsl -d Ubuntu -e bash -c '~/.fly/bin/flyctl logs --no-tail --app ${APP}'`);
}

function stop() {
  if (!DRY && !machines().length) return say("The heart is not running.");
  step("Taking the heart down", flyctl(`scale count 0 --app ${APP} --yes`));
  if (DRY) return say("", "Nothing was sent.");
  if (machines().length) throw new Error("A machine is still there. Run heart:stop once more.");
  say("", "The heart has stopped. Nothing is lost: creator fees go on waiting on pump.fun, and heart:start wakes it up again.");
}

async function look() {
  const now = await read();
  if (now) return say(...told(now));
  if (!process.env.HEART_FEED && !machines().length) return say("The heart is not running. heart:start wakes it up.");
  throw new Error(`The heart does not answer at ${FEED}.`);
}

const command = { start, stop, look }[process.argv[2]];
try {
  if (!command) throw new Error("Say what to do: start, stop or look.");
  await command();
} catch (error) {
  console.error(`\n${error.message}`);
  process.exitCode = 1;
}
