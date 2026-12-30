import { IMMUTABLE_WSOL_MINT_DATA_BASE64, IMMUTABLE_WSOL_MINT_OWNER, WSOL_MINT_ADDRESS } from "./blood-chain-pure.ts";
import { ACCOUNT_MOST_BEHIND, isPlainObject, parseSvmAccount, standingOf, type SvmAccountRecord } from "./blood-rpc.ts";
import { twice } from "./patience.ts";

// Reads accounts out of our own two servers. The price engine runs the blocks as they come in, so what it has is right now.
// The state server knows every account there is, each exactly right at a slot that it names: the newest one, or that of the
// last layer of the snapshot, at most a minute ago, if a block has touched the account since. Both are asked at once, so one
// that does not answer holds nobody up. Whoever asks the engine for an account that it does not have makes it fetch it, so it
// can tell the next one who asks.

/** Hands a list of accounts to one of the two, one address to a line. Null if it does not answer. */
export type Post = (addresses: string, timeoutMs: number) => Promise<unknown>;

export interface Servers {
  engine: Post;
  state: Post;
}

/**
 * How good an answer is: right `now`, or `then`, at the slot it names and a minute ago at most, or it was so `once`, which
 * does for what hardly ever changes: a mint, the settings of a program.
 */
export type Standing = "now" | "then" | "once";

export interface Want {
  address: string;
  /** The least that will do. */
  needs: Standing;
}

export interface Reading {
  /** Null if there is no account at this address. */
  value: SvmAccountRecord | null;
  /** The slot at which this is exactly right. With `once` it is the newest one that it may be from. */
  slot: number;
  standing: Standing;
  source: "blood-svm" | "blood-state";
}

export interface Readings {
  /** The newest block that either of the two knows of, 0 if none has answered. */
  newest: number;
  /** One for every question. Undefined where nobody can tell, or not as well as it is needed. */
  values: (Reading | undefined)[];
}

const CLOCK = "SysvarC1ock11111111111111111111111111111111";
const SYSVARS = "Sysvar1111111111111111111111111111111111111";
const SLOTS_PER_EPOCH = 432_000;

const BATCH = 100;
const [ENGINE_MS, STATE_MS] = [1_200, 2_200];
/** Without an answer after this long, a question goes out once more. Most of them take a tenth of that. */
const LATE_MS = 350;
/** So long the engine may take longer than the state server, and so long if that one cannot tell what is there right now. */
const [GRACE_MS, NEWER_MS] = [150, 500];
/** What is right at one of the last so many blocks, some four seconds, is right now. */
const NEAR = 20;

const RANK: Record<Standing, number> = { once: 0, then: 1, now: 2 };

/** The account of the clock as it stands at a slot. It changes with every block, and nobody has to be asked for it. */
export function clockAt(slot: number, seconds: number): SvmAccountRecord {
  const epoch = Math.floor(slot / SLOTS_PER_EPOCH);
  const data = Buffer.alloc(40);
  data.writeBigUInt64LE(BigInt(slot), 0);
  // The time at which the epoch began is not known here, and nobody reads it.
  data.writeBigUInt64LE(BigInt(epoch), 16);
  data.writeBigUInt64LE(BigInt(epoch + 1), 24);
  data.writeBigInt64LE(BigInt(seconds), 32);
  return { lamports: 1_169_280, owner: SYSVARS, executable: false, space: 40, dataBase64: data.toString("base64") };
}

const WSOL: SvmAccountRecord = { lamports: 0, owner: IMMUTABLE_WSOL_MINT_OWNER, executable: false, space: 82, dataBase64: IMMUTABLE_WSOL_MINT_DATA_BASE64 };

/** What a server has said: at which slot, how far the chain had come by then, and its words about every account. */
interface Said {
  slot: number;
  newest: number;
  raw: Map<string, unknown>;
}

const SILENCE: Said = { slot: 0, newest: 0, raw: new Map() };
/** A server that names its last layer and no newer block. The chain is about this much further. */
const LAYER_AGE = 150;

const slotIn = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0);

/** Asks for any number of accounts, a hundred at a time. What did not come is left out. */
async function askFor(post: Post, addresses: readonly string[], timeoutMs: number): Promise<Said> {
  const parts = Array.from({ length: Math.ceil(addresses.length / BATCH) }, (_, i) => addresses.slice(i * BATCH, (i + 1) * BATCH));
  const answers = await Promise.all(
    parts.map((part) =>
      twice(async (ms) => {
        const body = await post(part.join("\n"), ms);
        if (!isPlainObject(body) || !Array.isArray(body.accounts) || body.accounts.length < part.length) return undefined;
        const [slot, layer, tip] = [body.slot, body.exactSlot, body.tip].map(slotIn);
        return { slot, newest: tip || (layer && layer === slot ? slot + LAYER_AGE : slot), accounts: body.accounts as unknown[] };
      }, timeoutMs, LATE_MS),
    ),
  );
  const raw = new Map<string, unknown>();
  answers.forEach((answer, i) => answer && parts[i].forEach((address, n) => raw.set(address, answer.accounts[n])));
  const most = (what: "slot" | "newest") => Math.max(0, ...answers.map((answer) => answer?.[what] ?? 0));
  return { slot: most("slot"), newest: most("newest"), raw };
}

