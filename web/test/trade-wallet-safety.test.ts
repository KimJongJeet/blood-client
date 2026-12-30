// People keep money in the Instant Wallet, and this browser may hold the only copy of its key. Each test here is a way in
// which that copy, or the way to it, could get lost.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, test } from "node:test";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import * as page from "../src/lib/trade-wallet.ts";

type Page = typeof page;
type Entry = page.EncryptedWalletEnvelope;

const SLOT = page.INSTANT_STORAGE_KEY;
const FIRST_SLOT = page.LEGACY_INSTANT_STORAGE_KEY;
const PASS = "right-pass-1";
const OTHER_PASS = "other-pass-2";

// ---------------------------------------------------------------------------
// A browser with tabs. Every tab runs a copy of the page's code of its own, so each has its own open wallet.
// ---------------------------------------------------------------------------

type Listener = (event: { key: string | null; newValue: string | null }) => void;

const here = new AsyncLocalStorage<object>();
Object.defineProperty(globalThis, "window", { configurable: true, get: () => here.getStore() });
let opened = 0;

class Browser {
  readonly stored = new Map<string, string>();
  readonly tabs: Tab[] = [];
  /** Stands in for the browser's own saving. */
  save = (key: string, value: string | null): void => {
    if (value === null) this.stored.delete(key);
    else this.stored.set(key, value);
  };
  read = (key: string): string | null => this.stored.get(key) ?? null;

  constructor(slot?: string, first?: string) {
    if (slot !== undefined) this.stored.set(SLOT, slot);
    if (first !== undefined) this.stored.set(FIRST_SLOT, first);
  }

  async open(): Promise<Tab> {
    const tab = new Tab(this, (await import(`../src/lib/trade-wallet.ts?tab=${++opened}`)) as Page);
    this.tabs.push(tab);
    return tab;
  }

  get slot(): string | null {
    return this.stored.get(SLOT) ?? null;
  }

  /** The person clears the data of the site while the page is open. */
  clear(): void {
    this.stored.clear();
    for (const tab of this.tabs) tab.hear(null, null);
  }
}

class Tab {
  private readonly listeners: Listener[] = [];
  /** Whether the browser would ask before it closes this tab. */
  asksBeforeClosing = false;
  private readonly window: object;
  private readonly browser: Browser;
  private readonly page: Page;

  constructor(browser: Browser, code: Page) {
    this.browser = browser;
    this.page = code;
    const write = (key: string, value: string | null) => {
      const before = browser.read(key);
      browser.save(key, value);
      if (browser.read(key) === before) return;
      for (const tab of browser.tabs) if (tab !== this) tab.hear(key, value);
    };
    this.window = {
      location: { origin: "https://bloodclient.app", host: "bloodclient.app" },
      addEventListener: (name: string, listener: Listener) => {
        if (name === "storage") this.listeners.push(listener);
        if (name === "beforeunload") this.asksBeforeClosing = true;
      },
      removeEventListener: (name: string) => {
        if (name === "beforeunload") this.asksBeforeClosing = false;
      },
      localStorage: {
        getItem: (key: string) => browser.read(key),
        setItem: (key: string, value: string) => write(key, String(value)),
        removeItem: (key: string) => write(key, null),
      },
    };
  }

  /** Something that happens in this tab. */
  do<T>(act: (code: Page) => T): T {
    return here.run(this.window, () => act(this.page));
  }

  hear(key: string | null, newValue: string | null): void {
    for (const listener of this.listeners) here.run(this.window, () => listener({ key, newValue }));
  }

  get state(): page.TradeWalletStateSnapshot {
    return this.do((code) => code.getTradeWalletState());
  }
}

/** Removes a wallet the way somebody does who has copied its backup. */
function remove(tab: Tab, address: string): void {
  tab.do((code) => code.noteBackedUp([address]));
  tab.do((code) => code.removeEncryptedTradeWallet(address));
}

const seal = (key: Keypair, passcode = PASS) => page.encryptSecretKey(key.secretKey, passcode);
const text = (key: Keypair) => page.encodeSecretKey(key.secretKey);
const vault = (entries: Entry[], more: object = {}) =>
  JSON.stringify({ version: 3, activePublicKey: entries[0].publicKey, wallets: entries, ...more });

