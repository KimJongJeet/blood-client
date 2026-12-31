import assert from "node:assert/strict";
import test from "node:test";
import { MAYHEM_AGENT } from "../src/lib/forensics/known.ts";
import { KNOWN_FUNDERS } from "../src/lib/forensics-read.ts";
import { allOf, type Booked, caughtUp, countNow, type Did, found, fromMap, type Held, lockSays, matched, type One, type Owner, type Page, priceOf, profitOf, readBurns, readFirst, readHeld, readLine, readOldPages, readPosition, readSnipers, readTape, readTransfers, readWallets, type Row, sorted, spreadOf, timeOf, type View } from "../src/lib/holders-read.ts";
import { site } from "./site.ts";

const [A, B, C, POOL, FROM] = ["CkcJNUNHcoiayLHGD9436Lz9QSUwqDTvREtsANAHLj6Y", "EFAmoHKE5YekcoJHtLBenfGjcRQeG18T1ngBUxGwBsie", "6voV55NhP8eCq6Zbwrj1s6kXAic11aVYFy2dQ77DoRih", "HyMgQzmmG4TwUY59CXMPsdiPFsXbyeQHsrStH2bV5tx9", "FpwQQhQQoEaVu3WU2qZMfF1hx48YyfwsLoRgXG83E99Q"];
const TX = "5".repeat(88);
const SUPPLY = 1_000_000;
/** So many milliseconds a slot takes here. */
const PACE = 200;

const did = (some: Partial<Booked>): Booked => ({ holds: null, buys: 1, sells: 0, bought: 0, sold: 0, paid: 0, got: 0, part: false, entry: null, realized: null, first: null, last: null, tx: null, slot: null, received: 0, ...some });
const row = (address: string, coins: number, some: Partial<Row> = {}): Row => ({ address, place: 1, kind: "wallet", name: null, coins, sol: 1, did: null, from: null, came: null, marks: [], tied: null, ...some });
const known = (some: Partial<Did>): Did => ({ buys: 1, sells: 0, bought: 100, sold: 0, paid: 10, got: 0, part: false, entry: 100_000, realized: 0, first: null, last: null, tx: null, slot: null, received: 0, ...some });

