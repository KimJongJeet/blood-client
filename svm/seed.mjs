/**
 * Takes a seed from an RPC server: everything that a store has to know before the first transaction (`Store.sow`).
 *
 *   RPC_URL=<address of the server> node seed.mjs <file to write> [--blocks 60] [--apart 500] [--coins <file> | --coins seen]
 *   RPC_URL=<address of the server> node seed.mjs start.txt --list
 *
 * With `--list` it writes the addresses alone, one on each line: `svm live` reads those accounts itself when it starts, and they are fresh every
 * time. `start.txt` is that list. It is worth a new one when bots have moved on to other programs, as every month or so.
 *
 * It reads some blocks of the last two hours (a few megabytes each) and looks at the transactions that touch pump.fun or PumpSwap. From
 * those it learns which programs people trade through, and which lookup tables and other accounts these use. It takes
 *
 *   - the programs, with their code
 *   - the settings of pump.fun, PumpSwap and Mayhem, the coins that things are paid with, and what the chain says about itself
 *   - every lookup table that one of the transactions names
 *   - every account of theirs that belongs to a program, or that two wallets or more have in common
 *
 * but nothing of a pump.fun coin: its curve would be an old one by the time the first block is run, and the prices wrong from there on.
 * `--coins` takes those as well, of the coins in a file (an address on each line) or of all that the blocks showed. They are read last,
 * ten coins at a time, so that all parts of a coin are of the same slot. The script says which slots those were: the first block to run is
 * the one after the last of them.
 *
 * The address of the server is a secret. It comes from the environment and is never written anywhere.
 */