/** Whether the wallet that is stored under this address still opens with this passcode. */
async function opens(browser: Browser, address: string, passcode = PASS): Promise<boolean> {
  try {
    const { secret } = await (await browser.open()).do((code) => code.unlockTradeWallet(passcode, address));
    return page.publicKeyFromSecret(secret) === address;
  } catch {
    return false;
  }
}

/** What an attempt that has to fail says. */
const refusal = (attempt: Promise<unknown>) =>
  attempt.then(
    () => "it did not fail",
    (error: Error) => error.message,
  );

const subtle = globalThis.crypto.subtle;
afterEach(() => {
  delete (subtle as { encrypt?: unknown }).encrypt;
  delete (subtle as { importKey?: unknown }).importKey;
});

// ---------------------------------------------------------------------------
// What the page cannot read
// ---------------------------------------------------------------------------

const UNREADABLE: [string, (mine: Entry) => string][] = [
  ["a vault from a newer version", (mine) => JSON.stringify({ version: 4, activePublicKey: mine.publicKey, wallets: [mine] })],
  ["a vault with one entry that cannot be read", (mine) => vault([{ ...mine, iterations: 5_000_000 }])],
  ["a single wallet that cannot be read", (mine) => JSON.stringify({ ...mine, saltB64: "AAAA" })],
  ["a vault that lost its end", (mine) => vault([mine]).slice(0, -30)],
  ["a vault that names its wallets twice", (mine) => `${vault([mine]).slice(0, -1)},"wallets":[]}`],
  ["a text that is no vault at all", () => "a note that somebody wrote in here"],
];

for (const [name, write] of UNREADABLE) {
  test(`unreadable: ${name} is not "no wallet", and nothing writes over it or removes it`, async () => {
    const [mine, plain, other] = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
    const kept = write(await seal(mine));
    const backup = JSON.stringify(await seal(other));
    const browser = new Browser(kept, text(plain));
    const tab = await browser.open();
    const address = mine.publicKey.toBase58();

    assert.equal(tab.state.status, "unreadable");
    assert.equal(tab.state.unreadable, 1);
    assert.match(tab.state.storageError ?? "", /cannot be read by this page and is still there/);

    const attempts: [string, (code: Page) => unknown][] = [
      ["create", (code) => code.createEncryptedTradeWallet(PASS)],
      ["import a key", (code) => code.importEncryptedTradeWallet(text(other), PASS)],
      ["import a backup", (code) => code.importEncryptedBackup(backup, PASS)],
      ["encrypt the old key", (code) => code.migrateLegacyPlaintextWallet(PASS)],
      ["unlock", (code) => code.unlockTradeWallet(PASS)],
    ];
    for (const [what, attempt] of attempts) {
      await assert.rejects(async () => tab.do(attempt), /cannot be read by this page and is still there/, what);
      assert.equal(browser.slot, kept, what);
    }
    assert.throws(() => tab.do((code) => code.selectActiveTradeWallet(address)));
    remove(tab, address);
    assert.equal(browser.slot, kept);
    assert.equal(browser.stored.get(FIRST_SLOT), text(plain), "the unencrypted key is still its only copy");
    assert.equal(tab.do((code) => code.exportStoredText()), kept);
  });
}

