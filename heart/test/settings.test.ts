import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import bs58 from "bs58";
import { DEFAULT_BLOOD_RPC, DEFAULT_NODE_URL, discreet, limits, settings } from "../src/settings.ts";
import type { Coin } from "../src/types.ts";

/** A key that is made here and forgotten afterwards. */
function key(): { secret: string; address: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const address = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { secret: bs58.encode(Buffer.concat([seed, address])), address: bs58.encode(address) };
}
const ONE = key();
const COIN = key().address;
const FULL = { HEART_KEY: ONE.secret, HEART: ONE.address, COIN, LIVE: "true" };

test("the environment, with what is assumed", () => {
  assert.equal(DEFAULT_BLOOD_RPC, "https://bloodclient.app/api/rpc");
  assert.equal(DEFAULT_NODE_URL, "https://plasmaclient-node.fly.dev");

  const { secret, ...rest } = settings(FULL);
  assert.equal(secret?.length, 64);
  assert.deepEqual(rest, {
    rpc: DEFAULT_BLOOD_RPC,
    rpcs: [DEFAULT_BLOOD_RPC],
    nodeUrl: DEFAULT_NODE_URL,
    wallet: ONE.address,
    coin: COIN,
    owner: "87Ef24NgfZrKUJRPB7vtTk1wLsnHWumh4Ekx6RbcWPPs",
    live: true,
    share: 0.1,
    port: 4780,
    host: "127.0.0.1",
  });
  assert.equal(settings({ ...FULL, HEART: undefined }).wallet, ONE.address);
  assert.equal(settings({ ...FULL, BUY_SHARE: "0.25" }).share, 0.25);
});

test("legacy HELIUS_API_KEY still uses Blood RPC exclusively", () => {
  const parsed = settings({ ...FULL, HELIUS_API_KEY: "0123456789-key" });
  assert.equal(parsed.rpc, DEFAULT_BLOOD_RPC);
  assert.ok(!parsed.rpc.includes("helius"));
  assert.deepEqual(parsed.rpcs, [DEFAULT_BLOOD_RPC]);
  assert.equal(parsed.nodeUrl, DEFAULT_NODE_URL);
});

test("explicit loopback RPC_URL stays isolated without public fallbacks or default node", () => {
  const local = settings({ ...FULL, RPC_URL: "http://127.0.0.1:8899" });
  assert.equal(local.rpc, "http://127.0.0.1:8899");
  assert.deepEqual(local.rpcs, ["http://127.0.0.1:8899"]);
  assert.equal(local.nodeUrl, null);

  const localWithNode = settings({ ...FULL, RPC_URL: "http://127.0.0.1:8899", NODE_URL: "http://127.0.0.1:9999" });
  assert.deepEqual(localWithNode.rpcs, ["http://127.0.0.1:8899"]);
  assert.equal(localWithNode.nodeUrl, "http://127.0.0.1:9999");
});

test("only the exact word true lets it send, and only with a key", () => {
  for (const LIVE of [undefined, "", "TRUE", "True", "1", "yes", " true", "true "]) assert.equal(settings({ ...FULL, LIVE }).live, false, String(LIVE));
  const watching = settings({ ...FULL, HEART_KEY: undefined });
  assert.deepEqual([watching.live, watching.secret], [false, null]);
});

test("what is wrong is told without the secret in it", () => {
  const cases: [Record<string, string | undefined>, RegExp][] = [
    [{ HEART: key().address }, /another wallet/],
    [{ HEART_KEY: `${ONE.secret}xx` }, /not a secret key/],
    [{ HEART_KEY: `0${ONE.secret}` }, /not a secret key/],
    [{ HEART_KEY: undefined, HEART: undefined }, /HEART is missing/],
    [{ COIN: undefined }, /COIN is missing/],
    [{ COIN: "blood" }, /COIN is not/],
    [{ OWNER: ONE.address }, /own wallet/],
    [{ RPC_URL: "mainnet" }, /RPC_URL is not/],
    [{ BUY_SHARE: "0" }, /BUY_SHARE is not/],
    [{ BUY_SHARE: "1.5" }, /BUY_SHARE is not/],
    [{ PORT: "http" }, /PORT/],
  ];
  for (const [change, message] of cases) {
    assert.throws(() => settings({ ...FULL, ...change }), (error: Error) => message.test(error.message) && !error.message.includes(ONE.secret.slice(0, 20)));
  }
});

test("secrets do not get into the log", () => {
  const configured = settings({ ...FULL, RPC_URL: "https://custom-rpc.example/?api-key=0123456789-key&token=supersecret99" });
  const hide = discreet({ ...configured, rpcs: [...configured.rpcs, "https://backup-rpc.example/?auth=backupsecret42"] });
  const line = hide(
    `fetch failed: https://custom-rpc.example/?api-key=0123456789-key&token=supersecret99, ` +
      `backup https://backup-rpc.example/?auth=backupsecret42, ` +
      `token supersecret99, backup backupsecret42, key ${ONE.secret}, other api-key=abcdef&x`,
  );
  assert.ok(!line.includes("0123456789"), line);
  assert.ok(!line.includes("supersecret99"), line);
  assert.ok(!line.includes("backupsecret42"), line);
  assert.ok(!line.includes(ONE.secret), line);
  assert.ok(!line.includes("abcdef"), line);

  const hideDefault = discreet(settings(FULL));
  const defaultLine = hideDefault(`upstream https://mainnet.helius-rpc.com/?api-key=legacy987654, key ${ONE.secret}`);
  assert.ok(!defaultLine.includes("legacy987654") && !defaultLine.includes(ONE.secret), defaultLine);
});

test("the limits: SOL as docs/coin.md has them, dollars for any other pair", () => {
  const coin = { quote: { mint: "So11111111111111111111111111111111111111112", symbol: "SOL", decimals: 9 } } as Coin;
  assert.deepEqual(limits(coin, 0), { claim: 50_000_000n, buy: 100_000_000n });
  const other = { quote: { mint: "zec", symbol: "ZEC", decimals: 8 } } as Coin;
  assert.deepEqual(limits(other, 400), { claim: 2_500_000n, buy: 5_000_000n });
  assert.equal(limits(other, 0), null);
});