import { createHash } from "node:crypto"
import { closeSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs"
import { from58, to58 } from "./measure/world.mjs"

const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"
const AMM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA"
const FEES = "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ"
const MAYHEM = "MAyhSmzXzV1pTf7LsNkrNwkWKTo4ougAJ1PPg47MD4e"
const SYSTEM = "11111111111111111111111111111111"
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
const PURSES = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111"
const WRAPPED = "So11111111111111111111111111111111111111112"
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
const NATIVE = "NativeLoader1111111111111111111111111111111"

/** Programs that have to be there, whether the blocks show them or not. */
const PROGRAMS = [
  PUMP, AMM, FEES, MAYHEM, TOKEN_PROGRAM, TOKEN_2022, PURSES,
  "AddressLookupTab1e1111111111111111111111111",
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
]

/** What the chain says about itself. */
const SYSVARS = [
  "SysvarC1ock11111111111111111111111111111111",
  "SysvarRent111111111111111111111111111111111",
  "SysvarEpochSchedu1e111111111111111111111111",
  "SysvarEpochRewards1111111111111111111111111",
  "SysvarS1otHashes111111111111111111111111111",
  "SysvarStakeHistory1111111111111111111111111",
  "SysvarRecentB1ockHashes11111111111111111111",
  "SysvarLastRestartS1ot1111111111111111111111",
]

// ---- Addresses

const P = 2n ** 255n - 19n
const D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n

function power(base, exponent) {
  let out = 1n
  for (base %= P; exponent; exponent >>= 1n) {
    if (exponent & 1n) out = (out * base) % P
    base = (base * base) % P
  }
  return out
}

/** Whether 32 bytes are a point of the curve. Such an address could have a key, so no program may have it. */
function onCurve(bytes) {
  let y = 0n
  for (let i = 31; i >= 0; i--) y = y * 256n + BigInt(i === 31 ? bytes[i] & 127 : bytes[i])
  const u = (y * y - 1n + P) % P
  const v = (D * y * y + 1n) % P
  const square = (u * power(v, P - 2n)) % P
  return square === 0n || power(square, (P - 1n) / 2n) === 1n
}

/** The address that a program has for some words. */
function address(program, ...words) {
  const parts = words.map((w) => (Buffer.isBuffer(w) ? w : Buffer.from(w)))
  for (let bump = 255; bump >= 0; bump--) {
    const hash = createHash("sha256").update(Buffer.concat([...parts, Buffer.from([bump]), from58(program), Buffer.from("ProgramDerivedAddress")])).digest()
    if (!onCurve(hash)) return to58(hash)
  }
  throw new Error("no address")
}

/** Where a wallet or a program keeps a coin. */
const purse = (owner, mint, token) => address(PURSES, from58(owner), from58(token), from58(mint))

const settings = () => [
  address(PUMP, "global"), address(PUMP, "global_volume_accumulator"), address(PUMP, "__event_authority"), address(PUMP, "mint-authority"),
  address(AMM, "global_config"), address(AMM, "global_volume_accumulator"), address(AMM, "__event_authority"),
  address(FEES, "fee_config", from58(PUMP)), address(FEES, "fee_config", from58(AMM)),
  address(MAYHEM, "global-params"), address(MAYHEM, "sol-vault"),
  WRAPPED, USDC,
]

/** All that a coin has of its own: curve, vault, Mayhem's part, and its pool once the curve is full. */
function coinParts(mint) {
  const m = from58(mint)
  const curve = address(PUMP, "bonding-curve", m)
  const pool = address(AMM, "pool", Buffer.from([0, 0]), from58(address(PUMP, "pool-authority", m)), m, from58(WRAPPED))
  const agent = address(MAYHEM, "sol-vault")
  return [
    mint, curve, purse(curve, mint, TOKEN_2022), purse(curve, mint, TOKEN_PROGRAM),
    address(MAYHEM, "mayhem-state", m), purse(agent, mint, TOKEN_2022),
    pool, purse(pool, mint, TOKEN_2022), purse(pool, mint, TOKEN_PROGRAM), purse(pool, WRAPPED, TOKEN_PROGRAM),
  ]
}

// ---- The server

const url = process.env.RPC_URL
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/** Asks the server. Gives `null` for a slot without a block. */
async function ask(method, params, patience = 60_000) {
  for (let turn = 0; ; turn++) {
    let why
    try {
      const answer = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(patience),
      })
      if (answer.ok) {
        const body = await answer.json()
        if (!body.error) return body.result
        if ([-32004, -32007, -32009].includes(body.error.code)) return null
        why = `${body.error.code} ${String(body.error.message).slice(0, 200)}`
      } else why = `HTTP ${answer.status}`
    } catch (e) {
      why = e.cause?.code ?? e.name
    }
    if (turn === 5) throw new Error(`${method}: ${why}`)
    await sleep(500 * 2 ** turn)
  }
}

/** Does something for every item, a few at a time. */
async function each(list, many, work) {
  let next = 0
  await Promise.all(Array.from({ length: many }, async () => {
    while (next < list.length) await work(list[next++])
  }))
}

/** Reads accounts into `into`, `size` with one question and `many` questions at a time. Gives the first and the last slot they were read in. */
async function fetchAccounts(keys, into, size = 100, many = 8) {
  const groups = []
  const missing = [...new Set(keys)].filter((k) => !into.has(k))
  for (let i = 0; i < missing.length; i += size) groups.push(missing.slice(i, i + size))
  let [from, to] = [Infinity, 0]
  await each(groups, many, async (group) => {
    const { context, value } = await ask("getMultipleAccounts", [group, { encoding: "base64", commitment: "confirmed" }], 300_000)
    from = Math.min(from, context.slot)
    to = Math.max(to, context.slot)
    value.forEach((v, i) => {
      if (v) into.set(group[i], { owner: v.owner, lamports: v.lamports, executable: v.executable, data: Buffer.from(v.data[0], "base64") })
    })
  })
  return [from, to]
}

// ---- What the blocks show

