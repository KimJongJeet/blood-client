/**
 * Deterministic Firedancer `protosol`-encoded conformance vector suite (62 vectors, all of our own)
 * + live directory loader (`--dir <path-to-firedancer-test-vectors>`) for `.fix` files.
 *
 * Covers all 4 core SVM conformance schemas:
 *   1. `sol_compat_elf_loader_v1`  (12 vectors: v0-v3 ELFs, relocations, v3 call-into-LDDW, malformed headers/sections)
 *   2. `sol_compat_vm_validate_v1` (14 vectors: sBPF v0-v3 verifier rules, r10 alignment, shifts, div-by-0, LDDW jump, CALLX)
 *   3. `sol_compat_vm_interp_v1`   (18 vectors: ALU64/ALU32 sign/zero ext, v2 SDIV/SREM/UHMUL/SHMUL/HOR64, shifts, endian,
 *                                   memory bounds, stack frames/depth 64, CALLX truncation & OOB, v3 call-into-LDDW runtime fault)
 *   4. `sol_compat_syscall_v1`     (18 vectors: SHA-256, Keccak-256, SHA-512, BLAKE3 disabled vs feature-gated multi-chunk,
 *                                   memcpy/memmove overlap, PDA derivation, Ed25519 curve ops, CPI C & Rust ABI, PDA signer CPI,
 *                                   CPI privilege escalation, native System transfer CPI, disallowed loader CPI)
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import {
  encodeFixture,
  Entrypoint,
  ErrKind,
  xxh64,
} from "./proto.mjs";

const MASK64 = 0xffffffffffffffffn;
export const TEXT_AT = 0x100000000n;
export const STACK_AT = 0x200000000n;
export const HEAP_AT = 0x300000000n;
export const INPUT_AT = 0x400000000n;

// Official Solana `blake3_syscall_enabled` feature gate (`HTW2pSyErTj4BV6KBM9NZ9VBUJVxt7sacNWcf76wtzb3`),
// encoded as first 8 bytes little-endian per `protosol/proto/context.proto`.
export const BLAKE3_SYSCALL_FEATURE_ID = 0xe994a4b8eeea84f4n;

// Standard Solana program pubkeys (32 bytes)
function base58To32(str) {
  const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const out = Buffer.alloc(32);
  for (const ch of str) {
    let carry = ALPHABET.indexOf(ch);
    if (carry < 0) throw new Error(`Invalid base58 char: ${ch}`);
    for (let k = 31; k >= 0; k--) {
      const sum = out[k] * 58 + carry;
      out[k] = sum & 0xff;
      carry = sum >> 8;
    }
  }
  return out;
}

export const PUBKEY_SYSTEM = base58To32("11111111111111111111111111111111");
export const PUBKEY_NATIVE_LOADER = base58To32("NativeLoader1111111111111111111111111111111");
export const PUBKEY_BPF_LOADER_2 = base58To32("BPFLoader2111111111111111111111111111111111");

function testKey(tagByte) {
  const b = Buffer.alloc(32, tagByte);
  b[0] = tagByte;
  b[31] = (tagByte ^ 0x5a) & 0xff;
  return b;
}

// ---------------------------------------------------------------------------
// sBPF instruction & ELF helpers (matching `svm/compare/lib.mjs` & `svm/elf.blood`)
// ---------------------------------------------------------------------------

export function murmur3(input) {
  const b = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
  const mul = (a, c) => Math.imul(a, c) >>> 0;
  const rot = (x, r) => ((x << r) | (x >>> (32 - r))) >>> 0;
  let h = 0;
  const n = b.length & ~3;
  for (let i = 0; i < n; i += 4) {
    let k = b.readUInt32LE(i);
    k = mul(rot(mul(k, 0xcc9e2d51), 15), 0x1b873593);
    h = (mul(rot((h ^ k) >>> 0, 13), 5) + 0xe6546b64) >>> 0;
  }
  let k = 0;
  for (let i = b.length - 1; i >= n; i--) {
    k = ((k << 8) | b[i]) >>> 0;
  }
  k = mul(rot(mul(k, 0xcc9e2d51), 15), 0x1b873593);
  h = (h ^ k ^ b.length) >>> 0;
  h = mul((h ^ (h >>> 16)) >>> 0, 0x85ebca6b);
  h = mul((h ^ (h >>> 13)) >>> 0, 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** Encodes one 8-byte sBPF instruction. */
export function ins(op, dst = 0, src = 0, off = 0, imm = 0) {
  const b = Buffer.alloc(8);
  b[0] = op & 0xff;
  b[1] = (dst & 0x0f) | ((src & 0x0f) << 4);
  b.writeInt16LE((off << 16) >> 16, 2);
  b.writeUInt32LE(Number(BigInt.asUintN(32, BigInt(imm))), 4);
  return b;
}

/** Encodes a 2-word (16-byte) LDDW instruction. */
export function lddw(dst, value64) {
  const v = BigInt.asUintN(64, BigInt(value64));
  return Buffer.concat([
    ins(0x18, dst, 0, 0, v & 0xffffffffn),
    ins(0x00, 0, 0, 0, (v >> 32n) & 0xffffffffn),
  ]);
}

export const EXIT = ins(0x95);

function words(...parts) {
  return Buffer.concat(parts);
}

/** Builds a valid sBPF v3 strict ELF binary. */
export function buildStrictElf(text, rodata = null, entry = 0) {
  const ro =
    rodata && rodata.length
      ? Buffer.concat([rodata, Buffer.alloc((8 - (rodata.length % 8)) % 8)])
      : null;
  const phnum = ro ? 2 : 1;
  const hdr = Buffer.alloc(64 + 56 * phnum);
  hdr.write("\x7fELF", 0, "latin1");
  hdr[4] = 2; // ELFCLASS64
  hdr[5] = 1; // ELFDATA2LSB
  hdr[6] = 1; // EV_CURRENT
  hdr.writeUInt16LE(3, 16); // ET_DYN
  hdr.writeUInt16LE(247, 18); // EM_BPF
  hdr.writeUInt32LE(1, 20); // EV_CURRENT
  hdr.writeBigUInt64LE(TEXT_AT + BigInt(8 * entry), 24);
  hdr.writeBigUInt64LE(64n, 32); // e_phoff
  hdr.writeUInt32LE(3, 48); // e_flags = sBPF v3
  hdr.writeUInt16LE(64, 52); // e_ehsize
  hdr.writeUInt16LE(56, 54); // e_phentsize
  hdr.writeUInt16LE(phnum, 56);
  hdr.writeUInt16LE(64, 58);

  let at = hdr.length;
  let p = 64;
  const addSeg = (flags, addr, len) => {
    hdr.writeUInt32LE(1, p); // PT_LOAD
    hdr.writeUInt32LE(flags, p + 4);
    hdr.writeBigUInt64LE(BigInt(at), p + 8);
    hdr.writeBigUInt64LE(addr, p + 16);
    hdr.writeBigUInt64LE(addr, p + 24);
    hdr.writeBigUInt64LE(BigInt(len), p + 32);
    hdr.writeBigUInt64LE(BigInt(len), p + 40);
    p += 56;
    at += len;
  };
  if (ro) addSeg(4, 0n, ro.length);
  const textOff = at;
  addSeg(1, TEXT_AT, text.length);
  return {
    elf: Buffer.concat(ro ? [hdr, ro, text] : [hdr, text]),
    rodata: ro ?? Buffer.alloc(0),
    textOff,
  };
}

