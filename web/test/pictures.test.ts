import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import sharp from "sharp";
import { deriveMetaplexMetadataPda, METAPLEX_METADATA_PROGRAM_ID, waysTo } from "../src/lib/coin-image.ts";
import { OWN_LOGOS, pictureOf } from "../src/lib/picture.ts";
import { took } from "./clock.ts";
import { mute, type Page, site } from "./site.ts";

const { fetch: realFetch } = globalThis;
const { now } = Date;
after(() => {
  globalThis.fetch = realFetch;
  Date.now = now;
});

const WEB = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(resolve(WEB, path), "utf8");
const BLOOD = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
const COIN = "HZTmHA3gY9jYNGwvZQTmqMrMBAaqDwKkiPZbW2kLdKhB";
const MAKER = "83astBRguLMdt2h5U1Tpdq5tjFoJ6noeGwaY3mDLVcri";
const [CID, PICTURE] = ["bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy", "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi"];
const PNG = new Uint8Array(await sharp({ create: { width: 640, height: 480, channels: 3, background: "#c21d28" } }).png().toBuffer());

// ---------------------------------------------------------------------------
// What a page may draw
// ---------------------------------------------------------------------------

test("a page draws a coin by its mint, and nothing that is drawn comes from another site", () => {
  const files = (readdirSync(resolve(WEB, "src"), { recursive: true }) as string[]).filter((name) => /\.tsx?$/.test(name)).map((name) => [name.replaceAll("\\", "/"), read(`src/${name}`)] as const);
  const drawn = files.flatMap(([name, text]) => {
    const sources = [...text.matchAll(/<img\b[^>]*?\ssrc=\{([^}]*)\}|new Image\(\)\.src = (\w+)|(\w+) = new Image\(\);[^]{0,200}?\3\.src = ([^;]+);/g)].map(([, tag, made, , later]) => `${name}: ${tag ?? made ?? later}`);
    assert.equal(sources.length, [...text.matchAll(/<img\b|new Image\(|next\/image|backgroundImage: `?url/g)].length, `every picture in ${name} says where it comes from`);
    return sources;
  });
  assert.deepEqual(drawn.sort(), ["components/Mark.tsx: logo.src", "components/Picture.tsx: face", "components/Picture.tsx: pictureOf(mint)", "components/docs/Cards.tsx: stillOf(slug)", "components/icons/BrandIcons.tsx: RAYDIUM", "components/launchpad/Choices.tsx: face", "components/launchpad/Form.tsx: face", "components/launchpad/Form.tsx: face", "components/launchpad/Launchpad.tsx: pictureOf(mint)", "components/wallet/WalletButton.tsx: logo", "components/wallet/WalletButton.tsx: option.logo"]);
  for (const [, path] of read("src/lib/wallet.ts").matchAll(/^    logo: "([^"]+)"/gm)) assert.ok(existsSync(resolve(WEB, `public${path}`)), `${path} is there`);
  // And the browser would refuse one.
  assert.match(read("next.config.ts"), /"img-src 'self' data: blob:",/);
});

test("a coin has its picture at this site, and those that have none on the chain in a file of ours", async () => {
  assert.equal(pictureOf(COIN), `/api/coin-image/${COIN}`);
  const { COIN: OURS } = await site({}).load<{ COIN: string }>("lib/addresses.ts");
  assert.equal(pictureOf(OURS), "/tokens/logobloodclient.png");
  for (const [mint, path] of OWN_LOGOS) {
    assert.ok(existsSync(resolve(WEB, `public${path}`)), `${path} is there`);
    const answer = await site({}).open("coin-image/[mint]", { mint });
    assert.deepEqual([answer.status, answer.headers.get("location")], [308, path]);
  }
});

// ---------------------------------------------------------------------------
// What the site says about a picture
// ---------------------------------------------------------------------------

const about = (mint: string, uri: string) => ({ mint, name: "Coin", symbol: "COIN", uri });
const row = (mint: string) => [mint, "Coin", "COIN", 1_798_600_000, 0.0042, 0, 1_000_000_000, 50_000, 1_200, 15, 2, 1, 100, 1_798_610_000, MAKER];
const rows = (...mints: string[]) => ({ at: Date.now() / 1000, since: Date.now() / 1000 - 9_000, sol: 150, rows: mints.map(row) });
/** The page that the maker of a coin has put on IPFS, and the picture that it names. */
const maker = (image: string): Record<string, Page> => ({ [`https://ipfs.filebase.io/ipfs/${CID}`]: () => ({ name: "Coin", symbol: "COIN", image, twitter: "https://x.com/coin" }) });

test("no answer of the site names the place where the maker of a coin has put the picture", async () => {
  const pages = {
    ...maker(`https://pictures.example.com/ipfs/${PICTURE}`),
    [`/market/of/${BLOOD}`]: () => rows(BLOOD),
    [`/market/of/${COIN}`]: () => rows(COIN),
    "/market/find/coin": () => rows(COIN, BLOOD),
    [`/market/about/${BLOOD}`]: () => about(BLOOD, `https://ipfs.io/ipfs/${CID}`),
    [`/market/about/${COIN}`]: () => about(COIN, `https://ipfs.io/ipfs/${CID}`),
    [`/market/maker/${MAKER}`]: () => ({ ...rows(COIN), made: 1, bonded: 1, week: 1 }),
  };
  const { get } = site(pages);
  const said = {
    "/api/coin": await get("coin", {}),
    "/api/about": await get("about/[mint]", { mint: COIN }),
    "/api/tokens": await get("tokens", {}),
    "/api/tokens/[mint]": await get("tokens/[mint]", { mint: COIN }),
    "/api/tokens/search": await get("tokens/search", {}, "?q=coin"),
    "/api/maker": await get("maker/[wallet]", { wallet: MAKER }),
  };
  for (const [path, { status, body }] of Object.entries(said)) {
    assert.equal(status, 200, path);
    const text = JSON.stringify(body);
    assert.ok(text.includes(COIN) || text.includes(BLOOD), `${path} speaks of the coin`);
    assert.doesNotMatch(text, /ipfs|example\.com/, path);
  }
  assert.equal((said["/api/coin"].body.coin as { image: string }).image, pictureOf(BLOOD));
  assert.equal(said["/api/about"].body.image, pictureOf(COIN));
});

// ---------------------------------------------------------------------------
// The picture itself
// ---------------------------------------------------------------------------

const picture: Page = () => new Response(PNG, { headers: { "content-type": "image/png" } });
const down: Page = () => new Response("", { status: 429 });
const open = async (home: ReturnType<typeof site>, mint = COIN) => {
  const answer = await home.open("coin-image/[mint]", { mint });
  return { status: answer.status, bytes: new Uint8Array(await answer.arrayBuffer()), type: answer.headers.get("content-type"), cache: answer.headers.get("cache-control") };
};
/** An account of Metaplex that names this address. */
const metaplex = (uri: string) => {
  const text = (value: string) => {
    const bytes = Buffer.from(value);
    const length = Buffer.alloc(4);
    length.writeUInt32LE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  return Buffer.concat([Buffer.from([4]), new PublicKey(MAKER).toBuffer(), new PublicKey(COIN).toBuffer(), text("Coin"), text("COIN"), text(uri), Buffer.alloc(8)]);
};

test("the engine's word is enough for a picture: nobody asks the state server for the account", async () => {
  const home = site({ ...maker(`ipfs://${PICTURE}`), [`https://ipfs.filebase.io/ipfs/${PICTURE}`]: picture, [`/market/about/${COIN}`]: () => about(COIN, `https://ipfs.io/ipfs/${CID}`) });
  const got = await open(home);
  assert.deepEqual([got.status, got.type, got.cache], [200, "image/webp", "public, max-age=86400, immutable"]);
  const { format, width, height } = await sharp(got.bytes).metadata();
  assert.deepEqual([format, width, height], ["webp", 256, 192]);
  assert.deepEqual([...home.asked.keys()].filter((name) => name.includes("state") || name.startsWith("rpc")), []);
  // It has it now, and asks nobody any more.
  const before = home.asked.size;
  assert.equal((await open(home)).status, 200);
  assert.deepEqual([home.asked.size, home.asked.get(`https://ipfs.filebase.io/ipfs/${PICTURE}`)], [before, 1]);
});

test("a coin that the engine has not seen being made has its picture from the account on the chain", async () => {
  const account = { dataBase64: metaplex(`https://ipfs.io/ipfs/${CID}`).toString("base64"), executable: false, lamports: 1, owner: METAPLEX_METADATA_PROGRAM_ID, space: 200 };
  const accounts: Page = (body) => ({
    slot: 487_700_000,
    exactSlot: 487_700_000,
    accounts: body.split("\n").filter(Boolean).map((key) => ({ account: key === deriveMetaplexMetadataPda(COIN) ? account : null, changedSlot: 1, exact: true, known: true, partial: false, slot: 487_700_000, stale: false, sure: true })),
  });
  const home = site({ ...maker(`ipfs://${PICTURE}`), [`https://ipfs.filebase.io/ipfs/${PICTURE}`]: picture, "/state/accounts": accounts });
  assert.equal((await open(home)).status, 200);
  assert.equal(home.asked.get("rpc getAccountInfo"), undefined);
});

test("a file on IPFS is at our mirror too, and one of the two places is enough", async () => {
  const [mirror, own] = waysTo(`https://pictures.example.com/ipfs/${PICTURE}`);
  assert.deepEqual([mirror, own], [`https://ipfs.filebase.io/ipfs/${PICTURE}`, `https://pictures.example.com/ipfs/${PICTURE}`]);
  // Those that never hand anything out to a server are not asked at all.
  assert.deepEqual([`ipfs://${PICTURE}`, `https://ipfs.io/ipfs/${PICTURE}`, `https://dweb.link/ipfs/${PICTURE}`].map(waysTo), [[mirror], [mirror], [mirror]]);
  assert.deepEqual(waysTo(`https://${PICTURE}.ipfs.nftstorage.link`), [mirror, `https://${PICTURE}.ipfs.nftstorage.link/`]);
  assert.deepEqual(waysTo(`https://${PICTURE}.ipfs.dweb.link/a%20b.png?x=1`)[0], `${mirror}/a%20b.png?x=1`);
  assert.deepEqual(waysTo("https://pictures.example.com/a.png"), ["https://pictures.example.com/a.png"]);
  assert.deepEqual(waysTo("https://10.0.0.7/ipfs/a.png"), []);

  const asked = { [`/market/about/${COIN}`]: (() => about(COIN, `https://ipfs.io/ipfs/${CID}`)) as Page, ...maker(`https://pictures.example.com/ipfs/${PICTURE}`) };
  const drawing = () => Object.values(sharp.counters()).some(Boolean);
  for (const [name, first, second, most] of [["refused", down, picture, 50], ["silent", mute, picture, 2_600], ["the other one is silent", picture, mute, 50]] as const) {
    const home = site({ ...asked, [mirror]: first, [own]: second });
    await home.load("app/api/coin-image/[mint]/route.ts");
    const [{ status }, ms] = await took(() => open(home), drawing);
    assert.equal(status, 200, name);
    assert.ok(ms < most, `${name}: nobody waits for a place that does not answer, and this took ${ms} ms`);
  }
  // A name that leads into the network of the server is no way at all.
  const inside = site({ ...asked, ...maker("https://inside.example.com/a.png"), "https://inside.example.com/a.png": picture });
  assert.deepEqual([(await open(inside)).status, inside.asked.get("https://inside.example.com/a.png")], [404, undefined]);
});

test("a picture on Arweave comes, and what is a picture is told by its bytes", async () => {
  const [page, file] = ["QPC6FYdUn-3V8ytFNuoCS85S2tHAuiDblh6u3CIZLsw", "BW67hICaKGd2_wamSB0IQq-x7Xwtmr2oJj1WnWGJRHU"];
  /** It sends everybody on to an address of the file's own, but only those who do not ask for something special. */
  const arweave = (id: string, what: Page): Record<string, Page> => ({
    [`https://arweave.net/${id}`]: (_, headers) => new Response(`{"location":"//own.arweave.net/${id}"}`, { status: 302, headers: headers?.get("accept") === "*/*" ? { location: `//own.arweave.net/${id}` } : { "content-type": "application/json" } }),
    [`https://own.arweave.net/${id}`]: what,
  });
  const pages = (what: Page) => ({ ...arweave(page, () => ({ name: "Coin", symbol: "COIN", image: `https://arweave.net/${file}` })), ...arweave(file, what), [`/market/about/${COIN}`]: () => about(COIN, `https://arweave.net/${page}`) });
  // Many of them do not say what they are.
  const answer = await site(pages(() => new Response(PNG))).open("coin-image/[mint]", { mint: COIN });
  assert.deepEqual([answer.status, answer.headers.get("content-type"), answer.headers.get("x-content-type-options")], [200, "image/webp", "nosniff"]);
  assert.equal((await open(site(pages(() => new Response("<script>alert(1)</script>", { headers: { "content-type": "image/png" } }))))).status, 404);
  assert.equal((await site(pages(picture)).get("about/[mint]", { mint: COIN })).body.image, pictureOf(COIN));
});

test("a picture that was not there a moment ago is looked for again after some seconds, by everybody", async () => {
  let there = false;
  const home = site({ ...maker(`ipfs://${PICTURE}`), [`/market/about/${COIN}`]: () => about(COIN, `https://ipfs.io/ipfs/${CID}`), [`https://ipfs.filebase.io/ipfs/${PICTURE}`]: (body) => (there ? picture : down)(body) });
  const none = await open(home);
  assert.equal(none.status, 404);
  // No browser keeps that, and the servers in front of the site for no longer than we do.
  const [, seconds] = /^public, max-age=0, s-maxage=(\d+)$/.exec(none.cache ?? "") ?? [];
  assert.ok(Number(seconds) <= 5, String(none.cache));
  there = true;
  const start = now();
  Date.now = () => start + 1_000;
  assert.equal((await open(home)).status, 404);
  Date.now = () => start + Number(seconds) * 1_000 + 1_000;
  assert.equal((await open(home)).status, 200);
  Date.now = now;
});

test("what is no address is refused, and whoever asks for the head alone gets that of the same answer", async () => {
  assert.equal((await open(site({}), "not-a-coin")).status, 400);
  assert.doesNotMatch(read("src/app/api/coin-image/[mint]/route.ts"), /export (?:async )?(?:function|const) HEAD/);
});

test("the small pictures of a list come in one answer, each drawn once, and nobody asks a place again that has turned us away", async () => {
  const [one, other, none, closed] = [COIN, MAKER, "J9yP3eh5GD7FmuEBnQFwTJyebafaQyfFNRyiz6f5pump", "8Nushf96rj4Sk9B1YkGP67mgfJpXrqp8gEyogQeepump"];
  const drawing = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="red"/></svg>`;
  const { open, asked } = site({
    "/market/about/*": () => null,
    [`/market/about/${one}`]: () => about(one, "https://coins.example/one"),
    [`/market/about/${other}`]: () => about(other, "https://coins.example/other"),
    [`/market/about/${closed}`]: () => about(closed, "https://busy.example/file"),
    "https://coins.example/one": () => ({ image: "https://coins.example/one.svg" }),
    "https://coins.example/other": () => ({ image: "https://coins.example/other.svg" }),
    "https://coins.example/*": () => new Response(drawing),
    "https://busy.example/file": () => new Response("Too many", { status: 429, headers: { "retry-after": "900" } }),
    "rpc getMultipleAccounts": () => ({ context: { slot: 1 }, value: [null, null] }),
  });
  const ask = async (...mints: string[]) => {
    const answer = await open("faces/[mints]", { mints: mints.join(",") });
    return { status: answer.status, kept: answer.headers.get("cache-control"), faces: (await answer.json()) as (string | 1 | null)[] };
  };
  const first = await ask(one, none, other, closed);
  assert.deepEqual([first.status, first.kept, first.faces.map((face) => (face === null ? null : String(face).slice(0, 22)))], [200, "no-store", ["data:image/png;base64,", null, "data:image/png;base64,", null]]);
  // As small as a list shows it, and drawn by us.
  const { width, height } = await sharp(Buffer.from(String(first.faces[0]).split(",")[1], "base64")).metadata();
  assert.deepEqual([width, height], [80, 80]);

  const second = await ask(other, one);
  assert.deepEqual([second.kept, second.faces], ["public, max-age=0, s-maxage=86400", [first.faces[2], first.faces[0]]]);
  await ask(one, closed, none);
  assert.deepEqual([asked.get("https://coins.example/one.svg"), asked.get("https://busy.example/file")], [1, 1]);

  assert.equal((await open("faces/[mints]", { mints: "https://coins.example/one.svg" })).status, 400);
  assert.equal((await open("faces/[mints]", { mints: Array(65).fill(one).join(",") })).status, 400);
});