test("unreadable: entries that cannot be read go through every change letter by letter, the others stay usable", async () => {
  const [mine, plain, second, third] = [Keypair.generate(), Keypair.generate(), Keypair.generate(), Keypair.generate()];
  const lost = Keypair.generate().publicKey.toBase58();
  const strange = [
    `{ "version": 2, "publicKey":"${lost}",  "iterations": 5000000, "note": "\\u0041 \\"]},\\\\" }`,
    '{"version":7,"amount":123456789012345678901234567890,"amount":1.0}',
  ];
  const more = '"later":{"a" : [1, {"b":"]"}]}';
  const labelled = JSON.stringify({ ...(await seal(mine)), label: "savings" });
  const browser = new Browser(
    `{"version":3,${more},"activePublicKey":"${lost}","wallets":[ ${strange[0]} , ${labelled},${strange[1]} ]}`,
    text(plain),
  );
  const tab = await browser.open();
  const addresses = [mine, plain, second, third].map((key) => key.publicKey.toBase58());
  const carried = (what: string, parts = [...strange, more, labelled]) => {
    for (const part of parts) assert.ok(browser.slot?.includes(part), `${what}: ${part} is still there`);
  };

  assert.equal(tab.state.status, "locked");
  assert.equal(tab.state.publicKey, addresses[0]);
  assert.equal(tab.state.unreadable, 2);

  await tab.do((code) => code.unlockTradeWallet(PASS));
  const created = await tab.do((code) => code.createEncryptedTradeWallet(PASS));
  carried("create");
  await tab.do((code) => code.importEncryptedTradeWallet(text(second), PASS));
  carried("import a key");
  await tab.do(async (code) => code.importEncryptedBackup(vault([await seal(third)]), PASS));
  carried("import a backup");
  await tab.do((code) => code.migrateLegacyPlaintextWallet(PASS));
  carried("encrypt the old key");
  tab.do((code) => code.selectActiveTradeWallet(addresses[2]));
  carried("select");
  await tab.do((code) => code.unlockTradeWallet(PASS, addresses[0]));
  carried("unlock another one");
  assert.deepEqual(new Set(tab.state.wallets.map(({ publicKey }) => publicKey)), new Set([...addresses, created.address]));

  for (const address of [...addresses, created.address]) remove(tab, address);
  carried("remove all that can be read", [...strange, more]);
  assert.equal(tab.state.status, "unreadable");
  assert.equal(tab.state.publicKey, null);
});

test("unreadable: a vault that names no wallet, or one that is not there, opens with the first one in it", async () => {
  const [mine, second] = [Keypair.generate(), Keypair.generate()];
  const entries = [await seal(mine), await seal(second)];
  for (const activePublicKey of [undefined, 5, "", Keypair.generate().publicKey.toBase58()]) {
    const browser = new Browser(vault(entries, { activePublicKey }));
    const tab = await browser.open();
    assert.equal(tab.state.status, "locked");
    assert.equal(tab.state.publicKey, entries[0].publicKey);
    await tab.do((code) => code.createEncryptedTradeWallet(PASS));
    for (const { publicKey } of entries) assert.ok(await opens(browser, publicKey));
  }
});

test("unreadable: an old key that cannot be read is named, and stays when a new wallet is made", async () => {
  const browser = new Browser(undefined, "5half-of-a-key");
  const tab = await browser.open();
  assert.equal(tab.state.unreadable, 1);
  assert.equal(tab.do((code) => code.exportStoredText()), "5half-of-a-key");
  await tab.do((code) => code.createEncryptedTradeWallet(PASS));
  assert.equal(browser.stored.get(FIRST_SLOT), "5half-of-a-key");
});

test("unreadable: storage that does not answer is not an empty one", async () => {
  const browser = new Browser(vault([await seal(Keypair.generate())]));
  browser.read = () => {
    throw new Error("SecurityError");
  };
  assert.match((await browser.open()).state.storageError ?? "", /cannot read/);
});

// ---------------------------------------------------------------------------
// Importing a backup
// ---------------------------------------------------------------------------

test("import: a wallet that is here already stays, unless its own copy in the backup has just been opened", async () => {
  const [mine, carrier, stranger] = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
  const good = await seal(mine);
  const active = await seal(carrier, OTHER_PASS);
  const bytes = Buffer.from(good.ciphertextB64, "base64");
  bytes[3] ^= 1;
  const copies: [string, Entry][] = [
    ["broken", { ...good, ciphertextB64: bytes.toString("base64") }],
    ["with another key in it", { ...(await seal(stranger, OTHER_PASS)), publicKey: good.publicKey }],
    ["with another passcode", await seal(mine, "third-pass-3")],
  ];
  for (const [name, copy] of copies) {
    const browser = new Browser(vault([good]));
    const tab = await browser.open();
    const { address } = await tab.do((code) => code.importEncryptedBackup(vault([active, copy]), OTHER_PASS));
    assert.equal(address, active.publicKey, name);
    assert.ok(browser.slot?.includes(JSON.stringify(good)), `the entry here is untouched by a copy ${name}`);
    assert.ok(await opens(browser, good.publicKey), name);
    assert.ok(await opens(browser, active.publicKey, OTHER_PASS), name);
  }

  // A copy that the passcode opens is as good as the one here, and its passcode is known.
  const browser = new Browser(vault([good]));
  const tab = await browser.open();
  await tab.do(async (code) => code.importEncryptedBackup(vault([active, await seal(mine, OTHER_PASS)]), OTHER_PASS));
  assert.ok(await opens(browser, good.publicKey, OTHER_PASS));
});

