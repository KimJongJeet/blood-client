/**
 * Zero-dependency Protobuf v3 wire encoder/decoder and XXH64 (seed 0) helper
 * for Firedancer `protosol` conformance schemas:
 *   - `sol_compat_elf_loader_v1`       (ELFLoaderFixture / ELFLoaderCtx / ELFLoaderEffects)
 *   - `sol_compat_vm_validate_v1`      (ValidateVmFixture / FullVmContext / ValidateVmEffects)
 *   - `sol_compat_vm_interp_v1`        (SyscallFixture / SyscallContext / SyscallEffects)
 *   - `sol_compat_syscall_v1`          (SyscallFixture / SyscallContext / SyscallEffects)
 *   - `sol_compat_vm_syscall_execute_v1` (official firedancer-io/test-vectors syscall entrypoint)
 *   - `sol_compat_instr_execute_v1`    (InstrFixture / InstrContext / InstrEffects)
 *
 * Field numbers match `https://github.com/firedancer-io/protosol/tree/main/proto`
 * (`metadata.proto`, `context.proto`, `elf.proto`, `vm.proto`, `instr.proto`).
 */

const MASK64 = 0xffffffffffffffffn;
const MASK32 = 0xffffffffn;

// ---------------------------------------------------------------------------
// Entrypoint & enum constants
// ---------------------------------------------------------------------------

export const Entrypoint = Object.freeze({
  ELF_LOADER: "sol_compat_elf_loader_v1",
  VM_VALIDATE: "sol_compat_vm_validate_v1",
  VM_INTERP: "sol_compat_vm_interp_v1",
  SYSCALL: "sol_compat_syscall_v1",
  VM_SYSCALL_EXECUTE: "sol_compat_vm_syscall_execute_v1",
  INSTR_EXECUTE: "sol_compat_instr_execute_v1",
});

export const ErrKind = Object.freeze({
  UNSPECIFIED: 0,
  EBPF: 1,
  SYSCALL: 2,
  INSTRUCTION: 3,
});

// ---------------------------------------------------------------------------
// Pure-JS XXH64 (seed 0) matching Firedancer `fd_hash` / `protosol` hashes
// ---------------------------------------------------------------------------

const PRIME64_1 = 0x9e3779b185ebca87n;
const PRIME64_2 = 0xc2b2ae3d27d4eb4fn;
const PRIME64_3 = 0x165667b19e3779f9n;
const PRIME64_4 = 0x85ebca77c2b2ae63n;
const PRIME64_5 = 0x27d4eb2f165667c5n;

function rotl64(x, r) {
  return ((x << r) | (x >> (64n - r))) & MASK64;
}

function xxhRound(acc, input) {
  acc = (acc + ((input * PRIME64_2) & MASK64)) & MASK64;
  acc = rotl64(acc, 31n);
  return (acc * PRIME64_1) & MASK64;
}

function xxhMergeRound(acc, val) {
  val = xxhRound(0n, val);
  acc ^= val;
  return (((acc * PRIME64_1) & MASK64) + PRIME64_4) & MASK64;
}

/**
 * Standard 64-bit xxHash (XXH64).
 * @param {Uint8Array|Buffer} input
 * @param {bigint} [seed=0n]
 * @returns {bigint}
 */