/** Reads a transaction as it stands in a block: its keys and the lookup tables it names. */
function readKeys(raw) {
  if (raw[0] === 0x81) return { keys: Array.from({ length: raw[41] }, (_, i) => to58(raw.subarray(42 + 32 * i, 74 + 32 * i))), tables: [] }
  let at = 0
  const number = () => {
    for (let n = 0, shift = 0; ; shift += 7) {
      const x = raw[at++] ?? 0
      n |= (x & 127) << shift
      if (x < 128) return n
    }
  }
  /** Goes on behind a list whose items are `size` bytes long. */
  const pass = (size) => {
    const items = number()
    at += items * size
  }
  const key = () => to58(raw.subarray(at, (at += 32)))
  pass(64)
  const young = raw[at] > 127
  at += young ? 4 : 3
  const keys = Array.from({ length: number() }, key)
  at += 32
  for (let left = number(); left; left--) {
    at++
    pass(1)
    pass(1)
  }
  const tables = []
  if (young) {
    for (let left = number(); left; left--) {
      tables.push(key())
      pass(1)
      pass(1)
    }
  }
  return { keys, tables }
}

/** The accounts of all transactions that touch pump.fun or PumpSwap, each with the wallets that paid for those, and the lookup tables. */
async function look(blocks, apart) {
  const users = new Map()
  const tables = new Map()
  const seen = { blocks: 0, transactions: 0 }
  const tip = await ask("getSlot", [{ commitment: "confirmed" }])
  const slots = Array.from({ length: blocks }, (_, i) => tip - i * apart)
  const asked = new Set()
  await each(slots, 4, async (slot) => {
    let block = null
    // A slot may have no block. Then one of those before it will do.
    for (let k = 0; k < 4 && !block; k++) {
      if (asked.has(slot - k)) return
      asked.add(slot - k)
      block = await ask("getBlock", [slot - k, { encoding: "base64", transactionDetails: "full", maxSupportedTransactionVersion: 1, rewards: false, commitment: "confirmed" }])
    }
    if (!block) return
    seen.blocks++
    for (const { transaction, meta } of block.transactions) {
      const { keys, tables: named } = readKeys(Buffer.from(transaction[0], "base64"))
      const every = [...keys, ...(meta?.loadedAddresses?.writable ?? []), ...(meta?.loadedAddresses?.readonly ?? [])]
      if (!every.includes(PUMP) && !every.includes(AMM)) continue
      seen.transactions++
      for (const k of every) {
        const who = users.get(k) ?? new Set()
        if (who.size < 2) who.add(keys[0])
        users.set(k, who)
      }
      for (const k of named) tables.set(k, (tables.get(k) ?? 0) + 1)
    }
  })
  return { users, tables, seen }
}

// ---- What is worth keeping

const starts = (account, hex) => account.data.subarray(0, 8).toString("hex") === hex
const isCurve = (a) => a.owner === PUMP && starts(a, "17b7f83760d8ac60")
const isPool = (a) => a.owner === AMM && starts(a, "f19a6d0411b16dbc") && a.data.length >= 243
const isToken = (a) => a.owner === TOKEN_PROGRAM || a.owner === TOKEN_2022
const isMint = (a) => isToken(a) && (a.data.length === 82 || a.data[165] === 1)

function writeSeed(path, accounts) {
  const file = openSync(path, "w")
  const head = Buffer.alloc(16)
  head.write("BLOODSVM")
  head.writeUInt32LE(1, 8)
  head.writeUInt32LE(accounts.size, 12)
  writeSync(file, head)
  let size = 16
  for (const [key, a] of accounts) {
    const front = Buffer.alloc(77)
    from58(key).copy(front, 0)
    from58(a.owner).copy(front, 32)
    front.writeBigUInt64LE(BigInt(a.lamports), 64)
    front[72] = a.executable ? 1 : 0
    front.writeUInt32LE(a.data.length, 73)
    const whole = Buffer.concat([front, a.data])
    // One call may write less than it is given.
    for (let done = 0; done < whole.length; ) done += writeSync(file, whole, done)
    size += whole.length
  }
  closeSync(file)
  return size
}