test("import: the passcode of any wallet in the backup is enough, and the other wallets come along", async () => {
  const [first, second] = [Keypair.generate(), Keypair.generate()];
  const browser = new Browser();
  const tab = await browser.open();
  const backup = vault([await seal(first, OTHER_PASS), await seal(second)]);
  const { address } = await tab.do((code) => code.importEncryptedBackup(backup, PASS));
  assert.equal(address, second.publicKey.toBase58());
  assert.equal(tab.state.publicKey, address);
  assert.ok(await opens(browser, first.publicKey.toBase58(), OTHER_PASS));
});

// ---------------------------------------------------------------------------
// Two tabs
// ---------------------------------------------------------------------------

test("tabs: a wallet that another tab stores while this one unlocks is still there afterwards", async () => {
  const [mine, second, late] = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
  const entries = [await seal(mine), await seal(second)];
  const added = await seal(late);
  const browser = new Browser(vault(entries));
  const tab = await browser.open();
  const unlocking = tab.do((code) => code.unlockTradeWallet(PASS, entries[1].publicKey));
  browser.save(SLOT, vault([...entries, added]));
  await unlocking;
  assert.equal(tab.state.publicKey, entries[1].publicKey);
  assert.ok(await opens(browser, added.publicKey));
});

test("tabs: a new wallet that another tab writes over at the same moment is stored once more, beside the other one", async () => {
  const late = await seal(Keypair.generate());
  const browser = new Browser();
  const tab = await browser.open();
  const save = browser.save;
  let arrived: Promise<void> | undefined;
  browser.save = (key, value) => {
    save(key, value);
    if (key !== SLOT) return;
    // The other tab had not seen this wallet yet when it stored its own.
    arrived ??= new Promise((resolve) => setTimeout(() => resolve(save(SLOT, vault([late]))), 5));
  };
  const { address } = await tab.do((code) => code.createEncryptedTradeWallet(PASS));
  await arrived;
  assert.ok(await opens(browser, address));
  assert.ok(await opens(browser, late.publicKey));
});

test("tabs: a tab hears that another one has switched wallets, and forgets the key of the one before", async () => {
  const entries = [await seal(Keypair.generate()), await seal(Keypair.generate())];
  const browser = new Browser(vault(entries));
  const [tab, other] = [await browser.open(), await browser.open()];
  let heard = 0;
  tab.do((code) => code.subscribeTradeWallet(() => heard++));
  await tab.do((code) => code.unlockTradeWallet(PASS));
  heard = 0;
  other.do((code) => code.selectActiveTradeWallet(entries[1].publicKey));
  assert.ok(heard > 0);
  assert.equal(tab.state.status, "locked");
  assert.equal(tab.state.publicKey, entries[1].publicKey);
  assert.equal(tab.do((code) => code.exportInstantSecretKey()), null);
});

test("tabs: a wallet that is removed in one tab is closed in the other one, which does not offer to save it again", async () => {
  const browser = new Browser(vault([await seal(Keypair.generate())]));
  const [tab, other] = [await browser.open(), await browser.open()];
  for (const one of [tab, other]) {
    one.do((code) => code.subscribeTradeWallet(() => {}));
    await one.do((code) => code.unlockTradeWallet(PASS));
  }
  remove(other, other.state.publicKey!);
  assert.equal(tab.state.status, "empty");
  assert.equal(tab.state.unsaved, false);
  assert.equal(tab.do((code) => code.loadInstantWallet()), null);
  assert.equal(browser.stored.size, 0);
});