export function xxh64(input, seed = 0n) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const len = buf.length;
  let p = 0;
  let h64;

  if (len >= 32) {
    let v1 = (seed + PRIME64_1 + PRIME64_2) & MASK64;
    let v2 = (seed + PRIME64_2) & MASK64;
    let v3 = seed & MASK64;
    let v4 = (seed - PRIME64_1) & MASK64;
    const limit = len - 32;
    while (p <= limit) {
      v1 = xxhRound(v1, buf.readBigUInt64LE(p));
      v2 = xxhRound(v2, buf.readBigUInt64LE(p + 8));
      v3 = xxhRound(v3, buf.readBigUInt64LE(p + 16));
      v4 = xxhRound(v4, buf.readBigUInt64LE(p + 24));
      p += 32;
    }
    h64 = (rotl64(v1, 1n) + rotl64(v2, 7n) + rotl64(v3, 12n) + rotl64(v4, 18n)) & MASK64;
    h64 = xxhMergeRound(h64, v1);
    h64 = xxhMergeRound(h64, v2);
    h64 = xxhMergeRound(h64, v3);
    h64 = xxhMergeRound(h64, v4);
  } else {
    h64 = (seed + PRIME64_5) & MASK64;
  }

  h64 = (h64 + BigInt(len)) & MASK64;

  while (p + 8 <= len) {
    const k1 = xxhRound(0n, buf.readBigUInt64LE(p));
    h64 ^= k1;
    h64 = (((rotl64(h64, 27n) * PRIME64_1) & MASK64) + PRIME64_4) & MASK64;
    p += 8;
  }
  while (p + 4 <= len) {
    h64 ^= (BigInt(buf.readUInt32LE(p)) * PRIME64_1) & MASK64;
    h64 = (((rotl64(h64, 23n) * PRIME64_2) & MASK64) + PRIME64_3) & MASK64;
    p += 4;
  }
  while (p < len) {
    h64 ^= (BigInt(buf[p]) * PRIME64_5) & MASK64;
    h64 = (rotl64(h64, 11n) * PRIME64_1) & MASK64;
    p += 1;
  }

  h64 ^= h64 >> 33n;
  h64 = (h64 * PRIME64_2) & MASK64;
  h64 ^= h64 >> 29n;
  h64 = (h64 * PRIME64_3) & MASK64;
  h64 ^= h64 >> 32n;
  return h64 & MASK64;
}

/**
 * Protosol convention: XXH64(buf, seed=0), or 0n when `buf` is empty.
 * @param {Uint8Array|Buffer|null|undefined} input
 * @returns {bigint}
 */
export function xxh64OrZero(input) {
  if (!input || input.length === 0) return 0n;
  return xxh64(input, 0n);
}

// ---------------------------------------------------------------------------
// Minimal Protobuf v3 wire encoder / decoder
// ---------------------------------------------------------------------------

function toU64(v) {
  const b = typeof v === "bigint" ? v : BigInt(v);
  return BigInt.asUintN(64, b);
}

export function asInt32(v) {
  return Number(BigInt.asIntN(32, BigInt(v)));
}

export function asInt64(v) {
  return BigInt.asIntN(64, BigInt(v));
}

export class ProtoWriter {
  constructor() {
    this.chunks = [];
  }

  _varintRaw(v) {
    let x = toU64(v);
    const out = [];
    while (x >= 0x80n) {
      out.push(Number((x & 0x7fn) | 0x80n));
      x >>= 7n;
    }
    out.push(Number(x));
    this.chunks.push(Buffer.from(out));
  }

  _tag(field, wireType) {
    this._varintRaw((BigInt(field) << 3n) | BigInt(wireType));
  }

  uint32(field, value, emitZero = false) {
    if (value == null) return this;
    const n = Number(value) >>> 0;
    if (n === 0 && !emitZero) return this;
    this._tag(field, 0);
    this._varintRaw(BigInt(n));
    return this;
  }

  int32(field, value, emitZero = false) {
    if (value == null) return this;
    const n = Number(value) | 0;
    if (n === 0 && !emitZero) return this;
    this._tag(field, 0);
    // Proto3 encodes negative int32 as 10-byte two's-complement 64-bit varint.
    this._varintRaw(BigInt.asUintN(64, BigInt(n)));
    return this;
  }

  uint64(field, value, emitZero = false) {
    if (value == null) return this;
    const b = toU64(value);
    if (b === 0n && !emitZero) return this;
    this._tag(field, 0);
    this._varintRaw(b);
    return this;
  }

  int64(field, value, emitZero = false) {
    if (value == null) return this;
    const b = BigInt.asIntN(64, BigInt(value));
    if (b === 0n && !emitZero) return this;
    this._tag(field, 0);
    this._varintRaw(BigInt.asUintN(64, b));
    return this;
  }

  bool(field, value, emitFalse = false) {
    if (value == null) return this;
    const flag = Boolean(value);
    if (!flag && !emitFalse) return this;
    this._tag(field, 0);
    this._varintRaw(flag ? 1n : 0n);
    return this;
  }

  fixed64(field, value, emitZero = false) {
    if (value == null) return this;
    const b = toU64(value);
    if (b === 0n && !emitZero) return this;
    this._tag(field, 1);
    const tmp = Buffer.allocUnsafe(8);
    tmp.writeBigUInt64LE(b, 0);
    this.chunks.push(tmp);
    return this;
  }