async function main() {
  const [path, ...rest] = process.argv.slice(2)
  const option = (name, otherwise) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : otherwise)
  if (!path || path.startsWith("--") || !url) {
    console.log("RPC_URL=<address> node seed.mjs <file to write> [--blocks 60] [--apart 500] [--coins <file> | --coins seen]")
    process.exit(1)
  }
  const { users, tables, seen } = await look(Number(option("--blocks", 60)), Number(option("--apart", 500)))
  console.log(`${seen.blocks} blocks, ${seen.transactions} transactions with pump.fun or PumpSwap, ${users.size} accounts in them, ${tables.size} lookup tables`)

  const read = new Map()
  const needed = new Set([...PROGRAMS, ...SYSVARS, ...settings()])
  await fetchAccounts([...needed, ...tables.keys(), ...users.keys()], read)

  // The fees of PumpSwap go to accounts for wrapped SOL that a trade cannot do without. Its settings name their owners.
  const config = read.get(address(AMM, "global_config"))
  if (config && config.data.length >= 899) {
    const owners = [57, 643].flatMap((at) => Array.from({ length: 8 }, (_, i) => at + 32 * i)).concat(Array.from({ length: 8 }, (_, i) => 385 + (i ? 1 + 32 * i : 0)))
    const purses = owners.map((at) => to58(config.data.subarray(at, at + 32))).filter((o) => o !== SYSTEM).flatMap((o) => [o, purse(o, WRAPPED, TOKEN_PROGRAM)])
    await fetchAccounts(purses, read)
    for (const k of purses) needed.add(k)
  }

  // The coins, and everything that is theirs.
  const coins = new Set()
  const homes = new Set()
  for (const [key, a] of read) {
    if (isPool(a)) { homes.add(key); coins.add(to58(a.data.subarray(43, 75))) }
    if (isCurve(a)) homes.add(key)
  }
  for (const [, a] of read) if (isToken(a) && !isMint(a) && a.data.length >= 72 && homes.has(to58(a.data.subarray(32, 64)))) coins.add(to58(a.data.subarray(0, 32)))
  for (const paid of [WRAPPED, USDC]) coins.delete(paid)
  const theirs = new Set([...coins].flatMap(coinParts))

  const kept = new Map()
  for (const [key, a] of read) {
    if (a.owner === NATIVE) continue
    if (!needed.has(key) && !tables.has(key)) {
      if (theirs.has(key) || homes.has(key) || isToken(a) && !isMint(a) && coins.has(to58(a.data.subarray(0, 32)))) continue
      // What only one wallet uses is worth keeping if it belongs to a program: many bots refuse to work for somebody they do not know.
      if ((a.owner === SYSTEM || isToken(a)) && (users.get(key)?.size ?? 0) < 2) continue
    }
    kept.set(key, a)
  }

  // The younger loader keeps the code of a program in an account of its own. Some have ten megabytes: a few at a time.
  const code = [...kept.values()].filter((a) => a.executable && a.owner === LOADER && a.data.length === 36).map((a) => to58(a.data.subarray(4, 36)))
  await fetchAccounts(code, kept, 1, 3)
  for (const k of needed) if (!kept.has(k)) console.log("nobody has made", k)

  if (rest.includes("--list")) {
    // The code follows from the programs.
    const names = [...kept.keys()].filter((k) => !code.includes(k)).sort()
    writeFileSync(path, names.join("\n") + "\n")
    console.log(`${names.length} addresses`)
    return
  }

  const choice = option("--coins", "")
  if (choice) {
    const wanted = choice === "seen" ? [...coins] : readFileSync(choice, "utf8").split(/\s+/).filter(Boolean)
    const parts = new Map()
    const [from, to] = await fetchAccounts(wanted.flatMap(coinParts), parts)
    for (const [key, a] of parts) kept.set(key, a)
    console.log(`${wanted.length} coins with ${parts.size} accounts, read in the slots ${from} to ${to}: run every block after ${to}`)
  }
  const size = writeSeed(path, kept)
  console.log(`${kept.size} accounts, ${[...kept.values()].filter((a) => a.executable).length} programs, ${(size / 1e6).toFixed(1)} MB`)
}

await main()