// ---------------------------------------------------------------------------
// Storage that fails
// ---------------------------------------------------------------------------

test("storage: when the browser stores half of a vault, what was there before comes back", async () => {
  const mine = await seal(Keypair.generate());
  const browser = new Browser(vault([mine]));
  const tab = await browser.open();
  const save = browser.save;
  let broken = true;
  browser.save = (key, value) => {
    save(key, broken && value ? value.slice(0, value.length / 2) : value);
    if (key === SLOT) broken = false;
  };
  const error = await refusal(tab.do((code) => code.createEncryptedTradeWallet(PASS)));
  assert.equal(browser.slot, vault([mine]));
  assert.ok(await opens(browser, mine.publicKey));
  assert.match(error, /did not save/);
});

test("storage: a half vault does not stay where nothing was, and what another tab stored there does", async () => {
  const other = JSON.stringify({ version: 9, wallets: ["from a newer page"] });
  for (const [left, expected] of [[null, null], [other, other]]) {
    const browser = new Browser();
    const tab = await browser.open();
    const save = browser.save;
    browser.save = (key, value) => save(key, key === SLOT && value ? (left ?? value.slice(0, 40)) : value);
    const error = await refusal(tab.do((code) => code.createEncryptedTradeWallet(PASS)));
    assert.equal(browser.slot, expected);
    assert.match(error, /did not save/);
  }
});

test("storage: a wallet whose removal is not stored stays open", async () => {
  const mine = await seal(Keypair.generate());
  const browser = new Browser(vault([mine]));
  const tab = await browser.open();
  await tab.do((code) => code.unlockTradeWallet(PASS));
  browser.save = () => {
    throw new Error("QuotaExceededError");
  };
  assert.throws(() => remove(tab, mine.publicKey), /did not save/);
  assert.equal(tab.state.status, "unlocked");
  assert.ok(tab.do((code) => code.exportInstantSecretKey()));
});

test("storage: when the site's data is cleared under an open wallet, its key stays and can be stored again", async () => {
  const mine = Keypair.generate();
  const address = mine.publicKey.toBase58();
  const browser = new Browser(vault([await seal(mine)]));
  const tab = await browser.open();
  tab.do((code) => code.subscribeTradeWallet(() => {}));
  await tab.do((code) => code.unlockTradeWallet(PASS));
  browser.clear();

  assert.equal(tab.state.status, "unlocked");
  assert.equal(tab.do((code) => code.exportInstantSecretKey()), text(mine));
  assert.equal(tab.state.unsaved, true);
  assert.match(tab.state.storageError ?? "", /no longer has this wallet/);
  assert.equal(JSON.parse(tab.do((code) => code.exportEncryptedBackup()) ?? "{}").publicKey, address);
  assert.equal(tab.asksBeforeClosing, true);

  tab.do((code) => code.saveOpenTradeWallet());
  assert.equal(tab.state.unsaved, false);
  assert.equal(tab.state.storageError, null);
  assert.equal(tab.asksBeforeClosing, false);
  assert.ok(await opens(browser, address));
});

test("storage: locking does not destroy the last copy of a key", async () => {
  const mine = Keypair.generate();
  const address = mine.publicKey.toBase58();
  const browser = new Browser(vault([await seal(mine)]));
  const tab = await browser.open();
  await tab.do((code) => code.unlockTradeWallet(PASS));

  const save = browser.save;
  browser.save = () => {
    throw new Error("QuotaExceededError");
  };
  browser.clear();
  tab.do((code) => code.lockTradeWallet());
  assert.equal(tab.do((code) => code.exportInstantSecretKey()), text(mine), "nothing else has this key");
  assert.match(tab.state.storageError ?? "", /did not save/);

  browser.save = save;
  tab.do((code) => code.lockTradeWallet());
  assert.equal(tab.do((code) => code.exportInstantSecretKey()), null);
  assert.equal(tab.state.status, "locked");
  assert.ok(await opens(browser, address));
});