  packedFixed64(field, values) {
    if (!values || values.length === 0) return this;
    const body = Buffer.allocUnsafe(values.length * 8);
    for (let i = 0; i < values.length; i++) {
      body.writeBigUInt64LE(toU64(values[i]), i * 8);
    }
    this._tag(field, 2);
    this._varintRaw(BigInt(body.length));
    this.chunks.push(body);
    return this;
  }

  bytes(field, value, emitEmpty = false) {
    if (value == null) return this;
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    if (buf.length === 0 && !emitEmpty) return this;
    this._tag(field, 2);
    this._varintRaw(BigInt(buf.length));
    this.chunks.push(buf);
    return this;
  }

  string(field, value, emitEmpty = false) {
    if (value == null) return this;
    const buf = Buffer.from(String(value), "utf8");
    return this.bytes(field, buf, emitEmpty);
  }

  message(field, encoded, emitEmpty = false) {
    if (encoded == null) return this;
    const buf = Buffer.isBuffer(encoded) ? encoded : Buffer.from(encoded);
    if (buf.length === 0 && !emitEmpty) return this;
    this._tag(field, 2);
    this._varintRaw(BigInt(buf.length));
    this.chunks.push(buf);
    return this;
  }

  finish() {
    return Buffer.concat(this.chunks);
  }
}

export class ProtoReader {
  constructor(buf) {
    this.buf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    this.pos = 0;
    this.len = this.buf.length;
  }

  varint() {
    let result = 0n;
    let shift = 0n;
    while (this.pos < this.len) {
      const byte = this.buf[this.pos++];
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 70n) throw new Error("Protobuf varint overflow");
    }
    throw new Error("Unexpected EOF while reading protobuf varint");
  }

  fixed64() {
    if (this.pos + 8 > this.len) throw new Error("Unexpected EOF while reading fixed64");
    const v = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    return v;
  }

  fixed32() {
    if (this.pos + 4 > this.len) throw new Error("Unexpected EOF while reading fixed32");
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }

  bytes() {
    const n = Number(this.varint());
    if (n < 0 || this.pos + n > this.len) {
      throw new Error(`Invalid protobuf length-delimited field: ${n} at ${this.pos}/${this.len}`);
    }
    const slice = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return slice;
  }

  *fields() {
    while (this.pos < this.len) {
      const tag = this.varint();
      const field = Number(tag >> 3n);
      const wireType = Number(tag & 7n);
      if (field === 0) throw new Error("Invalid protobuf field number 0");
      if (wireType === 0) {
        yield { field, wireType, value: this.varint() };
      } else if (wireType === 1) {
        yield { field, wireType, value: this.fixed64() };
      } else if (wireType === 2) {
        yield { field, wireType, value: this.bytes() };
      } else if (wireType === 5) {
        yield { field, wireType, value: this.fixed32() };
      } else {
        throw new Error(`Unsupported protobuf wire type ${wireType} for field ${field}`);
      }
    }
  }
}

function unpackFixed64(buf) {
  if (buf.length % 8 !== 0) {
    throw new Error(`Packed fixed64 length ${buf.length} is not a multiple of 8`);
  }
  const out = [];
  for (let i = 0; i < buf.length; i += 8) {
    out.push(buf.readBigUInt64LE(i));
  }
  return out;
}

// ---------------------------------------------------------------------------
// metadata.proto / context.proto codecs
// ---------------------------------------------------------------------------

export function encodeFixtureMetadata(meta = {}) {
  return new ProtoWriter().string(1, meta.fn_entrypoint ?? "").finish();
}

export function decodeFixtureMetadata(buf) {
  const out = { fn_entrypoint: "" };
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 2) out.fn_entrypoint = value.toString("utf8");
  }
  return out;
}

export function encodeFeatureSet(fs = {}) {
  return new ProtoWriter().packedFixed64(1, fs.features ?? []).finish();
}

export function decodeFeatureSet(buf) {
  const features = [];
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 2) {
      for (const f of unpackFixed64(value)) features.push(f);
    } else if (field === 1 && wireType === 1) {
      features.push(value);
    }
  }
  return { features };
}

export function encodeAcctState(acct = {}) {
  const w = new ProtoWriter()
    .bytes(1, acct.address)
    .uint64(2, acct.lamports ?? 0n)
    .bool(4, acct.executable ?? false)
    .bytes(6, acct.owner);
  if (acct.data_hash !== undefined && acct.data_hash !== null) {
    w.fixed64(8, acct.data_hash);
  } else if (acct.data !== undefined && acct.data !== null) {
    w.bytes(9, acct.data);
  }
  return w.finish();
}