/** What a server says of an account, unless it is too long for the answer or cannot be read: that is not the same as none. */
function wholeOf(raw: unknown, slot: number) {
  if (!isPlainObject(raw) || raw.truncated === true) return null;
  if (raw.account !== null && !(isPlainObject(raw.account) && typeof raw.account.dataBase64 === "string")) return null;
  const seen = parseSvmAccount(raw, slot);
  return seen?.known ? seen : null;
}

/** What a value is worth that is exactly right at a slot. A minute later it still tells what was there, an hour later it does not. */
const standingAt = (slot: number, newest: number): Standing => (newest - slot <= NEAR ? "now" : newest - slot <= ACCOUNT_MOST_BEHIND ? "then" : "once");

/** What the engine has. An account is stale there when it could not run everything that touched it, and then it mends it. */
function ofEngine(raw: unknown, slot: number, newest: number): Reading | null {
  const seen = wholeOf(raw, slot);
  return seen && { value: seen.account, slot: seen.slot, standing: seen.stale ? "once" : standingAt(seen.slot, newest), source: "blood-svm" };
}

function ofState(raw: unknown, slot: number, newest: number): Reading | null {
  const seen = wholeOf(raw, slot);
  if (!seen) return null;
  const right = standingOf(seen);
  // Touched since: it is right where it says so, however near that is, and not now.
  const standing = !right ? "once" : right.tip || newest - right.slot > ACCOUNT_MOST_BEHIND ? standingAt(right.slot, newest) : "then";
  return { value: seen.account, slot: right?.slot ?? seen.slot, standing, source: "blood-state" };
}

/** That there was no account an hour ago does not say that there is none, not even where an old value would do. */
const does = (reading: Reading, needs: Standing) => RANK[reading.standing] >= RANK[needs === "once" && !reading.value ? "then" : needs];

const better = (one: Reading | null, other: Reading | null) => (!one || (other && RANK[other.standing] > RANK[one.standing]) ? other : one);

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Everything that moves, out of one picture: the two sides of a pool make no price if one is a minute older than the other.
 * The engine's picture goes first, and that of the state server if it has fewer gaps.
 */
function pictureOf(moving: string[], ofEngine: (address: string) => Reading | null, ofState: (address: string) => Reading | null): (Reading | undefined)[] {
  const running = moving.map((address) => {
    const [own, other] = [ofEngine(address), ofState(address)];
    if (own) return own.standing === "now" ? own : undefined;
    // It runs whatever makes an account. What it has never heard of, and what was not there a minute ago, is not there.
    return other && !other.value && does(other, "then") ? other : undefined;
  });
  const kept = moving.map((address) => {
    const other = ofState(address);
    // Not there a minute ago, but the engine has it: it has been made since.
    return other && does(other, "then") && (other.value || !ofEngine(address)?.value) ? other : undefined;
  });
  const has = (picture: (Reading | undefined)[]) => picture.filter(Boolean).length;
  return has(running) >= has(kept) ? running : kept;
}

/**
 * Reads many accounts, each as good as somebody has it. With `together` all those that need more than `once` are of the same
 * moment: as they are right now if the engine has all of them, and otherwise as they were at the last layer.
 */
export async function readAccounts({ engine, state }: Servers, wants: readonly Want[], together = false): Promise<Readings> {
  const needs = new Map<string, Standing>();
  for (const { address, needs: need } of wants) {
    const before = needs.get(address);
    if (!before || RANK[need] > RANK[before]) needs.set(address, need);
  }
  const all = [...needs.keys()].filter((address) => address !== WSOL_MINT_ADDRESS);
  const lasting = all.filter((address) => address !== CLOCK);

  const asked = { running: askFor(engine, all, ENGINE_MS), kept: askFor(state, lasting, STATE_MS) };
  const without = asked.kept.then((said) => {
    if (!said.raw.size) return asked.running;
    const old = lasting.some((address) => {
      const reading = ofState(said.raw.get(address), said.slot, said.newest);
      return !reading || (needs.get(address) !== "once" && reading.standing !== "now");
    });
    return wait(old ? NEWER_MS : GRACE_MS).then(() => SILENCE);
  });
  const running = await Promise.race([asked.running, without]);
  const settled = lasting.every((address) => {
    const reading = ofEngine(running.raw.get(address), running.slot, running.newest);
    return reading && does(reading, together && needs.get(address) !== "once" ? "now" : needs.get(address)!);
  });
  const kept = settled ? SILENCE : await asked.kept;

  const newest = Math.max(running.newest, kept.newest);
  const byEngine = (address: string) => ofEngine(running.raw.get(address), running.slot, newest);
  const byState = (address: string) => ofState(kept.raw.get(address), kept.slot, newest);
  const found = new Map<string, Reading | null | undefined>(all.map((address) => [address, better(byEngine(address), byState(address))]));
  if (together) {
    const moving = lasting.filter((address) => needs.get(address) !== "once");
    pictureOf(moving, byEngine, byState).forEach((reading, i) => found.set(moving[i], reading));
  }
  if (needs.has(CLOCK) && found.get(CLOCK)?.standing !== "now" && newest > 0) {
    found.set(CLOCK, { value: clockAt(newest, Math.floor(Date.now() / 1000)), slot: newest, standing: "now", source: "blood-svm" });
  }
  found.set(WSOL_MINT_ADDRESS, { value: WSOL, slot: newest, standing: "now", source: "blood-state" });

  const values = wants.map(({ address, needs: need }) => {
    const reading = found.get(address);
    return reading && does(reading, need) ? reading : undefined;
  });
  return { newest, values };
}