/** Builds a valid sBPF v0/v1/v2 lenient ELF binary with optional relocations. */
export function buildLenientElf(
  version,
  text,
  rodata = Buffer.alloc(8),
  entry = 0,
  calls = [],
  lddws = [],
  machine = 247,
  opts = {}
) {
  const names = [...new Set(calls.map((c) => c[1]))];
  const pad = (b) => Buffer.concat([b, Buffer.alloc((8 - (b.length % 8)) % 8)]);
  const phnum = 2;
  const start = 64 + 56 * phnum;
  const parts = [];
  let at = start;
  const put = (b) => {
    const o = at;
    parts.push(b);
    at += b.length;
    return o;
  };

  const tAt = put(text);
  const roPad = pad(rodata.length ? rodata : Buffer.alloc(8));
  const rAt = put(roPad);

  let str = "\0";
  const nameOffs = names.map((n) => {
    const o = str.length;
    str += `${n}\0`;
    return o;
  });
  const sym = Buffer.alloc(24 * (names.length + 1));
  names.forEach((_, i) => {
    sym.writeUInt32LE(nameOffs[i], 24 * (i + 1));
    sym[24 * (i + 1) + 4] = 0x10; // STB_GLOBAL
  });
  const sAt = put(sym);

  const strB = pad(Buffer.from(str, "latin1"));
  const nAt = put(strB);

  const relCount = calls.length + lddws.length + (opts.extraRelocs?.length ?? 0);
  const rel = Buffer.alloc(16 * relCount);
  let k = 0;
  for (const p of lddws) {
    rel.writeBigUInt64LE(BigInt(tAt + 8 * p), 16 * k);
    rel.writeBigUInt64LE(8n, 16 * k + 8); // R_BPF_64_RELATIVE
    k++;
  }
  for (const [p, name] of calls) {
    rel.writeBigUInt64LE(BigInt(tAt + 8 * p), 16 * k);
    rel.writeBigUInt64LE((BigInt(names.indexOf(name) + 1) << 32n) | 10n, 16 * k + 8); // R_BPF_64_32
    k++;
  }
  for (const [offset, info] of opts.extraRelocs ?? []) {
    rel.writeBigUInt64LE(BigInt(offset), 16 * k);
    rel.writeBigUInt64LE(BigInt(info), 16 * k + 8);
    k++;
  }
  const relAt = put(rel);

  const dyn = [];
  const d = (a, b) => dyn.push(BigInt(a), BigInt(b));
  if (rel.length) {
    d(17, relAt);
    d(18, rel.length);
    d(19, 16);
  }
  d(6, sAt);
  d(11, 24);
  d(5, nAt);
  d(10, strB.length);
  d(0, 0);
  const dynB = Buffer.alloc(8 * dyn.length);
  dyn.forEach((x, i) => dynB.writeBigUInt64LE(x, 8 * i));
  const dAt = put(dynB);

  const secs = [
    ["", 0, 0, 0, 0, 0, 0],
    [".text", 1, 6, tAt, text.length, 0, 0],
    [".rodata", 1, 2, rAt, roPad.length, 0, 0],
    [".dynsym", 11, 2, sAt, sym.length, 4, 24],
    [".dynstr", 3, 2, nAt, strB.length, 0, 0],
    [".rel.dyn", 9, 2, relAt, rel.length, 3, 16],
    [".dynamic", 6, 3, dAt, dynB.length, 4, 16],
  ];
  if (opts.writableDataSection) {
    const wData = Buffer.alloc(8, 0x42);
    const wAt = put(wData);
    secs.push([".data", 1, 3, wAt, wData.length, 0, 0]); // SHF_WRITE | SHF_ALLOC
  }

  let sh = "";
  const shN = [...secs.map((s) => s[0]), ".shstrtab"].map((n) => {
    const o = sh.length;
    sh += `${n}\0`;
    return o;
  });
  const shB = pad(Buffer.from(sh, "latin1"));
  const shAt = put(shB);
  secs.push([".shstrtab", 3, 0, shAt, shB.length, 0, 0]);

  const table = Buffer.alloc(64 * secs.length);
  secs.forEach((s, i) => {
    const o = 64 * i;
    table.writeUInt32LE(shN[i], o);
    table.writeUInt32LE(s[1], o + 4);
    table.writeBigUInt64LE(BigInt(s[2]), o + 8);
    table.writeBigUInt64LE(BigInt(s[1] === 0 || s[0] === ".shstrtab" ? 0 : s[3]), o + 16);
    table.writeBigUInt64LE(BigInt(s[3]), o + 24);
    table.writeBigUInt64LE(BigInt(s[4]), o + 32);
    table.writeUInt32LE(s[5], o + 40);
    table.writeBigUInt64LE(8n, o + 48);
    table.writeBigUInt64LE(BigInt(s[6]), o + 56);
  });
  const tabAt = put(table);

  const hdr = Buffer.alloc(start);
  hdr.write("\x7fELF", 0, "latin1");
  hdr[4] = 2;
  hdr[5] = 1;
  hdr[6] = 1;
  hdr.writeUInt16LE(3, 16);
  hdr.writeUInt16LE(machine, 18);
  hdr.writeUInt32LE(1, 20);
  hdr.writeBigUInt64LE(BigInt(tAt + 8 * entry), 24);
  hdr.writeBigUInt64LE(64n, 32);
  hdr.writeBigUInt64LE(BigInt(tabAt), 40);
  hdr.writeUInt32LE(version, 48);
  hdr.writeUInt16LE(64, 52);
  hdr.writeUInt16LE(56, 54);
  hdr.writeUInt16LE(phnum, 56);
  hdr.writeUInt16LE(64, 58);
  hdr.writeUInt16LE(secs.length, 60);
  hdr.writeUInt16LE(secs.length - 1, 62);

  const seg = (p, type, flags, o, len) => {
    hdr.writeUInt32LE(type, p);
    hdr.writeUInt32LE(flags, p + 4);
    for (const q of [8, 16, 24]) hdr.writeBigUInt64LE(BigInt(o), p + q);
    hdr.writeBigUInt64LE(BigInt(len), p + 32);
    hdr.writeBigUInt64LE(BigInt(len), p + 40);
    hdr.writeBigUInt64LE(8n, p + 48);
  };
  seg(64, 1, 5, tAt, dAt + dynB.length - tAt);
  seg(120, 2, 6, dAt, dynB.length);

  return {
    elf: Buffer.concat([hdr, ...parts]),
    textAt: tAt,
    rodataAt: rAt,
  };
}

// ---------------------------------------------------------------------------
// Heap layout helpers for hash, PDA, curve, and CPI syscalls
// ---------------------------------------------------------------------------

/** Builds a slice table + payloads at `HEAP_AT + 0`, returning `{ heapPrefix, listAddr, count, outAddr }`. */
function buildSliceHeap(slices, outOffset = 4096) {
  const tableBytes = slices.length * 16;
  const payloadStart = Math.max(32, tableBytes);
  let cursor = payloadStart;
  const header = Buffer.alloc(payloadStart);
  const payloads = [];
  for (let i = 0; i < slices.length; i++) {
    const s = Buffer.isBuffer(slices[i]) ? slices[i] : Buffer.from(slices[i]);
    header.writeBigUInt64LE(HEAP_AT + BigInt(cursor), i * 16);
    header.writeBigUInt64LE(BigInt(s.length), i * 16 + 8);
    payloads.push(s);
    cursor += s.length;
  }
  return {
    heapPrefix: Buffer.concat([header, ...payloads]),
    listAddr: HEAP_AT,
    count: BigInt(slices.length),
    outAddr: HEAP_AT + BigInt(outOffset),
    outOffset,
  };
}

/** Deterministic `i % 251` sequence matching official BLAKE3 test vectors. */
function blake3SeqBytes(n) {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = i % 251;
  return b;
}

/**
 * Computes exact Solana serialized account addresses produced by `Run.pack` (`svm/input.blood`)
 * for non-deprecated loaders (`frame.old == false`).
 */
function computePackedAccountSpots(accounts, instrAccounts) {
  let cursor = 8n; // u64 account count
  const seen = new Map();
  const spots = [];
  for (let i = 0; i < instrAccounts.length; i++) {
    const idx = instrAccounts[i].index;
    if (seen.has(idx)) {
      spots.push(seen.get(idx));
      cursor += 8n;
      continue;
    }
    const acct = accounts[idx];
    const dataLen = BigInt(acct.data?.length ?? 0);
    const keyAt = INPUT_AT + cursor + 8n;
    const ownerAt = INPUT_AT + cursor + 40n;
    const lamportsAt = INPUT_AT + cursor + 72n;
    const dataLenAt = INPUT_AT + cursor + 80n;
    const dataAt = INPUT_AT + cursor + 88n;
    const spot = { keyAt, ownerAt, lamportsAt, dataLenAt, dataAt, dataLen };
    seen.set(idx, spot);
    spots.push(spot);

    const room = dataLen + 10240n;
    const pad = (8n - (dataLen % 8n)) % 8n;
    cursor += 88n + room + pad + 8n; // +8 rent_epoch
  }
  return spots;
}

/**
 * Builds C-ABI CPI structures (`SolInstruction`, `SolAccountMeta[]`, `SolAccountInfo[]`,
 * optional `signer_seeds`) in `heap_prefix` starting at `HEAP_AT`.
 */
function buildCpiCHeap({ calleePubkey, metas, infos, data = Buffer.alloc(0), signerSeeds = [] }) {
  const chunks = [];
  let cursor = 0n;
  const alloc = (buf) => {
    const pad = Number((8n - (cursor % 8n)) % 8n);
    if (pad) {
      chunks.push(Buffer.alloc(pad));
      cursor += BigInt(pad);
    }
    const addr = HEAP_AT + cursor;
    chunks.push(buf);
    cursor += BigInt(buf.length);
    return addr;
  };

  // Reserve space for SolInstruction (40 bytes) at offset 0
  const solIxBuf = Buffer.alloc(40);
  const solIxAddr = alloc(solIxBuf);

  const calleeAddr = alloc(Buffer.from(calleePubkey));
  const dataAddr = alloc(data.length ? Buffer.from(data) : Buffer.alloc(8));

  // Account metas (16B each: pubkey_addr u64, is_writable u8, is_signer u8, pad[6])
  const metaPubkeyAddrs = metas.map((m) => alloc(Buffer.from(m.pubkey)));
  const metasBuf = Buffer.alloc(metas.length * 16);
  metas.forEach((m, i) => {
    metasBuf.writeBigUInt64LE(metaPubkeyAddrs[i], i * 16);
    metasBuf[i * 16 + 8] = m.is_writable ? 1 : 0;
    metasBuf[i * 16 + 9] = m.is_signer ? 1 : 0;
  });
  const metasAddr = metas.length ? alloc(metasBuf) : HEAP_AT;

  // Fill SolInstruction
  solIxBuf.writeBigUInt64LE(calleeAddr, 0);
  solIxBuf.writeBigUInt64LE(metasAddr, 8);
  solIxBuf.writeBigUInt64LE(BigInt(metas.length), 16);
  solIxBuf.writeBigUInt64LE(dataAddr, 24);
  solIxBuf.writeBigUInt64LE(BigInt(data.length), 32);

  // SolAccountInfo[] (56B each: key, lamports, data_len, data, owner, rent_epoch, is_signer, is_writable, executable)
  const infosBuf = Buffer.alloc(infos.length * 56);
  infos.forEach((info, i) => {
    const o = i * 56;
    infosBuf.writeBigUInt64LE(info.keyAt, o + 0);
    infosBuf.writeBigUInt64LE(info.lamportsAt, o + 8);
    infosBuf.writeBigUInt64LE(info.dataLen, o + 16);
    infosBuf.writeBigUInt64LE(info.dataAt, o + 24);
    infosBuf.writeBigUInt64LE(info.ownerAt, o + 32);
    infosBuf.writeBigUInt64LE(MASK64, o + 40);
    infosBuf[o + 48] = info.is_signer ? 1 : 0;
    infosBuf[o + 49] = info.is_writable ? 1 : 0;
    infosBuf[o + 50] = info.executable ? 1 : 0;
  });
  const infosAddr = infos.length ? alloc(infosBuf) : HEAP_AT;

  // Signer seeds: outer array of { seeds_addr, seeds_len }, each inner array of { ptr, len }
  let signersAddr = 0n;
  if (signerSeeds.length > 0) {
    const signerEntries = [];
    for (const seedList of signerSeeds) {
      const seedAddrs = seedList.map((s) => alloc(Buffer.from(s)));
      const inner = Buffer.alloc(seedList.length * 16);
      seedList.forEach((s, j) => {
        inner.writeBigUInt64LE(seedAddrs[j], j * 16);
        inner.writeBigUInt64LE(BigInt(s.length), j * 16 + 8);
      });
      const innerAddr = alloc(inner);
      signerEntries.push({ addr: innerAddr, len: BigInt(seedList.length) });
    }
    const outer = Buffer.alloc(signerEntries.length * 16);
    signerEntries.forEach((e, i) => {
      outer.writeBigUInt64LE(e.addr, i * 16);
      outer.writeBigUInt64LE(e.len, i * 16 + 8);
    });
    signersAddr = alloc(outer);
  }

  return {
    heapPrefix: Buffer.concat(chunks),
    r1: solIxAddr,
    r2: infosAddr,
    r3: BigInt(infos.length),
    r4: signersAddr,
    r5: BigInt(signerSeeds.length),
  };
}