export function decodeAcctState(buf) {
  const out = {
    address: Buffer.alloc(0),
    lamports: 0n,
    executable: false,
    owner: Buffer.alloc(0),
    data: Buffer.alloc(0),
    data_hash: undefined,
  };
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 2) out.address = Buffer.from(value);
    else if (field === 2 && wireType === 0) out.lamports = value;
    else if (field === 4 && wireType === 0) out.executable = value !== 0n;
    else if (field === 6 && wireType === 2) out.owner = Buffer.from(value);
    else if (field === 8 && wireType === 1) out.data_hash = value;
    else if (field === 9 && wireType === 2) out.data = Buffer.from(value);
  }
  return out;
}

// ---------------------------------------------------------------------------
// elf.proto (`sol_compat_elf_loader_v1`)
// ---------------------------------------------------------------------------

export function encodeELFLoaderCtx(ctx = {}) {
  const w = new ProtoWriter().bytes(1, ctx.elf_data);
  if (ctx.features?.features?.length) w.message(2, encodeFeatureSet(ctx.features));
  w.bool(3, ctx.deploy_checks ?? false);
  return w.finish();
}

export function decodeELFLoaderCtx(buf) {
  const out = {
    elf_data: Buffer.alloc(0),
    features: { features: [] },
    deploy_checks: false,
  };
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 2) out.elf_data = Buffer.from(value);
    else if (field === 2 && wireType === 2) out.features = decodeFeatureSet(value);
    else if (field === 3 && wireType === 0) out.deploy_checks = value !== 0n;
  }
  return out;
}

export function encodeELFLoaderEffects(eff = {}) {
  return new ProtoWriter()
    .uint32(1, eff.err_code ?? 0)
    .fixed64(2, eff.rodata_hash ?? 0n)
    .uint64(3, eff.text_cnt ?? 0n)
    .uint64(4, eff.text_off ?? 0n)
    .uint64(5, eff.entry_pc ?? 0n)
    .fixed64(6, eff.calldests_hash ?? 0n)
    .finish();
}

export function decodeELFLoaderEffects(buf) {
  const out = {
    err_code: 0,
    rodata_hash: 0n,
    text_cnt: 0n,
    text_off: 0n,
    entry_pc: 0n,
    calldests_hash: 0n,
    _present: new Set(),
  };
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    out._present.add(field);
    if (field === 1 && wireType === 0) out.err_code = Number(value & MASK32);
    else if (field === 2 && wireType === 1) out.rodata_hash = value;
    else if (field === 3 && wireType === 0) out.text_cnt = value;
    else if (field === 4 && wireType === 0) out.text_off = value;
    else if (field === 5 && wireType === 0) out.entry_pc = value;
    else if (field === 6 && wireType === 1) out.calldests_hash = value;
  }
  return out;
}

export function encodeELFLoaderFixture(fix) {
  const w = new ProtoWriter();
  if (fix.metadata) w.message(1, encodeFixtureMetadata(fix.metadata), true);
  if (fix.input) w.message(2, encodeELFLoaderCtx(fix.input), true);
  if (fix.output) w.message(3, encodeELFLoaderEffects(fix.output), true);
  return w.finish();
}

export function decodeELFLoaderFixture(buf) {
  const out = {
    metadata: { fn_entrypoint: Entrypoint.ELF_LOADER },
    input: decodeELFLoaderCtx(Buffer.alloc(0)),
    output: decodeELFLoaderEffects(Buffer.alloc(0)),
  };
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 2) out.metadata = decodeFixtureMetadata(value);
    else if (field === 2 && wireType === 2) out.input = decodeELFLoaderCtx(value);
    else if (field === 3 && wireType === 2) out.output = decodeELFLoaderEffects(value);
  }
  return out;
}

// ---------------------------------------------------------------------------
// instr.proto (referenced by vm.proto & sol_compat_instr_execute_v1)
// ---------------------------------------------------------------------------

export function encodeInstrAcct(ia = {}) {
  return new ProtoWriter()
    .uint32(1, ia.index ?? 0)
    .bool(2, ia.is_writable ?? false)
    .bool(3, ia.is_signer ?? false)
    .finish();
}