test("the owners of a coin come with their amounts, and what is no holder keeps its name", () => {
  const holders = [
    { owner: POOL, amount: "400000000000", rank: null, lamports: 5, program: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", wallet: false, kind: "pool", name: "PumpSwap" },
    { owner: A, amount: "250500000000", rank: 1, lamports: 3_667_663_020, program: "11111111111111111111111111111111", wallet: true, kind: "wallet", name: null },
    { owner: B, amount: "0", rank: null, lamports: 0, kind: "wallet" },
    { owner: "nobody", amount: "5" },
    { owner: C, amount: "1000000", rank: 2, lamports: null, kind: "something new", name: null },
  ];
  const page = readHeld({ slot: 487_883_371, complete: true, decimals: 6, supply: "1000000000000", holderCount: 8_123, holders });
  assert.deepEqual([page?.supply, page?.count, page?.exact], [1_000_000, 8_123, true]);
  assert.deepEqual(page?.owners.map(({ address, coins, rank, lamports, kind, name }) => [address, coins, rank, lamports, kind, name]), [
    [POOL, 400_000, null, 5, "pool", "PumpSwap"],
    [A, 250_500, 1, 3_667_663_020, "wallet", null],
    [C, 1, 2, null, "vault", null],
  ]);
  for (const none of [null, {}, { slot: 1, decimals: 6, supply: "0", holders: [] }, { ok: false, error: "loading" }]) assert.equal(readHeld(none), null);
});

test("a lock says until when it holds, and one that nobody can read says nothing", () => {
  const DAY = 86_400;
  const NOW = Date.UTC(2027, 0, 10, 12) / 1000;
  const lock = (some: object) => readHeld({ slot: 1, decimals: 0, supply: "9", holders: [{ owner: A, amount: "5", kind: "locked", name: "Streamflow", contract: B, ...some }] })!.owners[0].lock;
  assert.deepEqual(lock({ until: NOW + 60, from: NOW + 59, cancelable: false }), { from: (NOW + 59) * 1000, until: (NOW + 60) * 1000, cancelable: false });
  assert.deepEqual([lock({ until: null, from: null, cancelable: null }), lock({})], [undefined, undefined]);
  const says = (some: object) => lockSays(lock(some)!, NOW * 1000);
  assert.equal(says({ until: NOW + 77 * DAY, from: NOW + 77 * DAY - 1, cancelable: false }), "Locked until Mar 28");
  assert.equal(says({ until: NOW + 400 * DAY, from: NOW + DAY, cancelable: true }), "Locked until Feb 14, 2028, bit by bit, can be ended before");
  assert.equal(says({ until: NOW - DAY }), "Free since Jan 9");
});

test("a coin of the last minutes is held by whom the engine says, and an older one by whom the state server says", () => {
  const NOW = 1_798_660_000;
  const owner = (address: string, coins: number, some: Partial<Owner> = {}): Owner => ({ address, coins, rank: null, lamports: 7, program: null, kind: "wallet", name: null, ...some });
  // The list lies 250 slots behind the engine, most of a minute.
  const held: Held = { slot: 487_900_000, at: (NOW - 50) * 1000, pace: PACE, exact: true, supply: SUPPLY, count: 2, owners: [owner(POOL, 500_000, { kind: "pool", name: "PumpSwap" }), owner(A, 90_000), owner(B, 10_000)] };
  const page = { whole: 1, at: NOW + 13, known: NOW, knownSlot: 487_900_250, supply: SUPPLY, wallets: [[C, 0, 60_000], [POOL, 1, 700_000], [A, 0, 0], [FROM, 3, 5]] };
  const young = caughtUp(held, page, (NOW - 300) * 1000, PACE);
  // A has sold everything since, and B is not there any more.
  assert.deepEqual(young?.owners.map(({ address, coins, kind, name, lamports }) => [address, coins, kind, name, lamports]), [[POOL, 700_000, "pool", "PumpSwap", 7], [C, 60_000, "wallet", null, null], [FROM, 5, "lock", null, null]]);
  assert.deepEqual([young?.exact, young?.count, young?.slot], [true, 1, 487_900_250]);
  // Before the state server has it, the engine is alone.
  assert.equal(caughtUp(null, page, (NOW - 20) * 1000, PACE)?.owners.length, 3);
  // What the engine has not seen from the first trade on, or what is older, stays as it was counted.
  for (const [answer, born] of [[page, NOW - 3_600], [{ ...page, whole: 0 }, NOW - 300], [null, NOW - 300], [page, 0], [{ ...page, wallets: [] }, NOW - 300]] as const) assert.equal(caughtUp(held, answer, born * 1000, PACE), held);
  assert.deepEqual([caughtUp(null, null, 0, PACE), caughtUp(null, page, (NOW - 3_600) * 1000, PACE)], [null, null]);
  // Nobody has traded it since it was counted, so the count is as good as new. When a slot was is only reckoned, so two seconds prove nothing.
  assert.equal(caughtUp(held, page, (NOW - 300) * 1000, PACE, (NOW - 100) * 1000), held);
  assert.equal(caughtUp(held, page, (NOW - 300) * 1000, PACE, (NOW - 52) * 1000)?.owners.length, 3);
  // They have more together than there is, so the books have missed a sale.
  assert.equal(caughtUp(held, { ...page, wallets: [...page.wallets, [B, 0, 300_000]] }, (NOW - 300) * 1000, PACE), held);
  // Without a measure of the slots nobody can tell when the list was made, but the page of the engine says how old the coin is by now.
  assert.deepEqual([caughtUp(held, page, (NOW - 300) * 1000, null)?.owners.length, caughtUp(held, page, (NOW - 700) * 1000, null)], [3, held]);
  // On a full page there is no room for everybody: those behind it stay, and whoever would stand before its last has sold.
  const many = Array.from({ length: 100 }, (_, i) => [`${"1".repeat(41)}${String(i + 10).replaceAll("0", "z")}`, 0, 20_000 - i]);
  const full = caughtUp(held, { ...page, supply: 2 * SUPPLY, wallets: many }, (NOW - 300) * 1000, PACE);
  assert.deepEqual([full?.owners.length, full?.owners.at(-1)?.address, full?.exact, full?.count], [101, B, false, null]);
});

test("everybody who asks for the holders within a few seconds gets the same ones, and a young coin has some at once", async () => {
  const MINT = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
  const NOW = Math.floor(Date.now() / 1000);
  const { load, asked } = site({
    [`/state/holders/${MINT}`]: () => new Response("", { status: 404 }),
    "/state/accounts": (body) => ({ slot: 5, exactSlot: 5, accounts: body.split("\n").filter(Boolean).map(() => ({ account: null, known: true, sure: true, slot: 5, stale: false })) }),
    [`/market/holders/${MINT}`]: () => ({ whole: 1, at: NOW, known: NOW, knownSlot: 487_900_250, supply: SUPPLY, wallets: [[A, 0, 60], [B, 0, 50]] }),
    [`/market/of/${MINT}`]: () => ({ at: NOW, since: 1, rows: [[MINT, "Blood", "BLOOD", NOW - 30]] }),
  });
  const { readHeldBy } = await load<{ readHeldBy: (mint: string) => Promise<Held | null> }>("lib/holders-server.ts");
  const [one, other] = await Promise.all([readHeldBy(MINT), readHeldBy(MINT)]);
  assert.equal(one, other);
  assert.deepEqual([one?.owners.map(({ address, coins }) => [address, coins]), one?.count, asked.get(`/market/holders/${MINT}`)], [[[A, 60], [B, 50]], 2, 1]);
});

test("pump.fun's agent is no holder, and one wallet does not wait until all are counted anew", async () => {
  const MINT = "6d5EjwgAMArSToGh8ZyBX6LfHAZX2drdm24aqAnNpump";
  const NOW = Math.floor(Date.now() / 1000);
  let holds = 60;
  const { load, asked } = site({
    [`/state/holders/${MINT}`]: () => new Response("", { status: 404 }),
    "/state/accounts": (body) => ({ slot: 5, exactSlot: 5, accounts: body.split("\n").filter(Boolean).map(() => ({ account: null, known: true, sure: true, slot: 5, stale: false })) }),
    [`/market/holders/${MINT}`]: () => ({ whole: 1, at: NOW, known: NOW, knownSlot: 487_900_250, supply: SUPPLY, price: 2, wallets: [[MAYHEM_AGENT, 0, 690_000, 5, 5, 5, 5, 1, 1, 0], [A, 0, holds, 30, 0, holds, 0, 2, 0, 0]] }),
    [`/market/traders/${MINT}`]: () => ({ whole: 1, at: NOW, supply: SUPPLY, price: 2, wallets: [] }),
    [`/market/forensics/${MINT}`]: () => ({ whole: 1, at: NOW, known: NOW, knownSlot: 487_900_250, birthSlot: 487_900_000, maker: A, wallets: [[A, holds, 487_900_000, 2, 0, 0]], funders: [], transfers: [] }),
    [`/market/of/${MINT}`]: () => ({ at: NOW, since: 1, rows: [[MINT, "Goat", "GOAT", NOW - 30]] }),
  });
  const { readPage, readOne } = await load<{ readPage: (mint: string, view: View, from: number) => Promise<Page | null>; readOne: (mint: string, wallet: string) => Promise<One | null> }>("lib/holders-page.ts");
  const read = () => readPage(MINT, { who: "holders", sort: "share", up: false, only: null, find: "" }, 0);
  const page = await read();
  assert.deepEqual([page?.count, page?.rows.map(({ address, place, coins }) => [address, place, coins]), page?.apart.map(({ kind, name }) => [kind, name])], [1, [[A, 1, 60]], [["agent", "Mayhem agent"]]]);
  assert.deepEqual([page?.spread.agent, page?.spread.top10.wallets, page?.marks.whale], [{ wallets: 1, share: 69 }, 1, { wallets: 0, share: 0 }]);
  // The count is out of date by now. It is read again, and nobody waits for it.
  const [clock, before] = [Date.now, asked.get(`/market/holders/${MINT}`)!];
  Date.now = () => clock() + 20_000;
  try {
    holds = 70;
    const one = await readOne(MINT, A);
    assert.deepEqual([one?.supply, one?.row?.address, one?.row?.coins, one?.row?.marks], [SUPPLY, A, 60, ["dev"]]);
    assert.ok(asked.get(`/market/holders/${MINT}`)! > before);
    assert.equal((await read())?.rows[0].coins, 70);
    assert.equal((await readOne(MINT, A))?.row?.coins, 70);
  } finally {
    Date.now = clock;
  }
});

test("a wallet has what lies in all of its accounts, and if those cannot be read, what the list says", async () => {
  // Three wallets as our servers answered on 31 December: one never had the account that others get for their first purchase, one has emptied it
  // and keeps its coins in another one, and one is so new that only this account is known.
  const MINT = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
  const PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
  const [ELSEWHERE, MOVED, NEW] = ["69vYDxC4tXsDvtxejT4ADVVBNe444hoYdf8CRW2pQ91J", "9nMQGTnaRD1e7BNp8wFyVA7HGZ9AbZ6oVcKwTwH48vhp", A];
  const { deriveAssociatedTokenAddress } = await import("../src/lib/blood-rpc.ts");
  const first = (wallet: string) => deriveAssociatedTokenAddress(wallet, MINT, PROGRAM);
  assert.equal(first(MOVED), "5R5XRGjD4sJqZ8kevgaLSWd4KxzP1sRMBiSNx7jB1pdG");
  const bytes = (size: number, coins: bigint, at: number) => {
    const data = Buffer.alloc(size);
    data.writeBigUInt64LE(coins, at);
    return data;
  };
  const coin = bytes(82, 956_129_663_230_184n, 36);
  coin.writeUInt8(6, 44);
  coin.writeUInt8(1, 45);
  const there = new Map([[MINT, coin], ["G7cJC7KqcBHSXnhMgtjA9npF6M81uviBFFc3w7bnt9YC", bytes(165, 837_503_651_927n, 64)], [first(MOVED), bytes(170, 0n, 64)], ["EnPiB4vpjYuU2Wg7FX1UDiaPgkzEeTwX1peQH46idJVV", bytes(165, 926_531_065_355n, 64)], [first(NEW), bytes(170, 5_000_000n, 64)]]);
  const filed: Record<string, string[]> = { [ELSEWHERE]: ["G7cJC7KqcBHSXnhMgtjA9npF6M81uviBFFc3w7bnt9YC"], [MOVED]: [first(MOVED), "EnPiB4vpjYuU2Wg7FX1UDiaPgkzEeTwX1peQH46idJVV"], [NEW]: [] };
  const holder = (owner: string, amount: string, rank: number | null) => ({ owner, amount, accounts: 1, wallet: true, program: "11111111111111111111111111111111", rank, lamports: 230_606_909, kind: "wallet", name: null });
  const SLOT = 487_967_197;
  let answers = true;
  const { load } = site({
    [`/state/holders/${MINT}`]: () => ({ mint: MINT, slot: 487_966_960, complete: true, decimals: 6, supply: "956129663230184", holderCount: 942, holders: [holder(MOVED, "926531065355", 116), holder(ELSEWHERE, "837503651927", 124)], next: null }),
    "/state/accounts": (body) => ({ slot: SLOT, exactSlot: 487_966_960, tip: SLOT, accounts: body.split("\n").filter(Boolean).map((address) => ({ slot: SLOT, known: true, sure: true, stale: false, exact: true, account: there.has(address) ? { lamports: 754_475, owner: PROGRAM, executable: false, space: there.get(address)!.length, dataBase64: there.get(address)!.toString("base64") } : null })) }),
    "/state/health": () => ({ snapshotReady: true }),
    "rpc getTokenAccountsByOwner": (params) => {
      const [owner, { mint }] = JSON.parse(params) as [string, { mint: string }];
      assert.equal(mint, MINT);
      return answers ? { context: { slot: 487_966_960 }, value: filed[owner].map((pubkey) => ({ pubkey, account: { data: [there.get(pubkey)!.toString("base64"), "base64"], owner: PROGRAM } })) } : new Response("", { status: 502 });
    },
  });
  const { readOne } = await load<{ readOne: (mint: string, wallet: string) => Promise<One | null> }>("lib/holders-page.ts");
  const has = async (wallet: string) => {
    const one = await readOne(MINT, wallet);
    return [one?.row?.coins, one?.slot];
  };
  assert.deepEqual([await has(ELSEWHERE), await has(MOVED), await has(NEW)], [[837_503.652, SLOT], [926_531.065, SLOT], [5, SLOT]]);
  // It has sold a part of it since the list was counted.
  there.set("EnPiB4vpjYuU2Wg7FX1UDiaPgkzEeTwX1peQH46idJVV", bytes(165, 26_531_000_000n, 64));
  assert.deepEqual(await has(MOVED), [26_531, SLOT]);
  // Nobody says which accounts it has, so the row of the list stands.
  answers = false;
  assert.deepEqual([await has(ELSEWHERE), await has(MOVED)], [[837_503.652, 487_966_960], [926_531.065, 487_966_960]]);
});

test("what the creator has comes out of the accounts in every place, whatever the engine's books still give it", async () => {
  // As our servers told it on the morning of 31 December: the creator had sold everything while the engine was away for two hours.
  const [MINT, MAKER, POOL, FIRST] = ["54XPNsstD7vv8TozX6cJQAnZMNyo36GpJy382ngapump", "FcSCwPNo9jEi6T2hpJyS6Qyf7gnbCQBMRp9j4EQq4G58", "9dp6pBoppCUeLMqBJzj112GbnvGYNCTEKdje3TyhyP9", "9NaE5Xe3hYBCMyrVJqSJzSviAh9yrgBsnrEyxPvyGk6P"];
  const [at, SLOT, supply] = [1_798_671_073, 487_966_660, 994_431_100];
  const books = [[POOL, 2, 979_997_300, 0, 0, 0, 0, 0, 0, 0], [MAKER, 0, 761_070_460, 5_032.774, 5_030.26, 793_100_000, 32_029_552, 1, 29, 1], [FIRST, 0, 5_169_419.5, 524.54114, 366.5666, 11_914_178, 6_744_758.5, 46, 3, 0]];
  const holder = (owner: string, amount: string, kind = "wallet") => ({ owner, amount, accounts: 1, wallet: kind === "wallet", program: "11111111111111111111111111111111", rank: null, lamports: 1_214_558_930, kind, name: null });
  const listed = (complete: boolean) => ({ mint: MINT, slot: SLOT, complete, decimals: 6, supply: "994431106135948", holderCount: 41, holders: [holder(POOL, "980037408570090", "pool"), holder(FIRST, "5169419334468")], next: null });
  const engine = {
    [`/market/of/${MINT}`]: () => ({ at, since: 1_798_453_281, sol: 59.88713, rows: [[MINT, "Maxcoin", "MAX", 1_798_601_641, 1.2114069e-6, 2.0228168e-8, supply, 134.13852, 94, 91.22516, 76.53325, 13.266663, 100, 1_798_601_641, POOL, null, MAKER, 17, 16, 0, 1_798_659_804]] }),
    [`/market/holders/${MINT}`]: () => ({ at, whole: 1, known: at, knownSlot: 487_966_948, holes: [], supply, price: 1.2114069e-6, wallets: books }),
  };
  const forensics = {
    [`/market/forensics/${MINT}`]: () => ({
      at, whole: 1, known: at, knownSlot: 487_966_950, holes: [], birthSlot: 487_645_872, maker: MAKER, supply, wallets: [[MAKER, 761_070_460, 487_645_872, 1, 29, 0, 1], [FIRST, 5_169_419.5, 487_759_292, 46, 3, 0, 0]], funders: [], transfers: [],
      safety: { mintable: false, freezable: false, mutable: false, transferFeePct: null, permanentDelegate: false, transferHook: false, defaultFrozen: false, closeAuthority: false, lockKind: "burned", locked: 100, lpMint: "LxSE95bQmbkQLXPMURLSfXS6fZZL8ZbRkrUtmthwLtH" },
    }),
  };
  /** What the risk says that the creator has, how often it warns of that, and what the map says. */
  const said = async (pages: Parameters<typeof site>[0]) => {
    const { get } = site(pages);
    const [{ body }, { body: map }] = [await get("safety/[mint]", { mint: MINT }), await get("forensics/[mint]", { mint: MINT })];
    return [body.devPct, (body.risks as { name: string }[]).filter(({ name }) => name.startsWith("Creator")).length, map.makerHeld ?? null];
  };
  assert.deepEqual(await said({ ...engine, ...forensics, [`/state/holders/${MINT}`]: () => listed(true) }), [0, 0, 0]);
  // There are more holders than the list names, so the creator is asked for alone.
  let times = 0;
  assert.deepEqual(await said({ ...engine, ...forensics, [`/state/holders/${MINT}`]: () => (times++ ? { ...listed(false), holders: [holder(MAKER, "9944311061359")] } : listed(false)) }), [1, 0, 1]);
  // While the state server says nothing, nobody knows it.
  assert.deepEqual(await said({ ...engine, ...forensics }), [null, 0, null]);

  // Where the engine has no page about who belongs together, the creator is counted all the same.
  const coin = Buffer.alloc(82);
  coin.writeBigUInt64LE(994_431_106_135_948n, 36);
  coin.writeUInt8(6, 44);
  coin.writeUInt8(1, 45);
  const account = (address: string) => (address === MINT ? { dataBase64: coin.toString("base64"), executable: false, lamports: 1, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", space: 82 } : null);
  const accounts = { "/state/accounts": (body: string) => ({ slot: SLOT, exactSlot: SLOT, accounts: body.split("\n").filter(Boolean).map((address) => ({ account: account(address), known: true, sure: true, slot: SLOT, stale: false })) }) };
  assert.deepEqual((await said({ ...engine, ...accounts, [`/state/holders/${MINT}`]: () => ({ ...listed(true), holders: [holder(MAKER, "9944311061359")] }) })).slice(0, 2), [1, 0]);
  assert.deepEqual((await said({ ...engine, ...accounts })).slice(0, 2), [null, 0]);
});

test("the map's holders stand in the list until it has come, without what is not known yet", () => {
  const bubble = (address: string, held: number | null, group: string | null = null) => ({ address, held, group }) as Parameters<typeof fromMap>[0]["bubbles"][number];
  const group = { id: "1", name: "Group 1", colour: "#3b82f6", proven: true, ties: ["tx"], wallets: [B, C] } as Parameters<typeof fromMap>[0]["groups"][number];
  const rows = fromMap({ bubbles: [bubble(A, 0.5), bubble(B, 4, "1"), bubble(C, 0, "1"), bubble(FROM, null)], places: [{ address: POOL, kind: "exchange", name: "Kraken", share: 2 }, { address: TX.slice(0, 44), kind: "pool", name: "PumpSwap", share: 9 }], groups: [group], maker: A, supply: SUPPLY });
  // An exchange is among them, but it is nobody's place.
  assert.deepEqual(rows.map(({ address, place, kind, coins, name, marks, tied, did }) => [address, place, kind, coins, name, marks, tied?.name, did]), [
    [B, 1, "wallet", 40_000, null, ["bundled", "linked", "whale"], "Group 1", null],
    [POOL, null, "vault", 20_000, "Kraken", [], undefined, null],
    [A, 2, "wallet", 5_000, null, ["dev"], undefined, null],
  ]);
});

test("an exchange and a program hold the coins of others: they have a name and no place, and what goes through them is no trade of theirs", async () => {
  const MINT = "DrC3PH4es5G8yDqyMeds9VV6x7qnvfZaZVEYSDp6pump";
  const NOW = Math.floor(Date.now() / 1000);
  const [BINANCE] = [...KNOWN_FUNDERS].find(([, { kind }]) => kind === "cex")!;
  // Nobody can have a key to this one, because it is not on the curve.
  const TILL = "FSUXyUKbTJ4A5Ccz5M6Uo4J2myc3RsDKTPU9vZwyeXru";
  const holder = (owner: string, coins: number, kind: string, rank: number | null) => ({ owner, amount: String(coins), rank, lamports: 5e9, program: "11111111111111111111111111111111", wallet: kind === "wallet", kind, name: null });
  const holders = [holder(TILL, 300_000, "program", 1), holder(POOL, 200_000, "pool", null), holder(BINANCE, 100_000, "wallet", 2), holder(A, 50_000, "wallet", 3), holder(B, 7_500, "wallet", 4)];
  const { load } = site({
    [`/state/holders/${MINT}`]: () => ({ mint: MINT, slot: 487_900_000, complete: true, decimals: 0, supply: String(SUPPLY), holderCount: 4, holders, next: null }),
    "/state/accounts": (body) => ({ slot: 5, exactSlot: 5, accounts: body.split("\n").filter(Boolean).map(() => ({ account: null, known: true, sure: true, slot: 5, stale: false })) }),
    [`/market/holders/${MINT}`]: () => ({ whole: 0, at: NOW, known: NOW, knownSlot: 487_900_250, supply: SUPPLY, price: 2, wallets: [[A, 0, 50_000, 30, 0, 50_000, 0, 2, 0, 0], [TILL, 0, 300_000, 900, 800, 700_000, 400_000, 90, 80, 0], [BINANCE, 0, 100_000, 5, 5, 5, 5, 1, 1, 0]] }),
    [`/market/traders/${MINT}`]: () => ({ whole: 0, at: NOW, supply: SUPPLY, price: 2, wallets: [[TILL, 0, 300_000, 900, 800, 700_000, 400_000, 90, 80, 0], [A, 0, 50_000, 30, 0, 50_000, 0, 2, 0, 0], [BINANCE, 0, 100_000, 5, 5, 5, 5, 1, 1, 0]] }),
  });
  const { readPage } = await load<{ readPage: (mint: string, view: View, from: number) => Promise<Page | null> }>("lib/holders-page.ts");
  const list = await readPage(MINT, { who: "holders", sort: "share", up: false, only: null, find: "" }, 0);
  assert.deepEqual(list?.rows.map(({ address, place, kind, name, marks, did }) => [address, place, kind, name, marks, did?.buys]), [
    [TILL, null, "vault", "Program", [], undefined],
    [BINANCE, null, "vault", "Binance", [], undefined],
    [A, 1, "wallet", null, ["whale"], 2],
    [B, 2, "wallet", null, [], undefined],
  ]);
  const { top10, exchanges, programs, pools, rest } = list!.spread;
  assert.deepEqual([list?.count, top10, exchanges, programs, pools, rest.wallets], [4, { wallets: 2, share: 5.75 }, { wallets: 1, share: 10 }, { wallets: 1, share: 30 }, { wallets: 1, share: 20 }, 0]);
  assert.deepEqual([list?.marks.whale, list?.apart.map(({ kind, name }) => [kind, name])], [{ wallets: 1, share: 5 }, [["program", "Program"], ["pool", "Pool"], ["exchange", "Binance"]]]);
  const traders = await readPage(MINT, { who: "traders", sort: "profit", up: false, only: null, find: "" }, 0);
  assert.deepEqual(traders?.rows.map(({ address, place }) => [address, place]), [[A, 1]]);
});

test("what the engine does not know of a wallet stays unknown and never becomes a zero", () => {
  const page = readWallets({
    at: 1_798_653_907, whole: 1, since: 1_798_453_281, price: 0.0002, maker: C,
    wallets: [null, { wallet: A, held: 100, buys: 3, sells: 0, bought: 100, sold: 0, paidUsd: 20, gotUsd: 0, part: 0, entryCap: 200_000, realizedUsd: 0, first: 1_798_600_000, last: null, received: 0, early: 1 }, { wallet: B, held: 5, buys: null, sells: null, part: 1 }],
    funders: [{ wallet: A, funder: FROM, sol: 6.9, at: 1_798_586_717, signature: null, children: 3 }, { wallet: FROM, funder: FROM }],
  });
  assert.deepEqual([page?.maker, page?.whole, page?.price, [...page!.early]], [C, true, 0.0002, [A]]);
  assert.deepEqual([page?.did.get(A)?.first, page?.did.get(A)?.last], [1_798_600_000_000, null]);
  assert.deepEqual([page?.did.get(B)?.buys, page?.did.get(B)?.paid, page?.did.get(B)?.part], [null, null, true]);
  assert.deepEqual([...page!.from.values()].map(({ wallet, by, sol, at, children }) => [wallet, by, sol, at, children]), [[A, FROM, 6.9, 1_798_586_717_000, 3]]);
  assert.equal(readWallets({ error: "no" }), null);
  // In a coin that is older than the books the zeros of the old page say nothing.
  const wallets = [[A, 0, 100, 0, 0, 0, 0, 0, 0, 0], [B, 0, 50, 10, 0, 40, 0, 2, 0, 2]];
  const older = readOldPages({ holders: { whole: 0, price: 1, wallets } }, PACE);
  assert.deepEqual([older?.did.has(A), older?.did.get(B)?.part], [false, true]);
  const whole = readOldPages({ holders: { whole: 1, price: 1, wallets }, forensics: { maker: A, wallets: [], funders: [[B, FROM, 1.5, 1_798_586_717, 9]] } }, PACE);
  assert.deepEqual([whole?.did.get(A)?.received, whole?.did.get(B)?.received, whole?.maker, whole?.from.get(B)?.by, [...whole!.early]], [100, 10, A, FROM, [B]]);
});

test("a profit is told only if the books and the chain agree, and of the coins that were bought", () => {
  const price = 0.3;
  // Bought for 10 cents each, and nothing sold: it is worth three times as much now.
  const held = { coins: 100, did: matched(did({ holds: 100, bought: 100, paid: 10 }), 100, SUPPLY) };
  assert.deepEqual([held.did.entry, held.did.part], [100_000, false]);
  const { open, all, percent } = profitOf(held, price, SUPPLY)!;
  assert.deepEqual([open, all, percent].map((n) => Math.round(n!)), [20, 20, 200]);
  // Half of it sold for 20 cents: five dollars are made, and ten more are open.
  const half = { coins: 50, did: matched(did({ holds: 50, bought: 100, paid: 10, sold: 50, got: 10, sells: 1 }), 50, SUPPLY) };
  const made = profitOf(half, price, SUPPLY)!;
  assert.deepEqual([made.realized, made.open, made.percent].map((n) => Math.round(n! * 10) / 10), [5, 10, 150]);
  // The chain says something else than the books: a block is missing in them.
  const missed = matched(did({ holds: 100, bought: 100, paid: 10 }), 40, SUPPLY);
  assert.deepEqual([missed.part, missed.entry, profitOf({ coins: 40, did: missed }, price, SUPPLY)], [true, null, null]);
  // Coins that came from somebody count for nothing, and once some are sold nobody knows which.
  const given = matched(did({ holds: 150, bought: 100, paid: 10, received: 50 }), 150, SUPPLY);
  assert.equal(Math.round(profitOf({ coins: 150, did: given }, price, SUPPLY)!.all!), 20);
  const mixed = matched(did({ holds: 100, bought: 100, paid: 10, received: 50, sold: 50, got: 9, sells: 1 }), 100, SUPPLY);
  assert.deepEqual([mixed.entry, profitOf({ coins: 100, did: mixed }, price, SUPPLY)], [100_000, null]);
  // Who got everything from others has bought nothing.
  assert.deepEqual([matched(did({ holds: 100, buys: 0, received: 100 }), 100, SUPPLY).entry, profitOf({ coins: 1, did: null }, price, SUPPLY)], [null, null]);
  assert.equal(profitOf(held, null, SUPPLY)?.all, null);
  // Without a market cap there is no money behind the price, and nobody's coins are worth anything that could be told.
  assert.deepEqual([{ price, cap: 300_000, supply: SUPPLY }, { price, cap: null, supply: SUPPLY }, { price, cap: null, supply: null }, null].map(priceOf), [price, null, price, null]);
});

test("the time of a slot is reckoned from the nearest one that is known", () => {
  const page = { at: 1_798_660_050, known: 1_798_660_000, knownSlot: 487_900_000, funders: [[A, FROM, 1, 1_798_500_000, 487_160_000], [B, FROM, 1, null, 487_899_999]] };
  assert.deepEqual([timeOf(487_900_010, page, PACE), timeOf(487_160_100, page, PACE)], [1_798_660_002_000, 1_798_500_020_000]);
  assert.equal(timeOf(5, {}, PACE), null);
  // Without a measure only those are known that somebody has seen.
  assert.deepEqual([timeOf(487_900_010, page, null), timeOf(487_160_000, page, null)], [null, 1_798_500_000_000]);
  // Who came when is told from the first trade of the coin on, and by no one if nobody saw that.
  const forensics = { ...page, whole: 1, birthSlot: 487_899_000, wallets: [[A, 5, 487_899_000], [B, 5, 487_899_212], [C, 5, null]] };
  assert.deepEqual([...readOldPages({ forensics }, PACE)!.came], [[A, 0], [B, 212]]);
  assert.equal(readOldPages({ forensics: { ...forensics, birthSlot: 0 } }, PACE)!.came.size, 0);
});

test("how long a slot takes is measured by our own node, once for everybody", async () => {
  const minutes = (count: number) => Array.from({ length: count }, (_, i) => ({ numSlots: i % 2 ? 270 : 280, samplePeriodSecs: 60, slot: 1 }));
  let answer: unknown = minutes(30);
  const { load, asked } = site({ "rpc getRecentPerformanceSamples": () => answer });
  const { slotPace } = await load<{ slotPace: () => Promise<number | null> }>("lib/slot-pace.ts");
  const times = () => asked.get("rpc getRecentPerformanceSamples");
  // Half an hour is not enough to tell.
  assert.deepEqual([await slotPace(), await slotPace(), times()], [null, null, 1]);
  const clock = Date.now;
  try {
    Date.now = () => clock() + 10_000;
    answer = minutes(600);
    assert.deepEqual([...(await Promise.all([slotPace(), slotPace()])), times()], [60_000 / 275, 60_000 / 275, 2]);
    // While nobody answers, the last measure stands.
    Date.now = () => clock() + 3_600_000;
    answer = new Response("", { status: 502 });
    assert.equal(await slotPace(), 60_000 / 275);
    assert.equal(times(), 3);
  } finally {
    Date.now = clock;
  }
});

test("the first buyers stand in the order in which they came, whatever they still have", async () => {
  const MINT = "WNftggSSoaeYkpA3E3yiGL8qJLYGSD7RzKWhd8kpump";
  const NOW = Math.floor(Date.now() / 1000);
  const trade = (n: number, at: number, buy: number, wallet: string) => [n, TX, NOW - 60 + at, buy, 5, 1, 9, 0.5, wallet, 0];
  const tape = [trade(3, 12, 1, B), trade(2, 1, 0, A), trade(1, 1, 1, C), trade(0, 0, 1, A)];
  const { came, did } = readFirst([{ whole: 1, trades: tape }, { whole: 1, trades: [trade(100, 40, 1, FROM)] }, null]);
  assert.deepEqual([...came], [[A, { slots: null, ms: 0, turn: 1 }], [C, { slots: null, ms: 1_000, turn: 2 }], [B, { slots: null, ms: 12_000, turn: 3 }], [FROM, { slots: null, ms: 40_000, turn: 4 }]]);
  // It does not begin with the first trade, or only with the first that the engine has seen, so nobody knows who was before them.
  for (const page of [{ whole: 1, trades: tape.slice(0, 3) }, { whole: 0, trades: tape }]) assert.deepEqual(readFirst([page]), { came: new Map(), did: new Map() });
  // What they did afterwards is on other pages, so these are the least sums.
  const { buys, sells, paid, got, bought, holds, part, first } = did.get(A)!;
  assert.deepEqual([buys, sells, paid, got, bought, holds, part, first], [1, 1, 5, 5, 9, 0, true, (NOW - 60) * 1000]);

  // A million of them with six decimals. Nobody else has an account.
  const coin = Buffer.alloc(82);
  coin.writeBigUInt64LE(BigInt(SUPPLY * 1e6), 36);
  coin.writeUInt8(6, 44);
  coin.writeUInt8(1, 45);
  const account = (address: string) => (address === MINT ? { dataBase64: coin.toString("base64"), executable: false, lamports: 1, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", space: 82 } : null);
  // It is a minute old, so nobody has filed an account of it yet.
  let filed: unknown[] = [];
  const { load } = site({
    [`/state/holders/${MINT}`]: () => new Response("", { status: 404 }),
    "/state/accounts": (body) => ({ slot: 5, exactSlot: 5, accounts: body.split("\n").filter(Boolean).map((address) => ({ account: account(address), known: true, sure: true, slot: 5, stale: false })) }),
    "/state/health": () => ({ snapshotReady: true }),
    "rpc getProgramAccountsV2": () => ({ context: { slot: 5 }, value: { accounts: filed } }),
    "rpc getRecentPerformanceSamples": () => Array.from({ length: 60 }, () => ({ numSlots: 300, samplePeriodSecs: 60 })),
    [`/market/holders/${MINT}`]: () => ({ whole: 1, at: NOW, known: NOW, knownSlot: 487_900_250, supply: SUPPLY, price: 2, wallets: [[B, 0, 60, 30, 0, 60, 0, 2, 0, 0]] }),
    [`/market/traders/${MINT}`]: () => ({ whole: 1, at: NOW, supply: SUPPLY, price: 2, wallets: [[A, 0, 0, 5, 9, 50, 50, 1, 1, 1]] }),
    // The page about forensics knows the slot of two of them. One was in the first block, and so was the one before it.
    [`/market/forensics/${MINT}`]: () => ({ whole: 1, at: NOW, known: NOW, knownSlot: 487_900_250, birthSlot: 487_900_000, maker: A, wallets: [[C, 0, 487_900_000, 1, 1, 0], [B, 60, 487_900_062, 2, 0, 0]], funders: [], transfers: [] }),
    [`/market/trades/${MINT}/100`]: () => ({ whole: 1, trades: tape }),
    [`/market/of/${MINT}`]: () => ({ at: NOW, since: 1, rows: [[MINT, "New", "NEW", NOW - 60]] }),
  });
  const { readPage } = await load<{ readPage: (mint: string, view: View, from: number) => Promise<Page | null> }>("lib/holders-page.ts");
  const page = await readPage(MINT, { who: "early", sort: "came", up: false, only: null, find: "" }, 0);
  assert.deepEqual(page?.rows.map(({ address, place, coins, came }) => [address, place, coins, came]), [
    [A, 1, 0, { slots: 0, ms: 0, turn: 1 }],
    [C, 2, 0, { slots: 0, ms: 0, turn: 2 }],
    [B, 3, 60, { slots: 62, ms: 12_400, turn: 3 }],
  ]);
  // Once the accounts are filed, somebody may have it in one that nobody looked at. While nobody tells which, there is no list of them.
  filed = [{ pubkey: FROM, account: { data: [Buffer.alloc(40, 1).toString("base64"), "base64"], owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" } }];
  await assert.rejects(readPage(MINT, { who: "early", sort: "came", up: false, only: null, find: "" }, 0), /cannot be read right now/);
  assert.equal((await readPage(MINT, { who: "holders", sort: "share", up: false, only: null, find: "" }, 0))?.rows.length, 1);
});

test("the new pages of the engine tell what they know, and what they do not know stays unknown", () => {
  // Rows of real answers: a sniper of the launch, one whose books lack where most of its coins came from, and one of an older coin.
  const page = {
    at: 1_798_638_944, since: 1_798_636_947, whole: 1, known: 1_798_638_944, knownSlot: 487_818_589, maker: "3E5LMioKbMzGX78VrsCv64BJA8pa4PyzPjDySnkBDiB6", supply: 1e9, price: 0.000097912525, launch: { slot: 487_811_096, at: 1_798_637_326 },
    wallets: [
      { wallet: A, held: 37_432_680, buys: 1, sells: 4, bought: 39_055_100, sold: 1_622_417.5, paidUsd: 130.66187, gotUsd: 122.98289, part: 0, entryCap: 3_345.5776, realizedUsd: 117.55496, openUsd: 3_539.8943, first: 1_798_637_326, firstSlot: 487_811_096, last: 1_798_638_718, received: 0, gave: 0, early: 1, maker: 0, groups: ["487811096.294.bundle"] },
      { wallet: B, held: 37_353_070, buys: 1, sells: 2, bought: 1_274, sold: 51_181_464, paidUsd: 0.1, gotUsd: 300, part: 0, realizedUsd: 299, first: 1_798_637_330, firstSlot: 487_811_115, last: 1_798_638_000, received: 0, gave: 0, early: 0 },
      { wallet: C, held: 99_502_490, buys: null, sells: null, bought: null, sold: null, paidUsd: null, gotUsd: null, part: 1, firstSlot: 487_808_888, received: 0, gave: 0, early: 0 },
    ],
    funders: [],
    transfers: [],
  };
  const known = readWallets(page)!;
  assert.deepEqual([[...known.came], [...known.early]], [[[A, 0], [B, 19], [C, 0]], [A]]);
  const sniper = { coins: 37_432_682.5, did: matched(known.did.get(A)!, 37_432_682.5, 1e9) };
  assert.equal(Math.round(profitOf(sniper, page.price, 1e9)!.all!), Math.round(117.55 + 3_539.89));
  // Nobody saw where most of these came from, so nobody can say what was made with them.
  const strange = { coins: 37_353_070, did: matched(known.did.get(B)!, 37_353_070, 1e9) };
  assert.deepEqual([Math.round(strange.did.received! / 1e6), profitOf(strange, page.price, 1e9)], [89, null]);
  assert.deepEqual([known.did.get(C)?.buys, known.did.get(C)?.received], [null, 0]);
});

test("where a trade has escaped, only those are told a profit whose coins add up", () => {
  // Rows of a real answer about such a coin: one gave away what it did not sell, one sold more than anybody saw it buy, and one bought
  // coins that went nobody knows where. Of the last two the engine was away for some minutes, and does not know what they have.
  const one = (wallet: string, some: object) => ({ wallet, held: 0, part: 1, received: 0, gave: 0, first: 1_798_669_051, last: 1_798_669_313, ...some });
  const { did } = readWallets({ whole: 1, wallets: [
    one(A, { buys: 2, sells: 4, bought: 20_604_166, sold: 14_689_285, paidUsd: 48.78, gotUsd: 224.8, entryCap: 2_367.5, realizedUsd: 190.02, received: 0, gave: 5_914_881 }),
    one(B, { buys: 2, sells: 12, bought: 12_506_446, sold: 12_599_333, paidUsd: 75.12, gotUsd: 171.56, entryCap: 6_006.8, realizedUsd: 96.44 }),
    one(C, { buys: 1, sells: 1, bought: 10_000_000, sold: 4_000_000, paidUsd: 50, gotUsd: 40, entryCap: 5_000, realizedUsd: 20 }),
    one(POOL, { held: null, buys: 7, sells: 3, bought: 443_965.72, sold: 268_507.72, paidUsd: 202.44342, gotUsd: 122.233246, entryCap: 455_988.84, realizedUsd: -0.20328178 }),
    one(FROM, { held: null, buys: 5, sells: 5, bought: 662_386.5, sold: 499_256.34, received: 872_583, paidUsd: 251.47906, gotUsd: 141.35474, entryCap: 379_656.1, realizedUsd: -48.19097 }),
  ], funders: [] })!;
  const told = ([[A, 0], [B, 0], [C, 0], [POOL, 175_458], [POOL, 175_000], [FROM, 1_035_713.16]] as const).map(([wallet, coins]) => matched(did.get(wallet)!, coins, 1e9));
  assert.deepEqual(told.map(({ part, entry, realized }) => [part, entry, realized]), [
    [true, 2_367.5, 190.02],
    [true, null, null],
    [true, null, null],
    [true, 455_988.84, -0.20328178],
    [true, null, null],
    // Some of these came without a purchase, and nobody can say which ones went.
    [true, 379_656.1, null],
  ]);
});

test("what one wallet did is put together from the pages that tell a part of it", () => {
  const books = { whole: true, when: (slot: number | null) => slot && slot * 1_000 };
  const position = (some: Partial<Record<number, number>> = {}, mint = C) => ({ positions: [[TX, "OTHER"], Object.assign([mint, "SOCK", "Sock", 60, 90, 100, 60, 50, 2, 1, 0, 487_900_000, 0], some)] });
  const tape = readTape({ trades: [[3, TX, 1_798_660_300, 0, 60, 1, 40, 1.5, A], [2, TX, 1_798_660_200, 1, 70, 1, 60, 1.2, A], [1, "first", 1_798_660_100, 1, 30, 1, 40, 0.75, A]] });
  const sum = readPosition(position(), C, books);
  assert.deepEqual([sum?.holds, sum?.paid, sum?.got, sum?.buys, sum?.sells, sum?.bought, sum?.gain], [60, 100, 60, 2, 1, null, { usd: 50, percent: 50 }]);
  // All of its trades are on the tape, so it is known how many coins it bought.
  const all = allOf(undefined, sum, tape);
  assert.deepEqual([all?.bought, all?.sold, all?.tx, all?.first, all?.last, all?.received], [100, 40, "first", 487_900_000_000, 1_798_660_300_000, 0]);
  // One of them is missing there: the sums stay, and how many coins it were nobody knows.
  const lacks = allOf(undefined, sum, tape.slice(0, 2));
  assert.deepEqual([lacks?.bought, lacks?.paid, lacks?.last], [null, 100, 1_798_660_300_000]);
  // It has more than it bought and still has: the rest came without a trade, and what those coins cost nobody can say.
  const given = allOf(undefined, readPosition(position({ 3: 75, 7: 20 }), C, books), tape);
  assert.deepEqual([given?.received, given?.gain], [15, null]);
  // In a coin that is older than the books, zeros say nothing.
  assert.equal(readPosition(position({ 8: 0, 9: 0 }), C, { ...books, whole: false }), null);
  assert.deepEqual([readPosition(position(), A, books), allOf(undefined, null, [])], [null, undefined]);
});

test("in an older coin a profit is told if all that somebody has was bought since the books begin", () => {
  const books = did({ holds: 60, buys: 2, sells: 1, bought: 100, sold: 40, paid: 100, got: 60, part: true, received: null });
  const all = matched(books, 60, SUPPLY);
  assert.deepEqual([all.entry, all.realized, all.part], [SUPPLY, 20, true]);
  // He had some before: what he paid for them stands nowhere.
  const more = matched({ ...books, holds: 90 }, 90, SUPPLY);
  assert.deepEqual([more.entry, more.realized, more.part], [null, null, true]);
  // Whoever traded after he was counted has other coins by now, which says nothing against his books. What he has made is told by them:
  // 20 dollars with the 40 that he sold for 1.50 each, and 60 more with those that are left.
  const at = 1_798_660_000_000;
  const sold = did({ holds: 60, bought: 100, sold: 40, paid: 100, got: 60, sells: 1, last: at + 5_000 });
  const since = matched(sold, 100, SUPPLY, at);
  assert.deepEqual([since.part, since.paid, since.left, profitOf({ coins: 100, did: since }, 2, SUPPLY)], [false, 100, 60, { realized: 20, open: 60, all: 80, percent: 80 }]);
  // The same after he has bought: the list has 60 of them, and he has a hundred.
  const again = matched(did({ holds: 100, bought: 100, paid: 100, last: at + 5_000 }), 60, SUPPLY, at);
  assert.deepEqual(profitOf({ coins: 60, did: again }, 2, SUPPLY)?.all, 100);
  // Whoever has not traded since then lacks something, and so does everybody whose books do.
  for (const [one, coins] of [[{ ...sold, last: at - 60_000 }, 100], [{ ...sold, part: true }, 100], [{ ...sold, holds: null }, 60]] as const) assert.deepEqual([matched(one, coins, SUPPLY, at).part, matched(one, coins, SUPPLY, at).entry], [true, null]);
});

test("where nobody knows the dollars there are none, and no zeros either", () => {
  // A coin that trades against another one, by the old pages: one has bought, and the other has sold all of it.
  const wallets = [[A, 0, 60, 0, 0, 60, 0, 1, 0, 0], [B, 0, 0, 0, 0, 40, 40, 1, 1, 0]];
  const old = readOldPages({ holders: { whole: 1, price: 0, wallets } }, PACE)!;
  const sums = [...old.did.values()].map(({ paid, got, bought, sold }) => [paid, got, bought, sold]);
  assert.deepEqual([old.price, sums], [null, [[null, 0, 60, 0], [null, null, 40, 40]]]);
  const gone = matched(old.did.get(B)!, 0, SUPPLY);
  assert.deepEqual([gone.entry, gone.realized, gone.part, profitOf({ coins: 0, did: gone }, null, SUPPLY)], [null, null, false, null]);
  const tape = readTape({ trades: [[1, TX, 1_798_660_100, 1, 0, 0.7, 60, 0, A]] });
  assert.deepEqual([allOf(undefined, null, tape)?.paid, allOf(undefined, null, tape)?.bought], [null, 60]);
});

test("of a coin whose market the engine does not read, what somebody did in a small pool is the least, and a group that nobody looked for is not none", async () => {
  const MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
  const NOW = Math.floor(Date.now() / 1000);
  const holder = (owner: string, coins: number, rank: number) => ({ owner, amount: String(coins), rank, lamports: 5e9, program: "11111111111111111111111111111111", wallet: true, kind: "wallet", name: null });
  const page = async (hollow: number) => {
    const row = [MINT, "Jupiter", "JUP", 0, 0.5, 0.01, SUPPLY, 3_000, null, null, null, null, null, 0, null, null, null, 0, 0, 0, NOW, [], [], [], [], [], NOW, 5, 0, hollow, 0];
    const { load } = site({
      [`/state/holders/${MINT}`]: () => ({ mint: MINT, slot: 487_900_000, complete: true, decimals: 0, supply: String(SUPPLY), holderCount: 2, holders: [holder(A, 60, 1), holder(B, 5, 2)], next: null }),
      "/state/accounts": (body) => ({ slot: 5, exactSlot: 5, accounts: body.split("\n").filter(Boolean).map(() => ({ account: null, known: true, sure: true, slot: 5, stale: false })) }),
      [`/market/of/${MINT}`]: () => ({ at: NOW, since: NOW - 90_000, rows: [row] }),
      [`/market/holders/${MINT}`]: () => ({ whole: 0, at: NOW, since: NOW - 90_000, known: NOW, knownSlot: 487_900_250, supply: SUPPLY, price: 0.5, wallets: [[A, 0, 60, 40, 30, 100, 40, 2, 1, 0]] }),
    });
    const { readPage } = await load<{ readPage: (mint: string, view: View, from: number) => Promise<Page | null> }>("lib/holders-page.ts");
    return readPage(MINT, { who: "holders", sort: "share", up: false, only: null, find: "" }, 0);
  };
  const [small, all] = [await page(1), await page(0)];
  assert.deepEqual([small, all].map((one) => [one?.rows[0].did?.paid, one?.rows[0].did?.part, one?.rows[0].did?.entry, one?.since]), [[40, true, null, null], [40, true, 400_000, (NOW - 90_000) * 1000]]);
  assert.deepEqual(Object.keys(small!.marks), ["whale"]);
});

test("the spread counts people from the largest down, and pools and locks apart", () => {
  const rows = Array.from({ length: 120 }, (_, i) => ({ coins: i < 10 ? 20_000 : 1_000 }));
  const spread = spreadOf(rows, [{ address: POOL, kind: "pool", name: "PumpSwap", coins: 100_000 }, { address: C, kind: "burn", name: "Burned", coins: 50_000 }, { address: MAYHEM_AGENT, kind: "agent", name: "Mayhem agent", coins: 20_000 }, { address: A, kind: "exchange", name: "Kraken", coins: 30_000 }, { address: B, kind: "program", name: "Program", coins: 10_000 }], SUPPLY, 5_000);
  assert.deepEqual(Object.fromEntries(Object.entries(spread).map(([name, { wallets, share }]) => [name, [wallets, Math.round(share * 10) / 10]])), { top10: [10, 20], top50: [40, 4], top100: [50, 5], rest: [4_900, 50], exchanges: [1, 3], programs: [1, 1], pools: [1, 10], agent: [1, 2], locked: [1, 5] });
});

test("a list goes in every order, and what nobody knows stands at its end", () => {
  const step = (wallet: string, by: string) => ({ wallet, by, label: null, kind: null, sol: 1, at: null, tx: null, children: null });
  const rows = [
    row(A, 300, { place: 1 }),
    row(B, 200, { place: 2, sol: 0.5, did: known({ paid: 50, bought: 200, entry: 250_000, first: 2_000 }), from: step(B, FROM) }),
    row(C, 100, { place: 3, sol: 9, did: known({ paid: 10, bought: 100, entry: 100_000, first: 1_000 }), from: step(C, FROM) }),
    row(POOL, 50, { place: 4, sol: null, did: known({ paid: 70, bought: 50, entry: 1_400_000, first: 3_000, part: true }), from: step(POOL, A) }),
  ];
  const order = (sort: Parameters<typeof sorted>[1]["sort"], up = false) => sorted(rows, { sort, up }, 0.3, SUPPLY).map(({ place }) => place);
  assert.deepEqual(order("share"), [1, 2, 3, 4]);
  assert.deepEqual(order("share", true), [4, 3, 2, 1]);
  assert.deepEqual(order("bought"), [4, 2, 3, 1]);
  assert.deepEqual(order("bought", true), [3, 2, 4, 1]);
  // 20 dollars, 10 dollars, and a loss.
  assert.deepEqual(order("profit"), [3, 2, 4, 1]);
  // Whoever came first has held it longest, unless something of it is missing.
  assert.deepEqual(order("held"), [3, 2, 1, 4]);
  assert.deepEqual(order("sol"), [3, 1, 2, 4]);
  // Two that were paid by the same one stand together.
  assert.deepEqual(order("from"), [2, 3, 4, 1]);
  // Whoever is known to have sold nothing has sold the least. Of the others whose trades are not all there, nobody knows it.
  const sales = [{ sells: 2, sold: 5, got: 8 }, { sells: 0, got: 0 }, { sells: 0, got: 0, part: true }, { buys: 0, paid: 0, sells: 1, sold: 1, got: 2, part: true }].map((some, i) => row([A, B, C, POOL][i], 9 - i, { place: i + 1, did: known(some) }));
  const both = (sort: "sold" | "bought") => [false, true].map((up) => sorted(sales, { sort, up }, 0.3, SUPPLY).map(({ place }) => place));
  assert.deepEqual(both("sold"), [[1, 4, 2, 3], [2, 4, 1, 3]]);
  assert.deepEqual(both("bought").map((order) => order[3]), [4, 4]);
  // The first buyers in their order, then the first block, those who came "at once", and the others by their block.
  const came = [{ slots: 4, ms: 866, turn: null }, null, { slots: 0, ms: 0, turn: null }, null, { slots: 0, ms: 0, turn: 1 }].map((some, i) => row([A, B, C, POOL, FROM][i], 1, { place: i + 1, came: some, marks: i === 1 ? ["sniper"] : [] }));
  assert.deepEqual(sorted(came, { sort: "came", up: false }, 0.3, SUPPLY).map(({ place }) => place), [5, 3, 2, 1, 4]);
});

test("coins that somebody burned are gone without a sale, and the books still add up", () => {
  const one = { wallet: A, held: 60, buys: 2, sells: 1, bought: 100, sold: 10, paidUsd: 10, gotUsd: 2, received: 0, gave: 5, burned: 25, part: 0, first: 1_798_600_000, last: 1_798_600_100 };
  const page = { whole: 1, wallets: [one, { ...one, wallet: B, held: 85, burned: 0 }, { ...one, wallet: C, held: null, part: 1 }], funders: [], burned: [{ wallet: A, coins: 25, times: 2, slot: 487_000_000, at: 1_798_600_050, signature: TX }] };
  const { did } = readWallets(page)!;
  assert.deepEqual([A, B, C].map((wallet) => [did.get(wallet)?.burned, did.get(wallet)?.received, did.get(wallet)?.holds]), [[25, 0, 60], [undefined, 0, 85], [25, 0, 60]]);
  assert.deepEqual([A, C].map((wallet) => matched(did.get(wallet)!, 60, SUPPLY).entry), [100_000, 100_000]);
  assert.deepEqual([readBurns(page, null), readBurns({}, null)], [[{ wallet: A, at: 1_798_600_050_000, tx: TX }], []]);
});

test("a wallet is found by any part of its address", () => {
  const rows = [row(A, 3), row(B, 2), row(C, 1, { name: "Squads" })];
  assert.deepEqual(found(rows, " EFAm ").map(({ address }) => address), [B]);
  assert.deepEqual(found(rows, "squa").map(({ address }) => address), [C]);
  assert.deepEqual(found(rows, "ckcj").map(({ address }) => address), [A]);
  assert.deepEqual([found(rows, "").length, found(rows, "zzzz").length], [3, 0]);
});

test("marks, the line of the holders and coins that were passed on", () => {
  // No number means that nobody knows, and not that there is nobody. But who is named was there.
  assert.deepEqual([{ count: 2, wallets: [A, "x"] }, { count: 0, wallets: [] }, { count: null, wallets: [B] }, { count: null, wallets: [] }, null].map((early) => readSnipers({ early })), [[A], [], [B], null, null]);
  // The engine has a point for every minute in which the coin was traded. Of a longer silence it knows nothing.
  const line = { at: 1_798_604_000, holders: 5, hour: 3, day: 9, points: [[1_798_590_000, 3], [1_798_600_000, 4]] };
  assert.deepEqual([readLine({ ...line, points: [...line.points, [1_798_603_980, 5]] }), readLine(line), readLine({ ...line, holders: null }), readLine({})], [{ hour: 2, day: -4 }, { hour: null, day: -4 }, { hour: null, day: null }, { hour: null, day: null }]);
  // The list is counted now and then, and the engine goes on all the time.
  assert.deepEqual([countNow({ count: 945, books: 990 }, 992), countNow({ count: 945, books: null }, 992), countNow({ count: 945, books: 990 }, null), countNow({ count: null, books: 990 }, 992), countNow({ count: 1, books: 9 }, 5), countNow({ count: 945 }, 992)], [947, 945, 945, 992, 0, 945]);
  assert.deepEqual(readTransfers({ known: 1_798_600_100, knownSlot: 487_000_010, transfers: [[A, B, 5, 487_000_000], [A, A, 5], { from: B, to: C, coins: 7, at: 1_798_600_000, signature: TX }] }, PACE), [
    { from: A, to: B, coins: 5, at: 1_798_600_098_000, tx: null },
    { from: B, to: C, coins: 7, at: 1_798_600_000_000, tx: TX },
  ]);
});