/**
 * Builds Rust-ABI CPI structures (`StableInstruction` 80B + `AccountInfo` 48B with
 * Rc<RefCell<...>> 24B box headers matching `svm/calls.blood` lines 107-130 & 264-275).
 */
function buildCpiRustHeap({ calleePubkey, metas, infos, data = Buffer.alloc(0) }) {
  const chunks = [];
  let cursor = 0n;
  const alloc = (buf) => {
    const pad = Number((8n - (cursor % 8n)) % 8n);
    if (pad) {
      chunks.push(Buffer.alloc(pad));
      cursor += BigInt(pad);
    }
    const addr = HEAP_AT + cursor;
    chunks.push(buf);
    cursor += BigInt(buf.length);
    return addr;
  };

  // StableInstruction (80B):
  // +0: accounts.ptr, +8: accounts.cap, +16: accounts.len
  // +24: data.ptr, +32: data.cap, +40: data.len
  // +48: program_id (32B)
  const ixBuf = Buffer.alloc(80);
  const ixAddr = alloc(ixBuf);

  // AccountMeta (34B each: pubkey[32], is_signer u8, is_writable u8)
  const metasBuf = Buffer.alloc(metas.length * 34);
  metas.forEach((m, i) => {
    Buffer.from(m.pubkey).copy(metasBuf, i * 34);
    metasBuf[i * 34 + 32] = m.is_signer ? 1 : 0;
    metasBuf[i * 34 + 33] = m.is_writable ? 1 : 0;
  });
  const metasAddr = metas.length ? alloc(metasBuf) : HEAP_AT;
  const dataAddr = alloc(data.length ? Buffer.from(data) : Buffer.alloc(8));

  ixBuf.writeBigUInt64LE(metasAddr, 0);
  ixBuf.writeBigUInt64LE(BigInt(metas.length), 8);
  ixBuf.writeBigUInt64LE(BigInt(metas.length), 16);
  ixBuf.writeBigUInt64LE(dataAddr, 24);
  ixBuf.writeBigUInt64LE(BigInt(data.length), 32);
  ixBuf.writeBigUInt64LE(BigInt(data.length), 40);
  Buffer.from(calleePubkey).copy(ixBuf, 48);

  // AccountInfo (48B each): +0 key_ptr, +8 rc_lamports_ptr, +16 rc_data_ptr, +24 owner_ptr, +32 rent_epoch, +40 flags
  const infosBuf = Buffer.alloc(infos.length * 48);
  infos.forEach((info, i) => {
    const lamBox = Buffer.alloc(32); // 24B RcBox+RefCell header + 8B ptr to lamports
    lamBox.writeBigUInt64LE(info.lamportsAt, 24);
    const lamBoxAddr = alloc(lamBox);

    const dataBox = Buffer.alloc(40); // 24B RcBox+RefCell header + { data_ptr u64, data_len u64 }
    dataBox.writeBigUInt64LE(info.dataAt, 24);
    dataBox.writeBigUInt64LE(info.dataLen, 32);
    const dataBoxAddr = alloc(dataBox);

    const o = i * 48;
    infosBuf.writeBigUInt64LE(info.keyAt, o + 0);
    infosBuf.writeBigUInt64LE(lamBoxAddr, o + 8);
    infosBuf.writeBigUInt64LE(dataBoxAddr, o + 16);
    infosBuf.writeBigUInt64LE(info.ownerAt, o + 24);
    infosBuf.writeBigUInt64LE(MASK64, o + 32);
    infosBuf[o + 40] = info.is_signer ? 1 : 0;
    infosBuf[o + 41] = info.is_writable ? 1 : 0;
    infosBuf[o + 42] = info.executable ? 1 : 0;
  });
  const infosAddr = infos.length ? alloc(infosBuf) : HEAP_AT;

  return {
    heapPrefix: Buffer.concat(chunks),
    r1: ixAddr,
    r2: infosAddr,
    r3: BigInt(infos.length),
    r4: 0n,
    r5: 0n,
  };
}

// ---------------------------------------------------------------------------
// Fixture builders (all encoded into authentic `protosol` protobuf wire bytes)
// ---------------------------------------------------------------------------

/** The hash of the places of functions in the text, eight bytes for each of them. */
const functionsHash = (...places) => {
  const bytes = Buffer.alloc(8 * places.length);
  places.forEach((place, i) => bytes.writeBigUInt64LE(place, 8 * i));
  return xxh64(bytes);
};

/** What these expect is what Solana's own crate (`solana-sbpf`, d7b943f6) says of the same file. */
function elfCase(id, category, elfData, expectedOutput, meta = {}) {
  return {
    id,
    category,
    wire: encodeFixture(
      Entrypoint.ELF_LOADER,
      { elf_data: elfData, deploy_checks: true },
      expectedOutput
    ),
    meta: { golden: true, ...meta },
  };
}

function validateCase(id, category, sbpfVersion, rodata, expectedOk, meta = {}) {
  return {
    id,
    category,
    wire: encodeFixture(
      Entrypoint.VM_VALIDATE,
      { vm_ctx: { rodata, sbpf_version: sbpfVersion } },
      expectedOk ? { result: 0, success: true } : { result: 1, success: false }
    ),
    meta: { golden: true, ...meta },
  };
}

function interpCase(id, category, { vm_ctx, instr_ctx = {}, syscall_invocation = {} }, expectedOutput, meta = {}) {
  const fullInstr = {
    program_id: testKey(0xaa),
    cu_avail: 1000n,
    ...instr_ctx,
  };
  return {
    id,
    category,
    wire: encodeFixture(
      Entrypoint.VM_INTERP,
      {
        vm_ctx: { heap_max: 32768n, sbpf_version: 3, ...vm_ctx },
        instr_ctx: fullInstr,
        syscall_invocation,
      },
      expectedOutput
    ),
    meta: { golden: true, checkCu: true, ...meta },
  };
}

function syscallCase(id, category, { vm_ctx = {}, instr_ctx = {}, syscall_invocation }, expectedOutput, meta = {}) {
  const fullInstr = {
    program_id: testKey(0xbb),
    cu_avail: 100000n,
    ...instr_ctx,
  };
  return {
    id,
    category,
    wire: encodeFixture(
      Entrypoint.SYSCALL,
      {
        vm_ctx: { heap_max: 32768n, sbpf_version: 3, ...vm_ctx },
        instr_ctx: fullInstr,
        syscall_invocation,
      },
      expectedOutput
    ),
    meta: { golden: true, checkCu: true, ...meta },
  };
}

// ---------------------------------------------------------------------------
// 62 Golden Protosol-Encoded Conformance Vectors, all of our own
// ---------------------------------------------------------------------------