export function decodeInstrAcct(buf) {
  const out = { index: 0, is_writable: false, is_signer: false };
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 0) out.index = Number(value & MASK32);
    else if (field === 2 && wireType === 0) out.is_writable = value !== 0n;
    else if (field === 3 && wireType === 0) out.is_signer = value !== 0n;
  }
  return out;
}

export function encodeInstrContext(ctx = {}) {
  const w = new ProtoWriter().bytes(1, ctx.program_id);
  for (const a of ctx.accounts ?? []) w.message(3, encodeAcctState(a), true);
  for (const ia of ctx.instr_accounts ?? []) w.message(4, encodeInstrAcct(ia), true);
  w.bytes(5, ctx.data);
  w.uint64(6, ctx.cu_avail ?? 0n);
  if (ctx.features?.features?.length) w.message(10, encodeFeatureSet(ctx.features));
  return w.finish();
}

export function decodeInstrContext(buf) {
  const out = {
    program_id: Buffer.alloc(0),
    accounts: [],
    instr_accounts: [],
    data: Buffer.alloc(0),
    cu_avail: 0n,
    features: { features: [] },
  };
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 2) out.program_id = Buffer.from(value);
    else if (field === 3 && wireType === 2) out.accounts.push(decodeAcctState(value));
    else if (field === 4 && wireType === 2) out.instr_accounts.push(decodeInstrAcct(value));
    else if (field === 5 && wireType === 2) out.data = Buffer.from(value);
    else if (field === 6 && wireType === 0) out.cu_avail = value;
    else if (field === 10 && wireType === 2) out.features = decodeFeatureSet(value);
  }
  return out;
}

export function encodeInstrEffects(eff = {}) {
  const w = new ProtoWriter()
    .int32(1, eff.result ?? 0)
    .uint32(2, eff.custom_err ?? 0);
  for (const a of eff.modified_accounts ?? []) w.message(3, encodeAcctState(a), true);
  w.uint64(4, eff.cu_avail ?? 0n);
  w.fixed64(6, eff.return_data_hash ?? 0n);
  w.uint64(7, eff.depleted_units ?? 0n);
  return w.finish();
}

export function decodeInstrEffects(buf) {
  const out = {
    result: 0,
    custom_err: 0,
    modified_accounts: [],
    cu_avail: 0n,
    return_data_hash: 0n,
    depleted_units: 0n,
  };
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 0) out.result = asInt32(value);
    else if (field === 2 && wireType === 0) out.custom_err = Number(value & MASK32);
    else if (field === 3 && wireType === 2) out.modified_accounts.push(decodeAcctState(value));
    else if (field === 4 && wireType === 0) out.cu_avail = value;
    else if (field === 6 && wireType === 1) out.return_data_hash = value;
    else if (field === 7 && wireType === 0) out.depleted_units = value;
  }
  return out;
}

export function encodeInstrFixture(fix) {
  const w = new ProtoWriter();
  if (fix.metadata) w.message(1, encodeFixtureMetadata(fix.metadata), true);
  if (fix.input) w.message(2, encodeInstrContext(fix.input), true);
  if (fix.output) w.message(3, encodeInstrEffects(fix.output), true);
  return w.finish();
}

export function decodeInstrFixture(buf) {
  const out = {
    metadata: { fn_entrypoint: Entrypoint.INSTR_EXECUTE },
    input: decodeInstrContext(Buffer.alloc(0)),
    output: decodeInstrEffects(Buffer.alloc(0)),
  };
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 2) out.metadata = decodeFixtureMetadata(value);
    else if (field === 2 && wireType === 2) out.input = decodeInstrContext(value);
    else if (field === 3 && wireType === 2) out.output = decodeInstrEffects(value);
  }
  return out;
}

// ---------------------------------------------------------------------------
// vm.proto (`sol_compat_vm_validate_v1`, `sol_compat_vm_interp_v1`, `sol_compat_syscall_v1`)
// ---------------------------------------------------------------------------

export function encodeInputDataRegion(reg = {}) {
  return new ProtoWriter()
    .uint64(1, reg.offset ?? 0n)
    .bool(3, reg.is_writable ?? false)
    .fixed64(4, reg.content_hash ?? 0n)
    .finish();
}