test("backup: the page knows which wallets somebody has a copy of, and forgets it when one is removed", async () => {
  const [first, second] = [Keypair.generate(), Keypair.generate()];
  const browser = new Browser();
  const tab = await browser.open();
  const { address } = await tab.do((code) => code.createEncryptedTradeWallet(PASS));
  assert.equal(tab.state.backedUp, false);
  tab.do((code) => code.noteBackedUp([address]));
  assert.equal(tab.state.backedUp, true);
  tab.do((code) => code.removeEncryptedTradeWallet(address));

  // Whoever brings a wallet here has it somewhere else.
  await tab.do((code) => code.importEncryptedTradeWallet(text(first), PASS));
  assert.equal(tab.state.backedUp, true);
  await tab.do(async (code) => code.importEncryptedBackup(JSON.stringify(await seal(second)), PASS));
  assert.equal(tab.state.backedUp, true);
  assert.deepEqual(
    JSON.parse(browser.stored.get(page.BACKED_UP_STORAGE_KEY) ?? "[]"),
    [first, second].map((key) => key.publicKey.toBase58()),
  );
  // A note that somebody has damaged only means that the page asks once more.
  browser.stored.set(page.BACKED_UP_STORAGE_KEY, "{");
  assert.equal(tab.state.backedUp, false);
  assert.equal(tab.state.status, "unlocked");
});

test("removing: a wallet that nobody has a copy of stays, whether it is stored or only open", async () => {
  const browser = new Browser();
  const tab = await browser.open();
  tab.do((code) => code.subscribeTradeWallet(() => {}));
  const { address } = await tab.do((code) => code.createEncryptedTradeWallet(PASS));
  const stored = browser.slot;
  const refused = () => assert.throws(() => tab.do((code) => code.removeEncryptedTradeWallet(address)), /Copy its backup first/);
  refused();
  assert.equal(browser.slot, stored);
  browser.clear();
  refused();
  assert.ok(tab.do((code) => code.exportInstantSecretKey()), "what is open in the page is now the only copy");
  remove(tab, address);
  assert.equal(tab.state.status, "empty");
});

test("removing: where the browser cannot note a copy, the page knows of it for as long as it is open", async () => {
  const mine = await seal(Keypair.generate());
  const browser = new Browser(vault([mine]));
  const [tab, save] = [await browser.open(), browser.save];
  browser.save = (key, value) => {
    if (key === page.BACKED_UP_STORAGE_KEY) throw new Error("QuotaExceededError");
    save(key, value);
  };
  assert.equal(tab.state.backedUp, false);
  tab.do((code) => code.noteBackedUp([mine.publicKey]));
  assert.equal(tab.state.backedUp, true);
  tab.do((code) => code.removeEncryptedTradeWallet(mine.publicKey));
  assert.equal(browser.slot, null);
  assert.equal(tab.state.backedUp, false);
});

test("backup: the page says what a pasted text holds before it asks for the passcode", async () => {
  const [mine, other] = [await seal(Keypair.generate()), await seal(Keypair.generate())];
  assert.deepEqual(page.readBackup(vault([mine, other])), { wallets: 2, unreadable: 0 });
  assert.deepEqual(page.readBackup(vault([mine, { ...other, iterations: 5_000_000 }])), { wallets: 1, unreadable: 1 });
  assert.deepEqual(page.readBackup(JSON.stringify(mine)), { wallets: 1, unreadable: 0 });
  for (const no of ["", "{}", "a note", vault([mine]).slice(0, -20)]) assert.equal(page.readBackup(no), null);
});

test("backup: a wrong passcode is called wrong, however short it is", async () => {
  const browser = new Browser();
  const tab = await browser.open();
  const backup = JSON.stringify(await seal(Keypair.generate()));
  for (const passcode of ["", "abc", OTHER_PASS]) {
    assert.equal(await refusal(tab.do((code) => code.importEncryptedTradeWallet(backup, passcode))), "Wrong passcode.");
  }
  assert.match(await refusal(tab.do((code) => code.importEncryptedTradeWallet(text(Keypair.generate()), "abc"))), /at least 6/);
  assert.equal(browser.slot, null);
});