export function buildGoldenVectors() {
  const vectors = [];

  // =========================================================================
  // 1. ELF LOADER (`sol_compat_elf_loader_v1`) — 12 vectors
  // =========================================================================

  {
    const text = words(ins(0xb7, 0, 0, 0, 0), EXIT);
    const { elf } = buildStrictElf(text, null, 0);
    vectors.push(
      elfCase("elf/v3-strict-minimal-ok", "elf_loader", elf, {
        err_code: 0,
        rodata_hash: xxh64(Buffer.alloc(0)),
        text_cnt: 2n,
        text_off: 0n, // the text has an address of its own in version 3
        entry_pc: 0n,
        calldests_hash: functionsHash(), // and calls say how far away the function is
      })
    );
  }

  {
    const ro = Buffer.from("blood-svm-rodata", "utf8");
    const text = words(ins(0xb7, 1, 0, 0, 7), ins(0xb7, 0, 0, 0, 0), EXIT);
    const { elf, rodata } = buildStrictElf(text, ro, 1);
    vectors.push(
      elfCase("elf/v3-strict-rodata-entry-offset-ok", "elf_loader", elf, {
        err_code: 0,
        rodata_hash: xxh64(rodata),
        text_cnt: 3n,
        text_off: 0n,
        entry_pc: 1n,
        calldests_hash: functionsHash(),
      })
    );
  }

  {
    // sBPF v0 lenient ELF with BOTH R_BPF_64_RELATIVE (LDDW relocation) and R_BPF_64_32 (sol_sha256 syscall)
    const ro = Buffer.from("reloc-data-01234", "utf8");
    const text = words(
      lddw(1, 176 + 32), // relocatable LDDW pointing at rodata offset
      ins(0x85, 0, 0, 0, -1), // sol_sha256 via R_BPF_64_32
      ins(0xb7, 0, 0, 0, 0),
      EXIT
    );
    const { elf, textAt } = buildLenientElf(0, text, ro, 0, [[2, "sol_sha256"]], [0]);
    vectors.push(
      elfCase("elf/v0-lenient-reloc-syscall-and-lddw-ok", "elf_loader", elf, {
        err_code: 0,
        rodata_hash: 0x681e21dd611aac8en,
        text_cnt: 5n,
        text_off: BigInt(textAt),
        entry_pc: 0n,
        calldests_hash: functionsHash(0n), // the entry alone
      })
    );
  }

  {
    // sBPF v1 lenient ELF using EM_SBPF (263) + dynamic r10 frame adjustment
    const text = words(ins(0x07, 10, 0, 0, -64), ins(0xb7, 0, 0, 0, 42), EXIT);
    const { elf, textAt } = buildLenientElf(1, text, Buffer.alloc(8), 0, [], [], 263);
    vectors.push(
      elfCase("elf/v1-lenient-dynamic-frame-em-sbpf-ok", "elf_loader", elf, {
        err_code: 0,
        rodata_hash: 0xdf3f3897df78799cn,
        text_cnt: 3n,
        text_off: BigInt(textAt),
        entry_pc: 0n,
        calldests_hash: functionsHash(0n),
      })
    );
  }

  {
    // sBPF v2 lenient ELF using v2 PQR SDIV64 (0xde) & HOR64K (0xf7) & v2 store (0x9f)
    const text = words(
      ins(0xb4, 1, 0, 0, 0x11111111),
      ins(0xf7, 1, 0, 0, 0x22222222),
      ins(0xb7, 2, 0, 0, 3),
      ins(0xde, 1, 2, 0, 0),
      ins(0x9f, 10, 1, -8, 0),
      EXIT
    );
    const { elf, textAt } = buildLenientElf(2, text, Buffer.alloc(8), 0, [], [], 247);
    vectors.push(
      elfCase("elf/v2-lenient-pqr-hor64-mem-ok", "elf_loader", elf, {
        err_code: 0,
        rodata_hash: 0x54437f9b0f6052d1n,
        text_cnt: 6n,
        text_off: BigInt(textAt),
        entry_pc: 0n,
        calldests_hash: functionsHash(0n),
      })
    );
  }

  {
    // Critical Agave/LiteSVM 1.6.5 rule: v3 internal CALL targeting LDDW 2nd word MUST load cleanly!
    const text = words(
      EXIT,
      ins(0x85, 0, 1, 0, 1), // internal call to PC 3 (LDDW continuation word)
      lddw(1, 0x0000000200000001n),
      EXIT
    );
    const { elf } = buildStrictElf(text, null, 0);
    vectors.push(
      elfCase("elf/v3-call-into-lddw-loads-ok", "elf_loader", elf, {
        err_code: 0,
        rodata_hash: xxh64(Buffer.alloc(0)),
        text_cnt: 5n,
        text_off: 0n,
        entry_pc: 0n,
        calldests_hash: functionsHash(),
      })
    );
  }

  {
    const { elf } = buildStrictElf(words(EXIT));
    const bad = Buffer.from(elf);
    bad[0] = 0x00; // corrupt ELF magic
    vectors.push(elfCase("elf/reject-bad-magic", "elf_loader", bad, { err_code: 1 })); // FailedToParse
  }

  {
    vectors.push(
      elfCase("elf/reject-truncated-header", "elf_loader", Buffer.from("\x7fELF\x02\x01\x01", "latin1"), {
        err_code: 21, // ValueOutOfBounds
      })
    );
  }

  {
    const { elf } = buildStrictElf(words(EXIT));
    const v4 = Buffer.from(elf);
    v4.writeUInt32LE(4, 48); // e_flags = 4 (unsupported)
    vectors.push(
      elfCase("elf/reject-unsupported-version-v4", "elf_loader", v4, { err_code: 22 }) // UnsupportedSBPFVersion
    );
  }

  {
    const { elf } = buildStrictElf(words(ins(0xb7, 0, 0, 0, 0), EXIT));
    const badEntry = Buffer.from(elf);
    badEntry.writeBigUInt64LE(TEXT_AT + 4n, 24); // unaligned entry_pc
    vectors.push(
      elfCase("elf/reject-v3-unaligned-entry", "elf_loader", badEntry, { err_code: 1 }) // FailedToParse
    );
  }

  {
    const { elf } = buildLenientElf(0, words(EXIT), Buffer.alloc(8), 0, [], [], 247, {
      writableDataSection: true,
    });
    vectors.push(
      elfCase("elf/reject-lenient-writable-data-section", "elf_loader", elf, { err_code: 14 }) // WritableSectionNotSupported
    );
  }

  {
    const { elf } = buildLenientElf(0, words(ins(0xb7, 0, 0, 0, 0), EXIT), Buffer.alloc(8), 0, [], [], 247, {
      extraRelocs: [[176, 99]], // invalid relocation type 99
    });
    vectors.push(
      elfCase("elf/reject-lenient-bad-reloc-type", "elf_loader", elf, { err_code: 17 }) // UnknownRelocation
    );
  }

  // =========================================================================
  // 2. VM VALIDATE (`sol_compat_vm_validate_v1`) — 14 vectors
  // =========================================================================

  vectors.push(
    validateCase(
      "validate/v0-valid-lddw-and-jump-past-ok",
      "vm_validate",
      0,
      words(ins(0x05, 0, 0, 2, 0), lddw(1, 0x1122334455667788n), EXIT),
      true
    ),
    validateCase(
      "validate/v1-valid-r10-frame-align-ok",
      "vm_validate",
      1,
      words(ins(0x07, 10, 0, 0, -64), ins(0x07, 10, 0, 0, 128), EXIT),
      true
    ),
    validateCase(
      "validate/v2-valid-pqr-and-hor64-ok",
      "vm_validate",
      2,
      words(ins(0xf7, 1, 0, 0, 0x1234), ins(0xde, 1, 2, 0, 0), EXIT),
      true
    ),
    validateCase(
      "validate/v3-valid-jmp32-ok",
      "vm_validate",
      3,
      words(ins(0x16, 1, 0, 1, 5), ins(0xb7, 0, 0, 0, 1), EXIT),
      true
    ),
    validateCase(
      "validate/reject-unknown-opcode",
      "vm_validate",
      0,
      words(ins(0xb7, 0, 0, 0, 0), ins(0x06, 0, 0, 0, 0)),
      false,
      { expectErrAt: 1 }
    ),
    validateCase(
      "validate/reject-invalid-register-r11",
      "vm_validate",
      3,
      words(ins(0xb7, 11, 0, 0, 1), EXIT),
      false,
      { expectErrAt: 0 }
    ),
    validateCase(
      "validate/reject-write-r10-in-v3",
      "vm_validate",
      3,
      words(ins(0x07, 10, 0, 0, 64), EXIT),
      false,
      { expectErrAt: 0 }
    ),
    validateCase(
      "validate/reject-unaligned-r10-in-v1",
      "vm_validate",
      1,
      words(ins(0x07, 10, 0, 0, 8), EXIT),
      false,
      { expectErrAt: 0 }
    ),
    validateCase(
      "validate/reject-div-by-zero-imm",
      "vm_validate",
      0,
      words(ins(0x37, 1, 0, 0, 0), EXIT),
      false,
      { expectErrAt: 0 }
    ),
    validateCase(
      "validate/reject-shift-overflow-64-imm",
      "vm_validate",
      0,
      words(ins(0x67, 1, 0, 0, 64), EXIT),
      false,
      { expectErrAt: 0 }
    ),
    validateCase(
      "validate/reject-jump-into-lddw-second-word",
      "vm_validate",
      3,
      words(ins(0x05, 0, 0, 1, 0), lddw(1, 7n), EXIT),
      false,
      { expectErrAt: 0 }
    ),
    validateCase(
      "validate/reject-callx-frame-register-r10",
      "vm_validate",
      3,
      words(ins(0x8d, 10, 0, 0, 0), EXIT),
      false,
      { expectErrAt: 0 }
    ),
    validateCase(
      "validate/reject-v2-legacy-lddw",
      "vm_validate",
      2,
      words(lddw(1, 123n), EXIT),
      false,
      { expectErrAt: 0 }
    ),
    validateCase(
      "validate/reject-v0-jmp32-not-enabled",
      "vm_validate",
      0,
      words(ins(0x16, 1, 0, 0, 0), EXIT),
      false,
      { expectErrAt: 0 }
    )
  );

  // =========================================================================
  // 3. VM INTERPRETER (`sol_compat_vm_interp_v1`) — 18 vectors
  // =========================================================================

  // 3.1 ALU64 add/sub/mul/div/mod + wrapping underflow + unsigned u64 max / max
  vectors.push(
    interpCase(
      "interp/alu64-add-sub-mul-div-mod",
      "vm_interp_alu",
      {
        vm_ctx: {
          sbpf_version: 3,
          rodata: words(
            ins(0x07, 1, 0, 0, -7), // r1 = 5 + (-7) = -2 (0xfffffffffffffffe)
            ins(0x3f, 2, 3, 0, 0), // r2 = 100 / 7 = 14
            ins(0x9f, 4, 3, 0, 0), // r4 = 100 % 7 = 2
            ins(0x37, 5, 0, 0, -1), // r5 = 0xffffffffffffffff / 0xffffffffffffffff = 1
            ins(0x0f, 0, 2, 0, 0), // r0 = 14
            ins(0x0f, 0, 4, 0, 0), // r0 = 16
            ins(0x0f, 0, 5, 0, 0), // r0 = 17
            EXIT
          ),
          r1: 5n,
          r2: 100n,
          r3: 7n,
          r4: 100n,
          r5: MASK64,
        },
        instr_ctx: { cu_avail: 100n },
      },
      { r0: 17n, r1: 0xfffffffffffffffen, r2: 14n, r4: 2n, r5: 1n, cu_avail: 92n }
    )
  );

  // 3.2 ALU64 DIV by zero fault
  vectors.push(
    interpCase(
      "interp/alu64-div-by-zero-fault",
      "vm_interp_alu",
      {
        vm_ctx: {
          sbpf_version: 3,
          rodata: words(ins(0x3f, 1, 2, 0, 0), EXIT),
          r1: 42n,
          r2: 0n,
        },
        instr_ctx: { cu_avail: 10n },
      },
      { error: 5n, error_kind: ErrKind.EBPF, cu_avail: 9n },
      { regMask: (1 << 1) | (1 << 2) }
    )
  );

  // 3.3 ALU32 sign-extension (ADD32/SUB32/MUL32) vs zero-extension (DIV32/OR32/MOV32) in v3
  vectors.push(
    interpCase(
      "interp/alu32-sign-ext-vs-zero-ext",
      "vm_interp_alu",
      {
        vm_ctx: {
          sbpf_version: 3,
          rodata: words(
            ins(0x04, 1, 0, 0, 1), // ADD32K 0x7fffffff + 1 -> 0xffffffff80000000
            ins(0x14, 2, 0, 0, 1), // SUB32K 0 - 1 -> 0xffffffffffffffff
            ins(0x24, 3, 0, 0, 0x8000), // MUL32K 0x10000 * 0x8000 -> 0xffffffff80000000
            ins(0x34, 4, 0, 0, 7), // DIV32K 0xf_0000_0064 / 7 -> 14 (upper bits cleared)
            ins(0xbc, 5, 1, 0, 0), // MOV32 r5, r1 -> 0x80000000 (zero-extended)
            ins(0xbf, 0, 4, 0, 0),
            EXIT
          ),
          r1: 0x7fffffffn,
          r2: 0n,
          r3: 0x10000n,
          r4: 0xf00000064n,
        },
        instr_ctx: { cu_avail: 50n },
      },
      {
        r0: 14n,
        r1: 0xffffffff80000000n,
        r2: 0xffffffffffffffffn,
        r3: 0xffffffff80000000n,
        r4: 14n,
        r5: 0x80000000n,
        cu_avail: 43n,
      },
      { regMask: (1 << 1) | (1 << 2) | (1 << 3) | (1 << 4) }
    )
  );

  // 3.4 ALU32 DIV by zero when upper 32 bits are non-zero (only low 32 bits matter!)
  vectors.push(
    interpCase(
      "interp/alu32-div-by-zero-high-bits-ignored",
      "vm_interp_alu",
      {
        vm_ctx: {
          sbpf_version: 3,
          rodata: words(ins(0x3c, 1, 2, 0, 0), EXIT),
          r1: 10n,
          r2: 0xf00000000n,
        },
        instr_ctx: { cu_avail: 10n },
      },
      { error: 5n, error_kind: ErrKind.EBPF, cu_avail: 9n }
    )
  );

  // 3.5 sBPF v2 SDIV64, SREM64, UHMUL, SHMUL, HOR64K
  vectors.push(
    interpCase(
      "interp/v2-sdiv64-srem64-uhmul-shmul-hor64",
      "vm_interp_alu",
      {
        vm_ctx: {
          sbpf_version: 2,
          rodata: words(
            ins(0xde, 1, 2, 0, 0), // SDIV64: -7 / 2 = -3 (0xfffffffffffffffd)
            ins(0xfe, 3, 2, 0, 0), // SREM64: -7 % 2 = -1 (0xffffffffffffffff)
            ins(0x36, 4, 0, 0, 4), // UHMULK: 0x8000000000000000 * 4 >> 64 = 2
            ins(0xb6, 5, 0, 0, -4), // SHMULK: (-2^63) * (-4) >> 64 = 2
            ins(0xf7, 6, 0, 0, 0x12), // HOR64K: 5 | (0x12 << 32) = 0x12_0000_0005
            ins(0xbf, 0, 4, 0, 0),
            EXIT
          ),
          r1: 0xfffffffffffffff9n, // -7
          r2: 2n,
          r3: 0xfffffffffffffff9n, // -7
          r4: 0x8000000000000000n,
          r5: 0x8000000000000000n,
          r6: 5n,
        },
        instr_ctx: { cu_avail: 50n },
      },
      {
        r0: 2n,
        r1: 0xfffffffffffffffdn,
        r3: 0xffffffffffffffffn,
        r4: 2n,
        r5: 2n,
        r6: 0x1200000005n,
        cu_avail: 43n,
      }
    )
  );

  // 3.6 sBPF v2 SDIV64 INT64_MIN / -1 -> DivideOverflow
  vectors.push(
    interpCase(
      "interp/v2-sdiv64-min-by-neg1-overflow",
      "vm_interp_alu",
      {
        vm_ctx: {
          sbpf_version: 2,
          rodata: words(ins(0xde, 1, 2, 0, 0), EXIT),
          r1: 0x8000000000000000n,
          r2: MASK64,
        },
        instr_ctx: { cu_avail: 10n },
      },
      { error: 6n, error_kind: ErrKind.EBPF, cu_avail: 9n }
    )
  );

  // 3.7 sBPF v2 SDIV32 INT32_MIN / -1 -> DivideOverflow
  vectors.push(
    interpCase(
      "interp/v2-sdiv32-min-by-neg1-overflow",
      "vm_interp_alu",
      {
        vm_ctx: {
          sbpf_version: 2,
          rodata: words(ins(0xce, 1, 2, 0, 0), EXIT),
          r1: 0x80000000n,
          r2: 0xffffffffn,
        },
        instr_ctx: { cu_avail: 10n },
      },
      { error: 6n, error_kind: ErrKind.EBPF, cu_avail: 9n }
    )
  );

  // 3.8 Shifts: LSH64, RSH64, ARSH64, ARSH32, and register shift-count masking (64+3, 32+3)
  vectors.push(
    interpCase(
      "interp/shifts-lsh-rsh-arsh-64-and-32-masking",
      "vm_interp_alu",
      {
        vm_ctx: {
          sbpf_version: 3,
          rodata: words(
            ins(0xc7, 1, 0, 0, 63), // ARSH64K 0x8000..00 >> 63 = -1
            ins(0x77, 2, 0, 0, 63), // RSH64K  0x8000..00 >> 63 = 1
            ins(0xc4, 3, 0, 0, 31), // ARSH32K 0xf_8000_0000 >> 31 = 0xffffffff
            ins(0x6f, 4, 5, 0, 0), // LSH64 1 << (67 & 63) = 8
            ins(0x6c, 6, 7, 0, 0), // LSH32 1 << (35 & 31) = 8
            ins(0x0f, 0, 4, 0, 0),
            ins(0x0f, 0, 6, 0, 0),
            EXIT
          ),
          r1: 0x8000000000000000n,
          r2: 0x8000000000000000n,
          r3: 0xf80000000n,
          r4: 1n,
          r5: 67n,
          r6: 1n,
          r7: 35n,
        },
        instr_ctx: { cu_avail: 50n },
      },
      {
        r0: 16n,
        r1: MASK64,
        r2: 1n,
        r3: 0xffffffffn,
        r4: 8n,
        r6: 8n,
        cu_avail: 42n,
      }
    )
  );

  // 3.9 Endianness ops: LE16, LE32, BE16, BE32, BE64
  vectors.push(
    interpCase(
      "interp/endian-le16-le32-be16-be32-be64",
      "vm_interp_alu",
      {
        vm_ctx: {
          sbpf_version: 3,
          rodata: words(
            ins(0xd4, 1, 0, 0, 16), // LE16 -> 0x7788
            ins(0xd4, 2, 0, 0, 32), // LE32 -> 0x55667788
            ins(0xdc, 3, 0, 0, 16), // BE16 -> 0x8877
            ins(0xdc, 4, 0, 0, 32), // BE32 -> 0x88776655
            ins(0xdc, 5, 0, 0, 64), // BE64 -> 0x8877665544332211
            ins(0xbf, 0, 5, 0, 0),
            EXIT
          ),
          r1: 0x1122334455667788n,
          r2: 0x1122334455667788n,
          r3: 0x1122334455667788n,
          r4: 0x1122334455667788n,
          r5: 0x1122334455667788n,
        },
        instr_ctx: { cu_avail: 50n },
      },
      {
        r0: 0x8877665544332211n,
        r1: 0x7788n,
        r2: 0x55667788n,
        r3: 0x8877n,
        r4: 0x88776655n,
        r5: 0x8877665544332211n,
        cu_avail: 43n,
      }
    )
  );

  // 3.10 sBPF v3 JMP32 ignores upper 32 bits
  vectors.push(
    interpCase(
      "interp/v3-jmp32-ignores-upper-bits",
      "vm_interp_alu",
      {
        vm_ctx: {
          sbpf_version: 3,
          rodata: words(
            ins(0x1e, 1, 2, 1, 0), // JEQ32 r1, r2, +1 (low 32 bits both 5 -> TAKEN!)
            ins(0xb7, 0, 0, 0, 99),
            ins(0xce, 3, 4, 1, 0), // JSLT32 r3 (-1), r4 (5) -> TAKEN!
            ins(0xb7, 0, 0, 0, 88),
            ins(0xb7, 0, 0, 0, 7),
            EXIT
          ),
          r1: 0x900000005n,
          r2: 0x100000005n,
          r3: 0x1ffffffffn, // low 32 = -1
          r4: 0x900000005n, // low 32 = 5
        },
        instr_ctx: { cu_avail: 50n },
      },
      { r0: 7n, cu_avail: 46n }
    )
  );

  // 3.11 Memory bounds: stack multi-width ST1K/ST2K/ST4K/ST8K + heap top boundary + v3 rodata read at 0
  {
    const ro = Buffer.from([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]);
    const text = words(
      ins(0x7a, 10, 0, -8, -2), // ST8K [r10-8], -2
      ins(0x72, 10, 0, -8, 0x11), // ST1K
      ins(0x6a, 10, 0, -6, 0x2233), // ST2K
      ins(0x62, 10, 0, -4, 0x44556677), // ST4K
      ins(0x79, 3, 10, -8, 0), // LD8 r3, [r10-8] => 0x445566772233ff11
      lddw(4, HEAP_AT + 32760n), // last 8 bytes of 32KB heap
      ins(0x7b, 4, 3, 0, 0), // ST8 [heap+32760], r3
      ins(0x79, 5, 4, 0, 0), // LD8 r5, [heap+32760]
      ins(0xb7, 6, 0, 0, 0), // r6 = 0 (v3 rodata start)
      ins(0x79, 7, 6, 0, 0), // LD8 r7, [0] => 0x8877665544332211
      ins(0xbf, 0, 5, 0, 0),
      EXIT
    );
    const { elf } = buildStrictElf(text, ro, 0);
    vectors.push(
      interpCase(
        "interp/mem-stack-heap-rodata-bounds-ok",
        "vm_interp_mem",
        {
          vm_ctx: { sbpf_version: 3, rodata: elf, heap_max: 32768n },
          instr_ctx: { cu_avail: 50n },
        },
        {
          r0: 0x445566772233ff11n,
          r3: 0x445566772233ff11n,
          r5: 0x445566772233ff11n,
          r7: 0x8877665544332211n,
          cu_avail: 38n,
        }
      )
    );
  }

  // 3.12 Memory OOB heap read fault (8 bytes starting 4 bytes before heap end)
  vectors.push(
    interpCase(
      "interp/mem-oob-heap-read-fault",
      "vm_interp_mem",
      {
        vm_ctx: {
          sbpf_version: 3,
          rodata: words(lddw(1, HEAP_AT + 32764n), ins(0x79, 0, 1, 0, 0), EXIT),
          heap_max: 32768n,
        },
        instr_ctx: { cu_avail: 20n },
      },
      { error: 3n, error_kind: ErrKind.EBPF, cu_avail: 18n }
    )
  );

  // 3.13 Memory read-only `.rodata` write fault
  {
    const { elf } = buildStrictElf(
      words(ins(0xb7, 1, 0, 0, 0), ins(0x72, 1, 0, 0, 0xff), EXIT),
      Buffer.alloc(8, 1)
    );
    vectors.push(
      interpCase(
        "interp/mem-rodata-write-fault",
        "vm_interp_mem",
        {
          vm_ctx: { sbpf_version: 3, rodata: elf },
          instr_ctx: { cu_avail: 20n },
        },
        { error: 3n, error_kind: ErrKind.EBPF, cu_avail: 18n }
      )
    );
  }

  // 3.14 Stack frames: internal CALL preserves r6..r9 and advances/restores r10 by +4096
  vectors.push(
    interpCase(
      "interp/stack-frames-callee-saved-and-r10",
      "vm_interp_call",
      {
        vm_ctx: {
          sbpf_version: 3,
          rodata: words(
            ins(0xb7, 6, 0, 0, 5),
            ins(0x7b, 10, 6, -8, 0),
            ins(0x85, 0, 1, 0, 3), // internal call to PC 6
            ins(0x79, 0, 10, -8, 0),
            ins(0x0f, 0, 6, 0, 0),
            EXIT,
            // Callee at PC 6: clobbers r6, saves its own stack slot, records its r10 in r5
            ins(0xb7, 6, 0, 0, 77),
            ins(0x7b, 10, 6, -8, 0),
            ins(0xbf, 5, 10, 0, 0),
            EXIT
          ),
        },
        instr_ctx: { cu_avail: 100n },
      },
      {
        r0: 10n,
        r5: STACK_AT + 8192n,
        r6: 5n,
        r10: STACK_AT + 4096n,
        frame_count: 0n,
        cu_avail: 90n,
      }
    )
  );

  // 3.15 Stack max call depth (64) fault
  vectors.push(
    interpCase(
      "interp/stack-max-call-depth-64-fault",
      "vm_interp_call",
      {
        vm_ctx: {
          sbpf_version: 3,
          rodata: words(
            ins(0x07, 1, 0, 0, 1), // r1 += 1
            ins(0x85, 0, 1, 0, -2), // recursive internal call to PC 0
            EXIT
          ),
          r1: 0n,
        },
        instr_ctx: { cu_avail: 1000n },
      },
      { error: 4n, error_kind: ErrKind.EBPF, cu_avail: 872n },
      { regMask: 1 << 1 }
    )
  );

  // 3.16 CALLX unaligned target truncation (Agave/LiteSVM 1.6.5 parity: `(to - text_at) / 8`)
  vectors.push(
    interpCase(
      "interp/callx-unaligned-truncation-v3",
      "vm_interp_call",
      {
        vm_ctx: {
          sbpf_version: 3,
          rodata: words(
            ins(0x8d, 3, 0, 0, 0), // CALLX r3 (v3 uses dst field)
            EXIT,
            ins(0xb7, 0, 0, 0, 9), // PC 2 (TEXT_AT + 16..23)
            EXIT
          ),
          r3: TEXT_AT + 23n, // unaligned +7 offset -> truncates to PC 2!
        },
        instr_ctx: { cu_avail: 100n },
      },
      { r0: 9n, cu_avail: 96n }
    )
  );

  // 3.17 CALLX outside text segment -> CallOutside
  vectors.push(
    interpCase(
      "interp/callx-outside-text-fault",
      "vm_interp_call",
      {
        vm_ctx: {
          sbpf_version: 3,
          rodata: words(ins(0x8d, 3, 0, 0, 0), EXIT, ins(0xb7, 0, 0, 0, 9), EXIT),
          r3: TEXT_AT + 32n,
        },
        instr_ctx: { cu_avail: 100n },
      },
      { error: 8n, error_kind: ErrKind.EBPF, cu_avail: 99n }
    )
  );

  // 3.18 Critical v3 internal CALL into LDDW 2nd word: faults Unsupported in exactly 2 CUs!
  vectors.push(
    interpCase(
      "interp/v3-call-into-lddw-runtime-fault",
      "vm_interp_call",
      {
        vm_ctx: {
          sbpf_version: 3,
          rodata: words(
            ins(0x85, 0, 1, 0, 1), // internal call to PC 2 (2nd word of LDDW)
            lddw(1, 0x0000000200000001n),
            EXIT
          ),
        },
        instr_ctx: { cu_avail: 10n },
      },
      { error: 9n, error_kind: ErrKind.EBPF, cu_avail: 8n }
    )
  );

  // =========================================================================
  // 4. SYSCALLS (`sol_compat_syscall_v1`) — 16 vectors
  //    (SHA-256, Keccak-256, SHA-512, BLAKE3, memcpy/memmove, PDA, Curves, CPI!)
  // =========================================================================

  // 4.1 sol_sha256 multi-slice ["a", "bc"]
  {
    const h = buildSliceHeap(["a", "bc"], 512);
    vectors.push(
      syscallCase(
        "syscall/sha256-multi-slice-abc",
        "syscall_hash",
        {
          vm_ctx: { r1: h.listAddr, r2: h.count, r3: h.outAddr },
          instr_ctx: { cu_avail: 10000n },
          syscall_invocation: { function_name: "sol_sha256", heap_prefix: h.heapPrefix },
        },
        { r0: 0n, cu_avail: 10000n - 105n },
        {
          expectHeapSlice: {
            offset: 512,
            bytes: Buffer.from("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "hex"),
          },
        }
      )
    );
  }

  // 4.2 sol_sha256 empty (0 slices)
  vectors.push(
    syscallCase(
      "syscall/sha256-empty-slices",
      "syscall_hash",
      {
        vm_ctx: { r1: 0n, r2: 0n, r3: HEAP_AT },
        instr_ctx: { cu_avail: 10000n },
        syscall_invocation: { function_name: "sol_sha256" },
      },
      { r0: 0n, cu_avail: 10000n - 85n },
      {
        regMask: (1 << 1) | (1 << 2) | (1 << 3),
        expectHeapSlice: {
          offset: 0,
          bytes: Buffer.from("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "hex"),
        },
      }
    )
  );

  // 4.3 sol_sha256 >20000 slices -> TooManySlices
  vectors.push(
    syscallCase(
      "syscall/sha256-too-many-slices-fault",
      "syscall_hash",
      {
        vm_ctx: { r1: HEAP_AT, r2: 20001n, r3: HEAP_AT + 512n },
        instr_ctx: { cu_avail: 10000n },
        syscall_invocation: { function_name: "sol_sha256" },
      },
      { error: 14n, error_kind: ErrKind.SYSCALL, cu_avail: 10000n }
    )
  );

  // 4.4 sol_keccak256 multi-slice ["a", "bc"]
  {
    const h = buildSliceHeap(["a", "bc"], 512);
    vectors.push(
      syscallCase(
        "syscall/keccak256-multi-slice-abc",
        "syscall_hash",
        {
          vm_ctx: { r1: h.listAddr, r2: h.count, r3: h.outAddr },
          instr_ctx: { cu_avail: 10000n },
          syscall_invocation: { function_name: "sol_keccak256", heap_prefix: h.heapPrefix },
        },
        { r0: 0n, cu_avail: 10000n - 105n },
        {
          expectHeapSlice: {
            offset: 512,
            bytes: Buffer.from("4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45", "hex"),
          },
        }
      )
    );
  }

  // 4.5 sol_sha512 multi-slice ["a", "bc"] (64-byte digest)
  {
    const h = buildSliceHeap(["a", "bc"], 512);
    vectors.push(
      syscallCase(
        "syscall/sha512-multi-slice-abc",
        "syscall_hash",
        {
          vm_ctx: { r1: h.listAddr, r2: h.count, r3: h.outAddr },
          instr_ctx: { cu_avail: 10000n },
          syscall_invocation: { function_name: "sol_sha512", heap_prefix: h.heapPrefix },
        },
        { r0: 0n, cu_avail: 10000n - 105n },
        {
          expectHeapSlice: {
            offset: 512,
            bytes: Buffer.from(
              "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
              "hex"
            ),
          },
        }
      )
    );
  }

  // 4.6 sol_blake3 WITHOUT feature gate -> mainnet-parity Unsupported fault
  {
    const h = buildSliceHeap(["a", "bc"], 512);
    vectors.push(
      syscallCase(
        "syscall/blake3-disabled-mainnet-unsupported",
        "syscall_hash",
        {
          vm_ctx: { r1: h.listAddr, r2: h.count, r3: h.outAddr },
          instr_ctx: { cu_avail: 10000n, features: { features: [] } },
          syscall_invocation: { function_name: "sol_blake3", heap_prefix: h.heapPrefix },
        },
        { error: 9n, error_kind: ErrKind.EBPF, cu_avail: 10000n }
      )
    );
  }

  // 4.7 sol_blake3 WITH `blake3_syscall_enabled` feature -> pure-Blood `svm/lthash.blood` Blake3 on ["a", "bc"]
  {
    const h = buildSliceHeap(["a", "bc"], 512);
    vectors.push(
      syscallCase(
        "syscall/blake3-multi-slice-abc",
        "syscall_hash",
        {
          vm_ctx: { r1: h.listAddr, r2: h.count, r3: h.outAddr },
          instr_ctx: { cu_avail: 10000n, features: { features: [BLAKE3_SYSCALL_FEATURE_ID] } },
          syscall_invocation: { function_name: "sol_blake3", heap_prefix: h.heapPrefix },
        },
        { r0: 0n, cu_avail: 10000n - 105n },
        {
          expectHeapSlice: {
            offset: 512,
            bytes: Buffer.from("6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85", "hex"),
          },
        }
      )
    );
  }

  // 4.8 sol_blake3 multi-chunk Merkle tree (2049 bytes across 3 slices: 7 + 1017 + 1025)
  {
    const full = blake3SeqBytes(2049);
    const h = buildSliceHeap(
      [full.subarray(0, 7), full.subarray(7, 1024), full.subarray(1024, 2049)],
      4096
    );
    // CU cost: 85 + max(10, 3) + max(10, 508) + max(10, 512) = 1115
    vectors.push(
      syscallCase(
        "syscall/blake3-multichunk-2049b-tree",
        "syscall_hash",
        {
          vm_ctx: { r1: h.listAddr, r2: h.count, r3: h.outAddr },
          instr_ctx: { cu_avail: 10000n, features: { features: [BLAKE3_SYSCALL_FEATURE_ID] } },
          syscall_invocation: { function_name: "sol_blake3", heap_prefix: h.heapPrefix },
        },
        { r0: 0n, cu_avail: 10000n - 1115n },
        {
          expectHeapSlice: {
            offset: 4096,
            bytes: Buffer.from("5f4d72f40d7a5f82b15ca2b2e44b1de3c2ef86c426c95c1af0b6879522563030", "hex"),
          },
        }
      )
    );
  }

  // 4.9 sol_memcpy_ overlapping ranges -> Overlap fault
  vectors.push(
    syscallCase(
      "syscall/memcpy-overlap-fault",
      "syscall_mem",
      {
        vm_ctx: { r1: HEAP_AT + 3n, r2: HEAP_AT, r3: 4n },
        instr_ctx: { cu_avail: 1000n },
        syscall_invocation: { function_name: "sol_memcpy_", heap_prefix: Buffer.from("abcdefgh", "utf8") },
      },
      { error: 12n, error_kind: ErrKind.SYSCALL, cu_avail: 990n }
    )
  );

  // 4.10 sol_memmove_ overlapping ranges -> succeeds with exact shifted bytes
  vectors.push(
    syscallCase(
      "syscall/memmove-overlap-ok",
      "syscall_mem",
      {
        vm_ctx: { r1: HEAP_AT + 2n, r2: HEAP_AT, r3: 6n },
        instr_ctx: { cu_avail: 1000n },
        syscall_invocation: { function_name: "sol_memmove_", heap_prefix: Buffer.from("abcdefgh", "utf8") },
      },
      { r0: 0n, cu_avail: 990n },
      {
        expectHeapSlice: {
          offset: 0,
          bytes: Buffer.from("ababcdef", "utf8"),
        },
      }
    )
  );

  // 4.11 sol_try_find_program_address (real mainnet pump.fun bonding-curve PDA)
  {
    const pump = Buffer.from("0156e0f693665acf44db1568bf175baa5189cb97f5d2ff3b655d2bb6fd6d18b0", "hex");
    const mint = Buffer.from("069b8857feab8184fb687f634618c035dac439dc1aeb3b5598a0f00000000001", "hex");
    const seedList = [Buffer.from("bonding-curve", "utf8"), mint];
    const h = buildSliceHeap(seedList, 2048);
    const heap = Buffer.alloc(1056);
    h.heapPrefix.copy(heap, 0);
    pump.copy(heap, 1024);
    const expectedPda = Buffer.concat([
      Buffer.from("501cad66b71e958fbd0e7e9892fe92a803636969d457be3cd10ea194ec88b474", "hex"),
      Buffer.from([253]),
    ]);
    // 3 tries (255, 254, 253) * 1500 CU = 4500 CU
    vectors.push(
      syscallCase(
        "syscall/try-find-program-address-pda",
        "syscall_crypto",
        {
          vm_ctx: {
            r1: HEAP_AT,
            r2: 2n,
            r3: HEAP_AT + 1024n,
            r4: HEAP_AT + 2048n,
            r5: HEAP_AT + 2080n,
          },
          instr_ctx: { cu_avail: 50000n },
          syscall_invocation: { function_name: "sol_try_find_program_address", heap_prefix: heap },
        },
        { r0: 0n, cu_avail: 50000n - 4500n },
        {
          expectHeapSlice: { offset: 2048, bytes: expectedPda },
        }
      )
    );
  }

  // 4.12 sol_curve_validate_point + Ed25519 identity point (0x01, 0, ..., 0)
  {
    const idPoint = Buffer.alloc(32);
    idPoint[0] = 1; // compressed Ed25519 identity point (0, 1)
    vectors.push(
      syscallCase(
        "syscall/curve25519-validate-edwards-identity",
        "syscall_crypto",
        {
          vm_ctx: { r1: 0n, r2: HEAP_AT },
          instr_ctx: { cu_avail: 10000n },
          syscall_invocation: { function_name: "sol_curve_validate_point", heap_prefix: idPoint },
        },
        { r0: 0n, cu_avail: 10000n - 159n },
        { regMask: (1 << 1) | (1 << 2) }
      )
    );
  }

  // 4.13 CPI (C ABI): `sol_invoke_signed_c` -> real sBPF v3 callee mutates account data & sets return data!
  {
    const callerId = testKey(0xc1);
    const calleeId = testKey(0xc2);
    const dataAcct = testKey(0xc3);

    // Callee sBPF v3 program:
    //   - Writes 0xcafebabe into Account 0's data at [r1 + 0x60] (spot0.at)
    //   - Copies "blood-cpi-ok" (12B) onto stack and calls sol_set_return_data
    //   - Returns 0
    const calleeText = words(
      ins(0x62, 1, 0, 0x60, 0xcafebabe), // ST4K [r1 + 0x60], 0xcafebabe
      lddw(3, 0x6970632d646f6f6cn), // "lood-cpi" (wait: let's write exact LE bytes for "blood-cp" + "i-ok")
      ins(0x7b, 10, 3, -16, 0),
      ins(0x62, 10, 0, -8, 0x6b6f2d69), // "i-ok" LE
      ins(0xbf, 1, 10, 0, 0),
      ins(0x07, 1, 0, 0, -16), // r1 = r10 - 16
      ins(0xb7, 2, 0, 0, 12), // r2 = 12
      ins(0x85, 0, 0, 0, murmur3("sol_set_return_data")),
      ins(0xb7, 0, 0, 0, 0),
      EXIT
    );
    // Exact 8-byte LE for "blood-cp": b(62) l(6c) o(6f) o(6f) d(64) -(2d) c(63) p(70) = 0x70632d646f6f6c62
    const retStr = Buffer.from("blood-cpi-ok", "utf8");
    const calleeTextExact = words(
      ins(0x62, 1, 0, 0x60, 0xcafebabe),
      lddw(3, retStr.readBigUInt64LE(0)),
      ins(0x7b, 10, 3, -16, 0),
      ins(0x62, 10, 0, -8, retStr.readUInt32LE(8)),
      ins(0xbf, 1, 10, 0, 0),
      ins(0x07, 1, 0, 0, -16),
      ins(0xb7, 2, 0, 0, 12),
      ins(0x85, 0, 0, 0, murmur3("sol_set_return_data")),
      ins(0xb7, 0, 0, 0, 0),
      EXIT
    );
    void calleeText;
    const { elf: calleeElf } = buildStrictElf(calleeTextExact);

    const accounts = [
      { address: dataAcct, owner: calleeId, lamports: 1000000n, executable: false, data: Buffer.alloc(16, 0) },
      { address: calleeId, owner: PUBKEY_BPF_LOADER_2, lamports: 1000000n, executable: true, data: calleeElf },
    ];
    const instrAccounts = [
      { index: 0, is_writable: true, is_signer: false },
      { index: 1, is_writable: false, is_signer: false },
    ];
    const spots = computePackedAccountSpots(accounts, instrAccounts);
    const cpi = buildCpiCHeap({
      calleePubkey: calleeId,
      metas: [{ pubkey: dataAcct, is_writable: true, is_signer: false }],
      infos: [{ ...spots[0], is_signer: false, is_writable: true, executable: false }],
      data: Buffer.from([1, 2, 3, 4]),
    });

    vectors.push(
      syscallCase(
        "syscall/cpi-invoke-signed-c-mutate-and-return",
        "syscall_cpi",
        {
          vm_ctx: { r1: cpi.r1, r2: cpi.r2, r3: cpi.r3, r4: cpi.r4, r5: cpi.r5 },
          instr_ctx: { program_id: callerId, accounts, instr_accounts: instrAccounts, cu_avail: 50000n },
          syscall_invocation: { function_name: "sol_invoke_signed_c", heap_prefix: cpi.heapPrefix },
        },
        { r0: 0n },
        {
          checkCu: false,
          expectReturnData: retStr,
          expectAccountChecks: [
            { address: dataAcct, dataPrefix: Buffer.from([0xbe, 0xba, 0xfe, 0xca]) },
          ],
        }
      )
    );
  }

  // 4.14 CPI (C ABI + PDA signer): `sol_invoke_signed_c` derives off-curve PDA signer & callee verifies `is_signer == 1`!
  {
    const pumpCallerId = Buffer.from("0156e0f693665acf44db1568bf175baa5189cb97f5d2ff3b655d2bb6fd6d18b0", "hex");
    const mintSeed = Buffer.from("069b8857feab8184fb687f634618c035dac439dc1aeb3b5598a0f00000000001", "hex");
    const pdaKey = Buffer.from("501cad66b71e958fbd0e7e9892fe92a803636969d457be3cd10ea194ec88b474", "hex");
    const calleeId = testKey(0xc4);

    // Callee checks Account 0 `is_signer` byte at [r1 + 9]: if == 1, writes 0x55 to data[0] & exits 0; else exits 77.
    const calleeText = words(
      ins(0x71, 2, 1, 9, 0), // LD1 r2, [r1 + 9] (is_signer)
      ins(0x15, 2, 0, 2, 1), // JEQK r2, 1, +2
      ins(0xb7, 0, 0, 0, 77),
      EXIT,
      ins(0x72, 1, 0, 0x60, 0x55), // ST1K [r1 + 0x60], 0x55
      ins(0xb7, 0, 0, 0, 0),
      EXIT
    );
    const { elf: calleeElf } = buildStrictElf(calleeText);

    const accounts = [
      { address: pdaKey, owner: calleeId, lamports: 1000000n, executable: false, data: Buffer.alloc(8, 0) },
      { address: calleeId, owner: PUBKEY_BPF_LOADER_2, lamports: 1000000n, executable: true, data: calleeElf },
    ];
    const instrAccounts = [
      { index: 0, is_writable: true, is_signer: false }, // NOT a signer in caller!
      { index: 1, is_writable: false, is_signer: false },
    ];
    const spots = computePackedAccountSpots(accounts, instrAccounts);
    const cpi = buildCpiCHeap({
      calleePubkey: calleeId,
      metas: [{ pubkey: pdaKey, is_writable: true, is_signer: true }], // PDA signs via signer_seeds!
      infos: [{ ...spots[0], is_signer: false, is_writable: true, executable: false }],
      signerSeeds: [[Buffer.from("bonding-curve", "utf8"), mintSeed, Buffer.from([253])]],
    });

    vectors.push(
      syscallCase(
        "syscall/cpi-invoke-signed-c-pda-signer",
        "syscall_cpi",
        {
          vm_ctx: { r1: cpi.r1, r2: cpi.r2, r3: cpi.r3, r4: cpi.r4, r5: cpi.r5 },
          instr_ctx: { program_id: pumpCallerId, accounts, instr_accounts: instrAccounts, cu_avail: 50000n },
          syscall_invocation: { function_name: "sol_invoke_signed_c", heap_prefix: cpi.heapPrefix },
        },
        { r0: 0n },
        {
          checkCu: false,
          expectAccountChecks: [{ address: pdaKey, dataPrefix: Buffer.from([0x55]) }],
        }
      )
    );
  }

  // 4.15 CPI (Rust ABI): `sol_invoke_signed_rust` -> callee verifies `sol_get_stack_height() == 2` and writes it to account data!
  {
    const callerId = testKey(0xc5);
    const calleeId = testKey(0xc6);
    const dataAcct = testKey(0xc7);

    const calleeText = words(
      ins(0xbf, 6, 1, 0, 0), // save r1 in callee-saved r6
      ins(0x85, 0, 0, 0, murmur3("sol_get_stack_height")), // r0 = stack height (2)
      ins(0x73, 6, 0, 0x60, 0), // ST1 [r6 + 0x60], r0
      ins(0xb7, 0, 0, 0, 0),
      EXIT
    );
    const { elf: calleeElf } = buildStrictElf(calleeText);

    const accounts = [
      { address: dataAcct, owner: calleeId, lamports: 1000000n, executable: false, data: Buffer.alloc(8, 0) },
      { address: calleeId, owner: PUBKEY_BPF_LOADER_2, lamports: 1000000n, executable: true, data: calleeElf },
    ];
    const instrAccounts = [
      { index: 0, is_writable: true, is_signer: false },
      { index: 1, is_writable: false, is_signer: false },
    ];
    const spots = computePackedAccountSpots(accounts, instrAccounts);
    const cpi = buildCpiRustHeap({
      calleePubkey: calleeId,
      metas: [{ pubkey: dataAcct, is_writable: true, is_signer: false }],
      infos: [{ ...spots[0], is_signer: false, is_writable: true, executable: false }],
      data: Buffer.from([0xaa]),
    });

    vectors.push(
      syscallCase(
        "syscall/cpi-invoke-signed-rust-stack-height",
        "syscall_cpi",
        {
          vm_ctx: { r1: cpi.r1, r2: cpi.r2, r3: cpi.r3, r4: cpi.r4, r5: cpi.r5 },
          instr_ctx: { program_id: callerId, accounts, instr_accounts: instrAccounts, cu_avail: 50000n },
          syscall_invocation: { function_name: "sol_invoke_signed_rust", heap_prefix: cpi.heapPrefix },
        },
        { r0: 0n },
        {
          checkCu: false,
          expectAccountChecks: [{ address: dataAcct, dataPrefix: Buffer.from([2]) }],
        }
      )
    );
  }

  // 4.16 CPI privilege escalation rejected (`is_writable` escalated on read-only account)
  {
    const callerId = testKey(0xc8);
    const calleeId = testKey(0xc9);
    const roAcct = testKey(0xca);
    const { elf: calleeElf } = buildStrictElf(words(ins(0xb7, 0, 0, 0, 0), EXIT));

    const accounts = [
      { address: roAcct, owner: calleeId, lamports: 1000000n, executable: false, data: Buffer.alloc(8, 0) },
      { address: calleeId, owner: PUBKEY_BPF_LOADER_2, lamports: 1000000n, executable: true, data: calleeElf },
    ];
    const instrAccounts = [
      { index: 0, is_writable: false, is_signer: false }, // READ-ONLY!
      { index: 1, is_writable: false, is_signer: false },
    ];
    const spots = computePackedAccountSpots(accounts, instrAccounts);
    const cpi = buildCpiCHeap({
      calleePubkey: calleeId,
      metas: [{ pubkey: roAcct, is_writable: true, is_signer: false }], // ILLEGAL escalation!
      infos: [{ ...spots[0], is_signer: false, is_writable: false, executable: false }],
    });

    vectors.push(
      syscallCase(
        "syscall/cpi-privilege-escalation-rejected",
        "syscall_cpi",
        {
          vm_ctx: { r1: cpi.r1, r2: cpi.r2, r3: cpi.r3, r4: cpi.r4, r5: cpi.r5 },
          instr_ctx: { program_id: callerId, accounts, instr_accounts: instrAccounts, cu_avail: 50000n },
          syscall_invocation: { function_name: "sol_invoke_signed_c", heap_prefix: cpi.heapPrefix },
        },
        { error: 137n, error_kind: ErrKind.INSTRUCTION },
        { checkCu: false }
      )
    );
  }

  // 4.17 CPI native System Program Transfer (1,000,000 lamports from signer src to dst)
  {
    const callerId = testKey(0xcb);
    const srcKey = testKey(0xcc);
    const dstKey = testKey(0xcd);

    const accounts = [
      { address: srcKey, owner: PUBKEY_SYSTEM, lamports: 5_000_000n, executable: false, data: Buffer.alloc(0) },
      { address: dstKey, owner: PUBKEY_SYSTEM, lamports: 1_000_000n, executable: false, data: Buffer.alloc(0) },
      { address: PUBKEY_SYSTEM, owner: PUBKEY_NATIVE_LOADER, lamports: 1n, executable: true, data: Buffer.from("solana_system_program") },
    ];
    const instrAccounts = [
      { index: 0, is_writable: true, is_signer: true },
      { index: 1, is_writable: true, is_signer: false },
      { index: 2, is_writable: false, is_signer: false },
    ];
    const spots = computePackedAccountSpots(accounts, instrAccounts);
    const ixData = Buffer.alloc(12);
    ixData.writeUInt32LE(2, 0); // SystemInstruction::Transfer
    ixData.writeBigUInt64LE(1_000_000n, 4);

    const cpi = buildCpiCHeap({
      calleePubkey: PUBKEY_SYSTEM,
      metas: [
        { pubkey: srcKey, is_writable: true, is_signer: true },
        { pubkey: dstKey, is_writable: true, is_signer: false },
      ],
      infos: [
        { ...spots[0], is_signer: true, is_writable: true, executable: false },
        { ...spots[1], is_signer: false, is_writable: true, executable: false },
      ],
      data: ixData,
    });

    vectors.push(
      syscallCase(
        "syscall/cpi-system-transfer-lamports",
        "syscall_cpi",
        {
          vm_ctx: { r1: cpi.r1, r2: cpi.r2, r3: cpi.r3, r4: cpi.r4, r5: cpi.r5 },
          instr_ctx: { program_id: callerId, accounts, instr_accounts: instrAccounts, cu_avail: 50000n },
          syscall_invocation: { function_name: "sol_invoke_signed_c", heap_prefix: cpi.heapPrefix },
        },
        { r0: 0n },
        {
          checkCu: false,
          expectAccountChecks: [
            { address: srcKey, lamports: 4_000_000n },
            { address: dstKey, lamports: 2_000_000n },
          ],
        }
      )
    );
  }

  // 4.18 CPI disallowed loader (`BPFLoader2`) rejected by `refuse_loaders`
  {
    const callerId = testKey(0xce);
    const accounts = [
      { address: PUBKEY_BPF_LOADER_2, owner: PUBKEY_NATIVE_LOADER, lamports: 1n, executable: true, data: Buffer.from("solana_bpf_loader_program") },
    ];
    const instrAccounts = [{ index: 0, is_writable: false, is_signer: false }];
    const cpi = buildCpiCHeap({
      calleePubkey: PUBKEY_BPF_LOADER_2,
      metas: [],
      infos: [],
    });

    vectors.push(
      syscallCase(
        "syscall/cpi-disallowed-loader-rejected",
        "syscall_cpi",
        {
          vm_ctx: { r1: cpi.r1, r2: cpi.r2, r3: cpi.r3, r4: cpi.r4, r5: cpi.r5 },
          instr_ctx: { program_id: callerId, accounts, instr_accounts: instrAccounts, cu_avail: 50000n },
          syscall_invocation: { function_name: "sol_invoke_signed_c", heap_prefix: cpi.heapPrefix },
        },
        { error: 16n, error_kind: ErrKind.SYSCALL },
        { checkCu: false }
      )
    );
  }

  return vectors;
}

// ---------------------------------------------------------------------------
// Live directory loader for official `firedancer-io/test-vectors` `.fix` files
// ---------------------------------------------------------------------------

/**
 * Recursively discovers all `.fix` (and `.bin`) protosol fixture files in `rootDir`.
 * Compatible with official `firedancer-io/test-vectors` directory trees
 * (e.g., `--dir /path/to/test-vectors/stable/elf_loader/fixtures` or full repo root).
 */
export function loadFixturesFromDir(rootDir) {
  const out = [];
  function walk(dir) {
    const entries = readdirSync(dir).sort();
    for (const name of entries) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile() && (extname(name) === ".fix" || extname(name) === ".pb")) {
        const rel = relative(rootDir, full).replace(/\\/g, "/");
        const parts = rel.split("/");
        const category = parts.length > 1 ? parts[0] : "external";
        out.push({
          id: rel,
          category,
          wire: readFileSync(full),
          meta: { golden: false, filePath: full },
        });
      }
    }
  }
  walk(rootDir);
  return out;
}