export function decodeInputDataRegion(buf) {
  const out = { offset: 0n, is_writable: false, content_hash: 0n };
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 0) out.offset = value;
    else if (field === 3 && wireType === 0) out.is_writable = value !== 0n;
    else if (field === 4 && wireType === 1) out.content_hash = value;
  }
  return out;
}

export function encodeReturnData(rd = {}) {
  return new ProtoWriter()
    .bytes(1, rd.program_id)
    .bytes(2, rd.data)
    .finish();
}

export function decodeReturnData(buf) {
  const out = { program_id: Buffer.alloc(0), data: Buffer.alloc(0) };
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 2) out.program_id = Buffer.from(value);
    else if (field === 2 && wireType === 2) out.data = Buffer.from(value);
  }
  return out;
}

export function encodeVmContext(vm = {}) {
  const w = new ProtoWriter()
    .uint64(1, vm.heap_max ?? 0n)
    .bytes(2, vm.rodata)
    .uint64(6, vm.r0 ?? 0n)
    .uint64(7, vm.r1 ?? 0n)
    .uint64(8, vm.r2 ?? 0n)
    .uint64(9, vm.r3 ?? 0n)
    .uint64(10, vm.r4 ?? 0n)
    .uint64(11, vm.r5 ?? 0n)
    .uint64(12, vm.r6 ?? 0n)
    .uint64(13, vm.r7 ?? 0n)
    .uint64(14, vm.r8 ?? 0n)
    .uint64(15, vm.r9 ?? 0n)
    .uint64(16, vm.r10 ?? 0n)
    .uint64(17, vm.r11 ?? 0n)
    .uint64(20, vm.entry_pc ?? 0n)
    .bytes(21, vm.call_whitelist);
  if (vm.return_data && (vm.return_data.program_id?.length || vm.return_data.data?.length)) {
    w.message(23, encodeReturnData(vm.return_data));
  }
  w.uint32(24, vm.sbpf_version ?? 0);
  return w.finish();
}

export function decodeVmContext(buf) {
  const out = {
    heap_max: 0n,
    rodata: Buffer.alloc(0),
    r0: 0n, r1: 0n, r2: 0n, r3: 0n, r4: 0n, r5: 0n,
    r6: 0n, r7: 0n, r8: 0n, r9: 0n, r10: 0n, r11: 0n,
    entry_pc: 0n,
    call_whitelist: Buffer.alloc(0),
    return_data: { program_id: Buffer.alloc(0), data: Buffer.alloc(0) },
    sbpf_version: 0,
  };
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 0) out.heap_max = value;
    else if (field === 2 && wireType === 2) out.rodata = Buffer.from(value);
    else if (field >= 6 && field <= 17 && wireType === 0) out[`r${field - 6}`] = value;
    else if (field === 20 && wireType === 0) out.entry_pc = value;
    else if (field === 21 && wireType === 2) out.call_whitelist = Buffer.from(value);
    else if (field === 23 && wireType === 2) out.return_data = decodeReturnData(value);
    else if (field === 24 && wireType === 0) out.sbpf_version = Number(value & MASK32);
  }
  return out;
}

export function encodeFullVmContext(ctx = {}) {
  const w = new ProtoWriter();
  if (ctx.vm_ctx) w.message(1, encodeVmContext(ctx.vm_ctx), true);
  if (ctx.features?.features?.length) w.message(3, encodeFeatureSet(ctx.features));
  return w.finish();
}

export function decodeFullVmContext(buf) {
  const out = {
    vm_ctx: decodeVmContext(Buffer.alloc(0)),
    features: { features: [] },
  };
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 2) out.vm_ctx = decodeVmContext(value);
    else if (field === 3 && wireType === 2) out.features = decodeFeatureSet(value);
  }
  return out;
}

export function encodeValidateVmEffects(eff = {}) {
  return new ProtoWriter()
    .int32(1, eff.result ?? 0)
    .bool(2, eff.success ?? false)
    .finish();
}

export function decodeValidateVmEffects(buf) {
  const out = { result: 0, success: false };
  let sawResult = false;
  let sawSuccess = false;
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 0) {
      out.result = asInt32(value);
      sawResult = true;
    } else if (field === 2 && wireType === 0) {
      out.success = value !== 0n;
      sawSuccess = true;
    }
  }
  // Per `vm.proto` comment: "if result is 0 (success), protobuf will be empty!!"
  if (!sawSuccess && !sawResult && out.result === 0) {
    out.success = true;
  } else if (!sawSuccess && out.result === 0) {
    out.success = true;
  }
  return out;
}