// ---------------------------------------------------------------------------
// Encrypting, and the unencrypted keys of the first version
// ---------------------------------------------------------------------------

test("encrypting: a wallet that does not open right after it was encrypted is not stored, and the unencrypted key stays", async () => {
  const mine = Keypair.generate();
  const { encrypt } = Object.getPrototypeOf(subtle) as SubtleCrypto;
  Object.defineProperty(subtle, "encrypt", {
    configurable: true,
    value: async (...args: Parameters<SubtleCrypto["encrypt"]>) => {
      const result = new Uint8Array(await encrypt.apply(subtle, args));
      result[0] ^= 1;
      return result.buffer;
    },
  });
  const browser = new Browser(undefined, text(mine));
  const tab = await browser.open();
  const attempts: ((code: Page) => Promise<unknown>)[] = [
    (code) => code.migrateLegacyPlaintextWallet(PASS),
    (code) => code.createEncryptedTradeWallet(PASS),
    (code) => code.importEncryptedTradeWallet(text(Keypair.generate()), PASS),
  ];
  for (const attempt of attempts) await assert.rejects(tab.do(attempt), /did not encrypt/);
  assert.equal(browser.slot, null);
  assert.equal(browser.stored.get(FIRST_SLOT), text(mine));
});

test("encrypting: two different unencrypted keys are both encrypted, and no plain copy is left", async () => {
  const [first, second] = [Keypair.generate(), Keypair.generate()];
  const browser = new Browser(text(second), text(first));
  const tab = await browser.open();
  assert.equal(tab.state.status, "legacy_unencrypted");
  await tab.do((code) => code.migrateLegacyPlaintextWallet(PASS));
  for (const key of [first, second]) {
    assert.ok(await opens(browser, key.publicKey.toBase58()));
    assert.ok(![...browser.stored.values()].some((value) => value.includes(text(key))));
  }
  assert.equal(tab.state.legacyPublicKey, null);
});

test("encrypting: the bytes of the passcode and of the key are wiped once they are used", async () => {
  const used: ArrayBuffer[] = [];
  const { encrypt, importKey } = Object.getPrototypeOf(subtle) as SubtleCrypto;
  Object.defineProperty(subtle, "importKey", {
    configurable: true,
    value: (...args: Parameters<SubtleCrypto["importKey"]>) => {
      used.push(args[1] as ArrayBuffer);
      return importKey.apply(subtle, args);
    },
  });
  Object.defineProperty(subtle, "encrypt", {
    configurable: true,
    value: (...args: Parameters<SubtleCrypto["encrypt"]>) => {
      used.push(args[2] as ArrayBuffer);
      return encrypt.apply(subtle, args);
    },
  });
  await (await new Browser().open()).do((code) => code.createEncryptedTradeWallet(PASS));
  assert.equal(used.length, 3);
  for (const buffer of used) assert.ok(new Uint8Array(buffer).every((byte) => byte === 0));
});

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

test("signing: a transaction that was prepared for another wallet is refused in plain words and stays unsigned", async () => {
  const [mine, other] = [Keypair.generate(), Keypair.generate()];
  const blockhash = PublicKey.default.toBase58();
  const pay = SystemProgram.transfer({ fromPubkey: other.publicKey, toPubkey: mine.publicKey, lamports: 1 });
  const legacy = new Transaction({ feePayer: other.publicKey, blockhash, lastValidBlockHeight: 1 }).add(pay);
  const versioned = new VersionedTransaction(
    new TransactionMessage({ payerKey: other.publicKey, recentBlockhash: blockhash, instructions: [pay] }).compileToV0Message(),
  );
  await assert.rejects(page.signWithSecret(legacy, mine.secretKey), /prepared for another wallet/);
  await assert.rejects(page.signWithSecret(versioned, mine.secretKey), /prepared for another wallet/);
  assert.ok(legacy.signatures.every(({ signature }) => signature === null));
  assert.ok(versioned.signatures.every((signature) => signature.every((byte) => byte === 0)));
  await page.signWithSecret(legacy, other.secretKey);
  assert.ok(legacy.verifySignatures());
});
