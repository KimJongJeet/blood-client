import assert from "node:assert/strict";
import { test } from "node:test";
import { isPublicIp, metadataFetchCandidates, OWN_ABOUT, readMetadataJson, readMetaplexMeta, readToken2022Meta, safeMetadataUrl } from "../src/lib/about-read.ts";
import { OWN_LOGOS } from "../src/lib/picture.ts";

const CID = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";
const AR_ID = "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789_-abcde";

function encodeBorshString(value: string): Uint8Array {
  const utf8 = new TextEncoder().encode(value);
  const out = new Uint8Array(4 + utf8.length);
  new DataView(out.buffer).setUint32(0, utf8.length, true);
  out.set(utf8, 4);
  return out;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function buildToken2022Mint(name: string, symbol: string, uri: string, prefixExtensions: { type: number; body: Uint8Array }[] = []): Uint8Array {
  const header = new Uint8Array(166);
  header[165] = 1; // AccountType::Mint
  const extChunks: Uint8Array[] = [];
  for (const ext of prefixExtensions) {
    const tlv = new Uint8Array(4);
    const view = new DataView(tlv.buffer);
    view.setUint16(0, ext.type, true);
    view.setUint16(2, ext.body.length, true);
    extChunks.push(tlv, ext.body);
  }
  const metaPayload = concatBytes(new Uint8Array(64), encodeBorshString(name), encodeBorshString(symbol), encodeBorshString(uri));
  const metaHeader = new Uint8Array(4);
  const metaView = new DataView(metaHeader.buffer);
  metaView.setUint16(0, 19, true);
  metaView.setUint16(2, metaPayload.length, true);
  return concatBytes(header, ...extChunks, metaHeader, metaPayload);
}

function buildMetaplexAccount(name: string, symbol: string, uri: string): Uint8Array {
  const header = new Uint8Array(65);
  header[0] = 4; // Key::MetadataV1
  return concatBytes(
    header,
    encodeBorshString(name.padEnd(32, "\0")),
    encodeBorshString(symbol.padEnd(10, "\0")),
    encodeBorshString(uri.padEnd(200, "\0")),
  );
}

test("safeMetadataUrl rewrites ipfs:// and ar:// and accepts allow-listed https hosts", () => {
  assert.equal(safeMetadataUrl(`ipfs://${CID}`), `https://ipfs.io/ipfs/${CID}`);
  assert.equal(safeMetadataUrl(`ipfs://${CID}/metadata.json`), `https://ipfs.io/ipfs/${CID}/metadata.json`);
  assert.equal(safeMetadataUrl(`ipfs://ipfs/${CID}/1.json`), `https://ipfs.io/ipfs/${CID}/1.json`);
  assert.equal(safeMetadataUrl(`  ar://${AR_ID}  `), `https://arweave.net/${AR_ID}`);
  assert.equal(safeMetadataUrl(`ar://${AR_ID}/meta.json`), `https://arweave.net/${AR_ID}/meta.json`);

  assert.equal(safeMetadataUrl(`https://pump.mypinata.cloud/ipfs/${CID}`), `https://pump.mypinata.cloud/ipfs/${CID}`);
  assert.equal(safeMetadataUrl(`https://custom-gw.mypinata.cloud/ipfs/${CID}`), `https://custom-gw.mypinata.cloud/ipfs/${CID}`);
  assert.equal(safeMetadataUrl("https://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi.ipfs.dweb.link/meta.json"), "https://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi.ipfs.dweb.link/meta.json");
  assert.equal(safeMetadataUrl("https://gateway.irys.xyz/tx123"), "https://gateway.irys.xyz/tx123");
  assert.equal(safeMetadataUrl("https://raw.githubusercontent.com/org/repo/main/token.json"), "https://raw.githubusercontent.com/org/repo/main/token.json");
  assert.equal(safeMetadataUrl("https://metadata.jito.network/token.json"), "https://metadata.jito.network/token.json");
  assert.equal(safeMetadataUrl(`https://turbo-gateway.com/${AR_ID}`), `https://turbo-gateway.com/${AR_ID}`);
  assert.equal(safeMetadataUrl(`https://node1.turbo-gateway.com/${AR_ID}`), `https://node1.turbo-gateway.com/${AR_ID}`);
  assert.deepEqual(metadataFetchCandidates(`ipfs://${CID}`), [`https://ipfs.filebase.io/ipfs/${CID}`, `https://ipfs.io/ipfs/${CID}`]);
  assert.deepEqual(metadataFetchCandidates(`ar://${AR_ID}`), [`https://arweave.net/${AR_ID}`]);
});

test("safeMetadataUrl rejects unsafe protocols, hosts, IPs, ports, credentials, and traversal", () => {
  assert.equal(safeMetadataUrl(`http://ipfs.io/ipfs/${CID}`), null);
  assert.equal(safeMetadataUrl("javascript:alert(1)"), null);
  assert.equal(safeMetadataUrl("https://127.0.0.1/meta.json"), null);
  assert.equal(safeMetadataUrl("https://169.254.169.254/latest/meta-data/"), null);
  assert.equal(safeMetadataUrl("https://[::1]/meta.json"), null);
  assert.equal(safeMetadataUrl("https://localhost/meta.json"), null);
  assert.equal(safeMetadataUrl("https://service.local/meta.json"), null);
  assert.equal(safeMetadataUrl("https://metadata.google.internal/computeMetadata/v1/"), null);
  assert.equal(safeMetadataUrl(`https://user:pass@ipfs.io/ipfs/${CID}`), null);
  assert.equal(safeMetadataUrl(`https://ipfs.io@evil.com/ipfs/${CID}`), null);
  assert.equal(safeMetadataUrl(`https://ipfs.io:8443/ipfs/${CID}`), null);
  assert.equal(safeMetadataUrl("https://evil.example.com/meta.json"), null);
  assert.equal(safeMetadataUrl("https://mypinata.cloud/ipfs/Qm1234"), null);
  assert.equal(safeMetadataUrl("https://.mypinata.cloud/ipfs/Qm1234"), null);
  assert.equal(safeMetadataUrl("https://-bad.mypinata.cloud/ipfs/Qm1234"), null);
  assert.equal(safeMetadataUrl("https://a.b.mypinata.cloud/ipfs/Qm1234"), null);

  assert.equal(safeMetadataUrl(`ipfs://${CID}/../secret`), null);
  assert.equal(safeMetadataUrl(`ipfs://${CID}/%2e%2e/secret`), null);
  assert.equal(safeMetadataUrl(`ipfs://user@${CID}`), null);
  assert.equal(safeMetadataUrl("ar://short"), null);
  assert.equal(safeMetadataUrl(`ar://${AR_ID}/../../secret`), null);
  assert.equal(safeMetadataUrl(`https://ipfs.io/ipfs/${CID}/../../secret`), null);
  assert.equal(safeMetadataUrl(`https://ipfs.io/ipfs/${CID}\nX-Injected: 1`), null);
  assert.equal(safeMetadataUrl(`https://ipfs.io/ipfs/${"a".repeat(500)}`), null);
  assert.equal(safeMetadataUrl(null), null);
});

test("isPublicIp accepts globally routable IPs and rejects private/reserved/special ranges", () => {
  // Public IPv4 and IPv6
  assert.equal(isPublicIp("1.1.1.1"), true);
  assert.equal(isPublicIp("8.8.8.8"), true);
  assert.equal(isPublicIp("104.18.32.7"), true);
  assert.equal(isPublicIp("172.15.255.255"), true);
  assert.equal(isPublicIp("172.32.0.1"), true);
  assert.equal(isPublicIp("100.63.255.255"), true);
  assert.equal(isPublicIp("100.128.0.1"), true);
  assert.equal(isPublicIp("2606:4700:4700::1111"), true);
  assert.equal(isPublicIp("2001:4860:4860::8888"), true);
  assert.equal(isPublicIp("::ffff:1.1.1.1"), true);

  // Private / reserved IPv4
  for (const blocked of [
    "0.0.0.0",
    "0.1.2.3",
    "10.0.0.1",
    "10.255.255.255",
    "100.64.0.1",
    "100.127.255.254",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.254",
    "192.0.0.1",
    "192.0.2.1",
    "192.168.0.1",
    "198.18.0.1",
    "198.19.255.254",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "240.0.0.1",
    "255.255.255.255",
  ]) {
    assert.equal(isPublicIp(blocked), false, `expected IPv4 ${blocked} to be rejected`);
  }

  // Private / special IPv6 and IPv4-mapped IPv6
  for (const blocked of [
    "::",
    "::1",
    "fc00::1",
    "fd12:3456:789a::1",
    "fe80::1",
    "ff02::1",
    "2001:db8::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:192.168.1.1",
    "::ffff:7f00:1",
    "0:0:0:0:0:ffff:0a00:0001",
    "64:ff9b::10.0.0.1",
    "not-an-ip",
    "010.0.0.1",
    "",
  ]) {
    assert.equal(isPublicIp(blocked), false, `expected IPv6/invalid ${blocked} to be rejected`);
  }
});

test("readMetadataJson extracts pump.fun JSON, nested extensions, ipfs images, and strips dangerous links", () => {
  const pump = readMetadataJson({
    name: "Blood Coin",
    symbol: "BLOOD",
    description: "Built on Blood Client.\nFast on-chain reads.",
    image: `ipfs://${CID}`,
    website: "https://bloodclient.app",
    twitter: "https://x.com/bloodclientapp",
    telegram: "https://t.me/bloodclient",
    discord: "https://discord.gg/bloodclient",
  });
  assert.deepEqual(pump, {
    name: "Blood Coin",
    symbol: "BLOOD",
    description: "Built on Blood Client. Fast on-chain reads.",
    image: `https://ipfs.filebase.io/ipfs/${CID}`,
    links: {
      site: "https://bloodclient.app/",
      x: "https://x.com/bloodclientapp",
      telegram: "https://t.me/bloodclient",
      discord: "https://discord.gg/bloodclient",
    },
  });

  // Nested extensions links + fallback name/symbol + ar:// image
  const nested = readMetadataJson(
    {
      image: `ar://${AR_ID}`,
      extensions: {
        website: "https://project.xyz",
        twitter: "https://twitter.com/projectxyz",
        telegram: "https://telegram.me/projectxyz",
        discord: "https://discord.com/invite/projectxyz",
      },
    },
    { name: "Chain Name", symbol: "CHN" },
  );
  assert.equal(nested.name, "Chain Name");
  assert.equal(nested.symbol, "CHN");
  assert.equal(nested.description, null);
  assert.equal(nested.image, `https://arweave.net/${AR_ID}`);
  assert.deepEqual(nested.links, {
    site: "https://project.xyz/",
    x: "https://twitter.com/projectxyz",
    telegram: "https://telegram.me/projectxyz",
    discord: "https://discord.com/invite/projectxyz",
  });

  // XSS / javascript: links stripped and non-X URL in twitter falls back to site
  const tricky = readMetadataJson({
    name: "Tricky",
    symbol: "TRK",
    image: "javascript:alert(1)",
    website: "javascript:alert(1)",
    twitter: "https://creator-site.org/coin",
    telegram: "https://evil.com/fake-tg",
    discord: "data:text/html,<h1>hi</h1>",
  });
  assert.equal(tricky.image, null);
  assert.deepEqual(tricky.links, {
    site: "https://creator-site.org/coin",
    x: null,
    telegram: null,
    discord: null,
  });

  // Nested socials object + external_url
  const socialOnly = readMetadataJson({
    name: "Social",
    symbol: "SOC",
    external_url: "https://social.example.org",
    socials: {
      x: "https://mobile.x.com/socialcoin",
      telegram: "https://telegram.dog/socialcoin",
      discord: "https://www.discord.gg/socialcoin",
    },
  });
  assert.deepEqual(socialOnly.links, {
    site: "https://social.example.org/",
    x: "https://mobile.x.com/socialcoin",
    telegram: "https://telegram.dog/socialcoin",
    discord: "https://www.discord.gg/socialcoin",
  });
});

test("readToken2022Meta and readMetaplexMeta decode valid accounts and reject malformed buffers safely", () => {
  const t22 = buildToken2022Mint("Token22", "T22", `https://ipfs.io/ipfs/${CID}`, [{ type: 18, body: new Uint8Array(64) }]);
  assert.deepEqual(readToken2022Meta(t22), {
    name: "Token22",
    symbol: "T22",
    uri: `https://ipfs.io/ipfs/${CID}`,
  });

  // Pooled slice with non-zero byteOffset must also decode cleanly.
  const padded = concatBytes(new Uint8Array(17), t22, new Uint8Array(9));
  assert.deepEqual(readToken2022Meta(padded.subarray(17, 17 + t22.length)), {
    name: "Token22",
    symbol: "T22",
    uri: `https://ipfs.io/ipfs/${CID}`,
  });

  // Truncated / malformed Token-2022 buffers return null without throwing.
  assert.equal(readToken2022Meta(new Uint8Array(82)), null);
  assert.equal(readToken2022Meta(t22.subarray(0, 170)), null);
  assert.equal(readToken2022Meta(t22.subarray(0, t22.length - 5)), null);
  const badAccountType = new Uint8Array(t22);
  badAccountType[165] = 2; // AccountType::Account, not Mint
  assert.equal(readToken2022Meta(badAccountType), null);
  const badTlvLen = new Uint8Array(174);
  badTlvLen[165] = 1;
  new DataView(badTlvLen.buffer).setUint16(166, 19, true);
  new DataView(badTlvLen.buffer).setUint16(168, 0xffff, true);
  assert.equal(readToken2022Meta(badTlvLen), null);

  // Metaplex valid buffer with NUL padding
  const metaplex = buildMetaplexAccount("Blood", "BLOOD", `https://pump.mypinata.cloud/ipfs/${CID}`);
  assert.deepEqual(readMetaplexMeta(metaplex), {
    name: "Blood",
    symbol: "BLOOD",
    uri: `https://pump.mypinata.cloud/ipfs/${CID}`,
  });

  // Empty Metaplex fields yield null
  assert.equal(readMetaplexMeta(buildMetaplexAccount("", "", "")), null);

  // Truncated / malformed Metaplex buffers return null without throwing.
  assert.equal(readMetaplexMeta(new Uint8Array(10)), null);
  const wrongKey = new Uint8Array(metaplex);
  wrongKey[0] = 1;
  assert.equal(readMetaplexMeta(wrongKey), null);
  assert.equal(readMetaplexMeta(metaplex.subarray(0, 80)), null);

  // Overflowing string length in Borsh field must not throw
  const overflow = new Uint8Array(100);
  overflow[0] = 4;
  new DataView(overflow.buffer).setUint32(65, 0xffffffff, true);
  assert.equal(readMetaplexMeta(overflow), null);
});

test("our own coin has its logo and its links without anybody being asked", () => {
  for (const [mint, about] of OWN_ABOUT) {
    assert.equal(new URL(about.image!).pathname, OWN_LOGOS.get(mint));
    assert.deepEqual(readMetadataJson({ ...about, website: about.links.site, twitter: about.links.x }), about);
  }
});