export function encodeValidateVmFixture(fix) {
  const w = new ProtoWriter();
  if (fix.metadata) w.message(1, encodeFixtureMetadata(fix.metadata), true);
  if (fix.input) w.message(2, encodeFullVmContext(fix.input), true);
  if (fix.output) w.message(3, encodeValidateVmEffects(fix.output), true);
  return w.finish();
}

export function decodeValidateVmFixture(buf) {
  const out = {
    metadata: { fn_entrypoint: Entrypoint.VM_VALIDATE },
    input: decodeFullVmContext(Buffer.alloc(0)),
    output: decodeValidateVmEffects(Buffer.alloc(0)),
  };
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 2) out.metadata = decodeFixtureMetadata(value);
    else if (field === 2 && wireType === 2) out.input = decodeFullVmContext(value);
    else if (field === 3 && wireType === 2) out.output = decodeValidateVmEffects(value);
  }
  return out;
}

export function encodeSyscallInvocation(inv = {}) {
  const fnBytes =
    typeof inv.function_name === "string"
      ? Buffer.from(inv.function_name, "utf8")
      : inv.function_name;
  return new ProtoWriter()
    .bytes(1, fnBytes)
    .bytes(2, inv.heap_prefix)
    .bytes(3, inv.stack_prefix)
    .finish();
}

export function decodeSyscallInvocation(buf) {
  const out = {
    function_name: Buffer.alloc(0),
    heap_prefix: Buffer.alloc(0),
    stack_prefix: Buffer.alloc(0),
  };
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 2) out.function_name = Buffer.from(value);
    else if (field === 2 && wireType === 2) out.heap_prefix = Buffer.from(value);
    else if (field === 3 && wireType === 2) out.stack_prefix = Buffer.from(value);
  }
  return out;
}

export function encodeSyscallContext(ctx = {}) {
  const w = new ProtoWriter();
  if (ctx.vm_ctx) w.message(1, encodeVmContext(ctx.vm_ctx), true);
  if (ctx.instr_ctx) w.message(2, encodeInstrContext(ctx.instr_ctx), true);
  if (ctx.syscall_invocation) w.message(3, encodeSyscallInvocation(ctx.syscall_invocation), true);
  return w.finish();
}

export function decodeSyscallContext(buf) {
  const out = {
    vm_ctx: decodeVmContext(Buffer.alloc(0)),
    instr_ctx: decodeInstrContext(Buffer.alloc(0)),
    syscall_invocation: decodeSyscallInvocation(Buffer.alloc(0)),
  };
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 2) out.vm_ctx = decodeVmContext(value);
    else if (field === 2 && wireType === 2) out.instr_ctx = decodeInstrContext(value);
    else if (field === 3 && wireType === 2) out.syscall_invocation = decodeSyscallInvocation(value);
  }
  return out;
}

export function encodeSyscallEffects(eff = {}) {
  const w = new ProtoWriter()
    .int64(1, eff.error ?? 0n)
    .uint64(2, eff.r0 ?? 0n)
    .uint64(3, eff.cu_avail ?? 0n)
    .uint64(7, eff.frame_count ?? 0n)
    .uint64(10, eff.pc ?? 0n);
  for (const r of eff.input_data_regions ?? []) {
    w.message(11, encodeInputDataRegion(r), true);
  }
  w.uint32(12, eff.error_kind ?? ErrKind.UNSPECIFIED)
    .fixed64(13, eff.heap_hash ?? 0n)
    .fixed64(14, eff.stack_hash ?? 0n)
    .fixed64(15, eff.rodata_hash ?? 0n)
    .uint64(16, eff.depleted_units ?? 0n);
  for (let i = 1; i <= 10; i++) {
    w.uint64(106 + i, eff[`r${i}`] ?? 0n);
  }
  return w.finish();
}

export function decodeSyscallEffects(buf) {
  const out = {
    error: 0n,
    error_kind: ErrKind.UNSPECIFIED,
    r0: 0n,
    cu_avail: 0n,
    depleted_units: 0n,
    heap_hash: 0n,
    stack_hash: 0n,
    input_data_regions: [],
    frame_count: 0n,
    rodata_hash: 0n,
    pc: 0n,
    r1: 0n, r2: 0n, r3: 0n, r4: 0n, r5: 0n,
    r6: 0n, r7: 0n, r8: 0n, r9: 0n, r10: 0n,
    _present: new Set(),
  };
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    out._present.add(field);
    if (field === 1 && wireType === 0) out.error = asInt64(value);
    else if (field === 2 && wireType === 0) out.r0 = value;
    else if (field === 3 && wireType === 0) out.cu_avail = value;
    else if (field === 7 && wireType === 0) out.frame_count = value;
    else if (field === 10 && wireType === 0) out.pc = value;
    else if (field === 11 && wireType === 2) out.input_data_regions.push(decodeInputDataRegion(value));
    else if (field === 12 && wireType === 0) out.error_kind = Number(value & MASK32);
    else if (field === 13 && wireType === 1) out.heap_hash = value;
    else if (field === 14 && wireType === 1) out.stack_hash = value;
    else if (field === 15 && wireType === 1) out.rodata_hash = value;
    else if (field === 16 && wireType === 0) out.depleted_units = value;
    else if (field >= 107 && field <= 116 && wireType === 0) out[`r${field - 106}`] = value;
  }
  return out;
}

export function encodeSyscallFixture(fix) {
  const w = new ProtoWriter();
  if (fix.metadata) w.message(1, encodeFixtureMetadata(fix.metadata), true);
  if (fix.input) w.message(2, encodeSyscallContext(fix.input), true);
  if (fix.output) w.message(3, encodeSyscallEffects(fix.output), true);
  return w.finish();
}

export function decodeSyscallFixture(buf) {
  const out = {
    metadata: { fn_entrypoint: Entrypoint.SYSCALL },
    input: decodeSyscallContext(Buffer.alloc(0)),
    output: decodeSyscallEffects(Buffer.alloc(0)),
  };
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 2) out.metadata = decodeFixtureMetadata(value);
    else if (field === 2 && wireType === 2) out.input = decodeSyscallContext(value);
    else if (field === 3 && wireType === 2) out.output = decodeSyscallEffects(value);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Unified fixture router (auto-detects schema from FixtureMetadata)
// ---------------------------------------------------------------------------

export function peekFixtureEntrypoint(buf) {
  for (const { field, wireType, value } of new ProtoReader(buf).fields()) {
    if (field === 1 && wireType === 2) {
      return decodeFixtureMetadata(value).fn_entrypoint;
    }
  }
  return "";
}

export function schemaForEntrypoint(entrypoint) {
  switch (entrypoint) {
    case Entrypoint.ELF_LOADER:
      return "elf_loader";
    case Entrypoint.VM_VALIDATE:
      return "vm_validate";
    case Entrypoint.VM_INTERP:
    case "sol_compat_vm_interpreter_v1":
      return "vm_interp";
    case Entrypoint.SYSCALL:
    case Entrypoint.VM_SYSCALL_EXECUTE:
      return "syscall";
    case Entrypoint.INSTR_EXECUTE:
      return "instr";
    default:
      return "unknown";
  }
}

export function decodeFixture(buf) {
  const entrypoint = peekFixtureEntrypoint(buf);
  const schema = schemaForEntrypoint(entrypoint);
  switch (schema) {
    case "elf_loader":
      return { entrypoint, schema, fixture: decodeELFLoaderFixture(buf) };
    case "vm_validate":
      return { entrypoint, schema, fixture: decodeValidateVmFixture(buf) };
    case "vm_interp":
    case "syscall":
      return { entrypoint, schema, fixture: decodeSyscallFixture(buf) };
    case "instr":
      return { entrypoint, schema, fixture: decodeInstrFixture(buf) };
    default:
      throw new Error(`Unknown protosol fixture entrypoint: "${entrypoint}"`);
  }
}

export function encodeFixture(entrypoint, input, output) {
  const schema = schemaForEntrypoint(entrypoint);
  const metadata = { fn_entrypoint: entrypoint };
  switch (schema) {
    case "elf_loader":
      return encodeELFLoaderFixture({ metadata, input, output });
    case "vm_validate":
      return encodeValidateVmFixture({ metadata, input, output });
    case "vm_interp":
    case "syscall":
      return encodeSyscallFixture({ metadata, input, output });
    case "instr":
      return encodeInstrFixture({ metadata, input, output });
    default:
      throw new Error(`Cannot encode unknown protosol entrypoint: "${entrypoint}"`);
  }
}
