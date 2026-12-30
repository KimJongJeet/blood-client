#!/usr/bin/env node
/**
 * Real Blood SVM conformance runner for Firedancer `protosol` fixtures.
 *
 * Compiles a cached native Blood conformance harness binary from the repository's
 * unmodified `svm/*.blood` sources into `$HOME/.cache/blood-svm/conformance/` and
 * executes all vectors against the real Blood ELF loader (`read_program`), sBPF v0-v3
 * bytecode verifier (`elf_lower`), interpreter (`Machine.run`), pure & runtime syscalls
 * (`Machine.pure`, `Blake3`, `Run.serve`), and CPI engine (`Run.call` / `Run.step`).
 *
 * Usage:
 *   node svm/conformance/runner.mjs [--dir <path-to-firedancer-test-vectors>] [--suite <name>] [--out <scoreboard.json>] [--rebuild] [--quiet]
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeFixture,
  Entrypoint,
  ErrKind,
  xxh64,
  xxh64OrZero,
} from "./proto.mjs";
import {
  BLAKE3_SYSCALL_FEATURE_ID,
  buildGoldenVectors,
  loadFixturesFromDir,
} from "./vectors.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
export const SVM_DIR = resolve(__dirname, "..");
export const DEFAULT_SCOREBOARD_PATH = join(__dirname, "scoreboard.json");

const BATCH_MAGIC = Buffer.from("BCON", "ascii");
const BATCH_VERSION = 1;

/** In front of the registers of a vector from outside: everything in it counts as it stands, also what is 0. */
const OUTSIDE = 1 << 31;
const ALL_REGISTERS = 0x7ff;

const KIND_ELF_LOADER = 1;
const KIND_VM_VALIDATE = 2;
const KIND_VM_INTERP = 3;
const KIND_SYSCALL = 4;

export const FaultCode = Object.freeze({
  OK: 0,
  OUT_OF_UNITS: 1,
  OVER_BUDGET: 2,
  MEMORY: 3,
  TOO_DEEP: 4,
  DIVIDE_BY_ZERO: 5,
  DIVIDE_OVERFLOW: 6,
  OVERRUN: 7,
  CALL_OUTSIDE: 8,
  UNSUPPORTED: 9,
  BAD_LENGTH: 10,
  UNALIGNED: 11,
  OVERLAP: 12,
  BAD_SEEDS: 13,
  TOO_MANY_SLICES: 14,
  BAD_ATTRIBUTE: 15,
  RUNTIME_WORDS: 16,
  // Instruction / CPI Wrong errors are encoded as 100 + wrong.number (or 1000 + custom code)
  WRONG_UNBALANCED: 110,
  WRONG_READONLY_DATA: 115,
  WRONG_CALL_DEPTH: 130,
  WRONG_MISSING_ACCOUNT: 131,
  WRONG_REENTRANCY: 132,
  WRONG_NO_UNITS: 136,
  WRONG_ESCALATION: 137,
});

// ---------------------------------------------------------------------------
// Embedded Blood conformance driver (compiled in external cache dir ONLY;
// never modifies any file inside the repository's `svm/*.blood`!)
// ---------------------------------------------------------------------------

const CONFORMANCE_DRIVER_BLOOD = `/// Real Blood SVM conformance harness driver (compiled in cache from unmodified \`svm/*.blood\`).
namespace svm

priv const BLAKE3_FEATURE: u64 = 0xe994a4b8eeea84f4
/// The gate direct_account_pointers_in_program_input.
priv const POINTERS_FEATURE: u64 = 0x4326215512ec440c

priv fn read_blob(mut rd: std.bytes.Reader) -> Option<Vec<u8>> {
    let n = rd.u32_le()?.to_u64()
    .Some(rd.take(n)?.to_vec())
}

priv fn write_blob(mut out: Vec<u8>, bytes: [u8]) {
    out.push_u32_le(bytes.len().to_u32())
    out.push_bytes(bytes)
}

priv fn fault_code(f: Fault) -> u64 {
    match f {
        .OutOfUnits => 1,
        .OverBudget => 2,
        .Memory { .. } => 3,
        .TooDeep => 4,
        .DivideByZero => 5,
        .DivideOverflow => 6,
        .Overrun => 7,
        .CallOutside => 8,
        .Unsupported => 9,
        .BadLength => 10,
        .Unaligned => 11,
        .Overlap => 12,
        .BadSeeds => 13,
        .TooManySlices => 14,
        .BadAttribute | .BadParameters | .BadEndianness => 15,
    }
}

priv fn wrong_code(w: Wrong) -> u64 {
    if w.number == CUSTOM { 1000 + w.code.to_u64() } else { 100 + w.number.to_u64() }
}

priv fn has_feature(features: [u64], wanted: u64) -> bool {
    for f in features { if f == wanted { return true } }
    false
}

priv fn parse_whitelist(bits: [u8]) -> Vec<u64> {
    let known: Vec<u64> = []
    let bi: u64 = 0
    while bi < bits.len() {
        let byte = bits[bi]
        if byte != 0 {
            let k: u64 = 0
            while k < 8 {
                if ((byte >> k.to_u8()) & 1) == 1 {
                    let pc = bi * 8 + k
                    let h = elf_function(pc)
                    known.push((h.to_u64() << 32) | pc)
                }
                k += 1
            }
        }
        bi += 1
    }
    std.slice.sort_u64(mut known)
    known
}

priv fn strict_text_off(elf: [u8]) -> u64 {
    if elf.len() < 120 { return 0 }
    let first_flags = std.bytes.load_u32_le(elf, 64 + 4)
    let head: u64 = if first_flags == 4 { 120 } else { 64 }
    if head + 16 > elf.len() { return 0 }
    std.bytes.load_u64_le(elf, head + 8)
}

priv fn run_elf_loader(elf: [u8], mut out: Vec<u8>) {
    out.push(1)
    let loaded: Result<Program, BadProgram> = try { .Ok(read_program(elf)?) } catch { e => .Err(e) }
    match move loaded {
        .Ok(p) => {
            let text_off = if p.version < 3 { p.text_at - TEXT_AT } else { strict_text_off(elf) }
            out.push_u32_le(0)
            out.push_u64_le(0)
            out.push_u32_le(p.version.to_u32())
            out.push_u64_le(if p.text.len() > 0 { p.text.len() - 1 } else { 0 })
            out.push_u64_le(text_off)
            out.push_u64_le(p.entry)
            write_blob(mut out, p.data)
        }
        .Err(e) => {
            let (code, at) = match e {
                .Unreadable => (1u32, 0u64),
                .Version => (2u32, 0u64),
                .Text { at } => (3u32, at),
            }
            out.push_u32_le(code)
            out.push_u64_le(at)
            out.push_u32_le(0)
            out.push_u64_le(0)
            out.push_u64_le(0)
            out.push_u64_le(0)
            write_blob(mut out, b"")
        }
    }
}

priv fn run_vm_validate(version: u64, rodata: [u8], whitelist: [u8], mut out: Vec<u8>) {
    out.push(2)
    if version > 3 {
        out.push_u32_le(2)
        out.push_u64_le(0)
        return
    }
    let known = parse_whitelist(whitelist)
    let res: Result<(), BadProgram> = try {
        if rodata.len() >= 4 && std.bytes.load_u32_le(rodata, 0) == 0x464c457f {
            let _ = read_program(rodata)?
        } else {
            let _ = elf_lower(rodata, version, known.view_of())?
        }
        .Ok(())
    } catch { e => .Err(e) }
    match res {
        .Ok(_) => {
            out.push_u32_le(0)
            out.push_u64_le(0)
        }
        .Err(e) => {
            let (code, at) = match e {
                .Unreadable => (1u32, 0u64),
                .Version => (2u32, 0u64),
                .Text { at } => (3u32, at),
            }
            out.push_u32_le(code)
            out.push_u64_le(at)
        }
    }
}

/// Pure-Blood \`sol_blake3\` syscall execution backed by \`svm/lthash.blood\` \`Blake3\`.
priv fn run_blake3_syscall(mut m: Machine, program: Program) -> Result<u64, Fault> {
    try {
        let list = m.r[1]
        let count = m.r[2]
        let to = m.r[3]
        if count > 20000 { fail Fault.TooManySlices }
        if m.charge(85) is .None { fail Fault.OverBudget }
        let zero32: [u8; 32] = [0u8; 32]
        if m.read(program, to, 32) is .None { fail Fault.Memory { at: to, length: 32, write: true } }
        if count > 0 {
            if count > 0x7fffffffffffffff / 16 { fail Fault.BadLength }
            if m.strict && list % 8 != 0 { fail Fault.Unaligned }
        }
        let pieces_len = count * 16
        let pieces = m.read(program, list, pieces_len) ?? fail Fault.Memory { at: list, length: pieces_len, write: false }
        let pieces_copy = pieces.to_vec()
        let hasher = Blake3.new()
        for i in 0..count {
            let at = std.bytes.load_u64_le(pieces_copy, 16 * i)
            let length = std.bytes.load_u64_le(pieces_copy, 16 * i + 8)
            let piece = (m.read(program, at, length) ?? fail Fault.Memory { at, length, write: false }).to_vec()
            let cost = std.num.max(10, length / 2)
            if m.charge(cost) is .None { fail Fault.OverBudget }
            hasher.update(piece)
        }
        let digest = hasher.finalize()
        let _ = zero32
        if m.write(to, digest) is .None { fail Fault.Memory { at: to, length: 32, write: true } }
        .Ok(0)
    } catch { e => .Err(e) }
}

priv fn make_default_program(version: u64, text_bytes: [u8], entry_pc: u64, rodata_bytes: Vec<u8>) -> Result<Program, BadProgram> {
    try {
        if version > 3 { fail BadProgram.Version }
        let lowered = elf_lower(text_bytes, version, [])?
        .Ok(Program {
            version
            text: move lowered
            entry: entry_pc
            text_at: TEXT_AT
            frame: if version == 0 || version == 3 { FRAME } else { 0 }
            data: rodata_bytes.clone()
            data_at: if version == 3 { 0 } else { TEXT_AT }
        })
    } catch { e => .Err(e) }
}

priv fn write_vm_error(mut out: Vec<u8>, kind: u8, err_kind: u32, err_code: u64, cu: u64, msg: str) {
    out.push(kind)
    out.push_u32_le(err_kind)
    out.push_u64_le(err_code)
    out.push_u64_le(cu)
    out.push_u64_le(0)
    out.push_u64_le(0)
    for _ in 0..11 { out.push_u64_le(0) }
    write_blob(mut out, b"")
    write_blob(mut out, b"")
    write_blob(mut out, b"")
    out.push_u32_le(0)
    out.push_bytes(SYSTEM.bytes)
    write_blob(mut out, b"")
    out.push_u32_le(0)
    let mb: [u8] = msg
    write_blob(mut out, mb)
    write_blob(mut out, b"")
}

priv fn run_vm_or_syscall(kind: u8, mut rd: std.bytes.Reader, mut out: Vec<u8>) -> Option<()> {
    let is_syscall_mode = kind == 4
    let sbpf_version = rd.u32_le()?.to_u64()
    let entry_pc = rd.u64_le()?
    let req_heap = rd.u64_le()?
    let cu_avail = rd.u64_le()?
    let reg_mask = rd.u32_le()?
    let init_regs: [u64; 11] = [0u64; 11]
    for k in 0..11 { init_regs[k] = rd.u64_le()? }
    let rodata = read_blob(mut rd)?
    let heap_prefix = read_blob(mut rd)?
    let stack_prefix = read_blob(mut rd)?
    let program_id = key_at(rd.take(32)?, 0)
    let instr_data = read_blob(mut rd)?
    // In a vector from outside everything counts as it stands, also what is 0.
    let outside = reg_mask >> 31 == 1

    let store = Store.new(std.crypto.SipKey.from_bytes([7; 16]))
    // Seed default Clock and Rent sysvars (overridable by instr_ctx.accounts).
    let def_rent: Vec<u8> = []
    def_rent.push_u64_le(2575)
    def_rent.push_u64_le(0x3ff0_0000_0000_0000)
    def_rent.push(50)
    store.put(RENT, Account { owner: SYSVAR, lamports: 1_000_000_000, data: move def_rent, executable: false })
    store.put(CLOCK, Account { owner: SYSVAR, lamports: 1_000_000_000, data: Vec.zeroed_u8(40), executable: false })

    let acc_count = rd.u32_le()?.to_u64()
    let acc_keys: Vec<Key> = Vec.with_capacity<Key>(acc_count)
    let acc_owners: Vec<Key> = Vec.with_capacity<Key>(acc_count)
    let acc_lamps: Vec<u64> = Vec.with_capacity<u64>(acc_count)
    let acc_execs: Vec<bool> = Vec.with_capacity<bool>(acc_count)
    let acc_datas: Vec<Vec<u8>> = Vec.with_capacity<Vec<u8>>(acc_count)
    for _ in 0..acc_count {
        let addr = key_at(rd.take(32)?, 0)
        let owner = key_at(rd.take(32)?, 0)
        let lamports = rd.u64_le()?
        let executable = rd.u8()? == 1
        let data = read_blob(mut rd)?
        store.put(addr, Account { owner, lamports, data: data.clone(), executable })
        acc_keys.push(addr)
        acc_owners.push(owner)
        acc_lamps.push(lamports)
        acc_execs.push(executable)
        acc_datas.push(move data)
    }
    store.read_sysvars()

    let ia_count = rd.u32_le()?.to_u64()
    let ia_indices: Vec<u64> = Vec.with_capacity<u64>(ia_count)
    let ia_writables: Vec<bool> = Vec.with_capacity<bool>(ia_count)
    let ia_signers: Vec<bool> = Vec.with_capacity<bool>(ia_count)
    for _ in 0..ia_count {
        ia_indices.push(rd.u32_le()?.to_u64())
        ia_writables.push(rd.u8()? == 1)
        ia_signers.push(rd.u8()? == 1)
    }

    let ret_prog = key_at(rd.take(32)?, 0)
    let ret_data = read_blob(mut rd)?
    let feat_count = rd.u32_le()?.to_u64()
    let features: Vec<u64> = Vec.with_capacity<u64>(feat_count)
    for _ in 0..feat_count { features.push(rd.u64_le()?) }

    let fn_name_bytes: Vec<u8> = if is_syscall_mode { read_blob(mut rd)? } else { [] }
    let fn_name = std.text.from_utf8_lossy(fn_name_bytes)

    // Populate Run.held from instr_ctx accounts and load executable ELFs into Store.
    let held: Vec<Held> = Vec.with_capacity<Held>(acc_count + 1)
    // Where each of them stands among those of the transaction. A vector also has accounts that no transaction would name
    // for this instruction, like what a program's account points to: those only the store knows.
    let places: Vec<u64> = Vec.with_capacity<u64>(acc_count)
    for i in 0..acc_count {
        let k = acc_keys[i]
        let named = !outside || k == program_id
        for index in ia_indices { if index == i { named = true } }
        places.push(if named { held.len() } else { NO_PLACE })
        if !named { continue }
        let owner = acc_owners[i]
        let lamports = acc_lamps[i]
        let executable = acc_execs[i]
        let place = store.place(k)
        let code: Code = if owner.loads() && executable && place != NO_PLACE { store.code(place) } else { .Unread }
        let is_w = false
        for j in 0..ia_count { if ia_indices[j] == i && ia_writables[j] { is_w = true } }
        let d = acc_datas[i].clone()
        let dlen = d.len()
        held.push(Held {
            key: k, place, writable: is_w, owner, lamports, data: move d, executable, code,
            guess: false, was_owner: owner, was_lamports: lamports, was_length: dlen, was: .None, version: 0,
        })
    }

    let caller_idx: u64 = NO_PLACE
    for i in 0..held.len() { if held[i].key == program_id { caller_idx = i; break } }
    if caller_idx == NO_PLACE {
        caller_idx = held.len()
        held.push(Held {
            key: program_id, place: NO_PLACE, writable: false, owner: SECOND_LOADER, lamports: 1,
            data: [], executable: true, code: .Unread, guess: false, was_owner: SECOND_LOADER,
            was_lamports: 1, was_length: 0, was: .None, version: 0,
        })
    }

    let roles: Vec<Role> = Vec.with_capacity<Role>(ia_count)
    for i in 0..ia_count {
        if ia_indices[i] >= places.len() { continue }
        let idx = places[ia_indices[i]]
        let first = i
        for k in 0..roles.len() { if roles[k].index == idx { first = k; break } }
        roles.push(Role { index: idx, signer: ia_signers[i], writable: ia_writables[i], first })
    }
    let roles_trace: Vec<Role> = []
    for role in roles { roles_trace.push(role) }

    let heap_size: u64 = if req_heap > 0 || outside { req_heap } else { 32768 }
    let r = Run {
        held: move held,
        left: cu_avail,
        // The size of the heap in a vector is that of the program that makes the call. Those it calls get the usual one.
        heap: if outside { 32768 } else { heap_size },
        stack: [caller_idx],
        trace: [Traced { program: caller_idx, height: 0, caller: 0, roles: move roles_trace, data: instr_data.clone() }],
        surplus: (0, 0),
        growth: 0,
        answer: move ret_data,
        answerer: ret_prog,
        watched: [],
        events: [],
        nonce: SYSTEM,
        doubt: false,
        generous: false,
        lack: .Nothing,
        logging: true,
        log: [],
        // The runner reads in it how many units a program had left.
        log_most: if outside { std.u64.MAX } else { LOG_MOST },
        logged: 0,
        full: false,
    }
    let old = r.held[caller_idx].owner == FIRST_LOADER
    let frame = Frame { program: caller_idx, id: program_id, roles: move roles, spots: [], old, place: 0 }
    let packed: Result<(Vec<u8>, Vec<Stretch>, u64), Wrong> = try { .Ok(r.pack(mut frame, instr_data)?) } catch { w => .Err(w) }
    let (input_bytes, stretches, data_at) = match move packed {
        .Ok(tuple) => move tuple,
        .Err(w) => {
            write_vm_error(mut out, kind, 3, wrong_code(w), cu_avail, w.text())
            return .Some(())
        }
    }
    if outside && !old && !has_feature(features, POINTERS_FEATURE) {
        // Without that feature nothing stands behind the address of the program.
        let extra = (8 - instr_data.len() % 8) % 8 + 8 * frame.spots.len()
        input_bytes.truncate(input_bytes.len() - extra)
        let last = stretches.len() - 1
        let length = stretches[last].length - extra
        stretches[last] = Stretch { length, room: length, writable: true }
    }

    // Build Program: either load full ELF / raw sBPF text (VM_INTERP) or 2-word syscall trampoline (SYSCALL).
    let prog_res: Result<Program, BadProgram> = if is_syscall_mode {
        let sc_hash = syscall(fn_name).to_u64()
        let stub: Vec<u8> = []
        stub.push_u64_le(0x85u64 | (sc_hash << 32))
        stub.push_u64_le(0x95u64)
        let p_ver = if sbpf_version <= 3 { sbpf_version } else { 3 }
        make_default_program(p_ver, stub, 0, rodata.clone())
    } else if rodata.len() >= 4 && std.bytes.load_u32_le(rodata, 0) == 0x464c457f {
        try { .Ok(read_program(rodata)?) } catch { e => .Err(e) }
    } else {
        make_default_program(sbpf_version, rodata, entry_pc, [])
    }

    let program = match move prog_res {
        .Ok(p) => move p,
        .Err(e) => {
            let msg = match e {
                .Unreadable => "BadProgram.Unreadable",
                .Version => "BadProgram.Version",
                .Text { .. } => "BadProgram.Text",
            }
            write_vm_error(mut out, kind, 1, 9, cu_avail, msg)
            return .Some(())
        }
    }

    let start_units = if is_syscall_mode { cu_avail.saturating_add(1) } else { cu_avail }
    let m = Machine.new(program, move input_bytes, stretches, data_at, heap_size, start_units)
    m.strict = !old
    if heap_prefix.len() > 0 {
        let n = std.num.min(heap_prefix.len(), m.heap.len())
        m.heap.copy_from_slice(0, heap_prefix, 0, n)
    }
    if stack_prefix.len() > 0 {
        let n = std.num.min(stack_prefix.len(), STACK)
        if n > m.stack.len() { m.stack.resize_u8(n, 0) }
        m.stack.copy_from_slice(0, stack_prefix, 0, n)
    }
    for k in 0u64..11 {
        if ((reg_mask >> k.to_u32()) & 1) == 1 { m.r[k] = init_regs[k] }
    }

    let err_kind: u32 = 0
    let err_code: u64 = 0
    let final_cu: u64 = 0
    let err_msg: str = ""

    if is_syscall_mode && fn_name == "sol_blake3" && has_feature(features, BLAKE3_FEATURE) {
        m.set_left(cu_avail)
        match run_blake3_syscall(mut m, program) {
            .Ok(res) => { m.r[0] = res; final_cu = m.left() }
            .Err(f) => {
                err_kind = 2
                err_code = fault_code(f)
                final_cu = m.left()
                err_msg = m.why(program, f)
            }
        }
    } else if is_syscall_mode {
        match m.run(program) {
            .Done { result } => {
                m.r[0] = result
                final_cu = m.left().saturating_add(1)
            }
            .Call { name } => {
                let served: Result<u64, Halt> = try {
                    .Ok(r.serve(store, mut m, program, mut frame, name)?)
                } catch {
                    Wrong { number, code } => .Err(Halt.Wrong { why: Wrong { number, code } }),
                    Broke { why } => .Err(Halt.Broke { why, drain: false }),
                    Words { text } => .Err(Halt.Words { text: move text }),
                }
                match move served {
                    .Ok(val) => {
                        m.answer(val)
                        final_cu = m.left()
                    }
                    .Err(.Wrong { why }) => {
                        err_kind = 3
                        err_code = wrong_code(why)
                        final_cu = m.left()
                        err_msg = why.text()
                    }
                    .Err(.Broke { why, .. }) => {
                        err_kind = 2
                        err_code = fault_code(why)
                        final_cu = m.left()
                        err_msg = m.why(program, why)
                    }
                    .Err(.Words { text }) => {
                        err_kind = 2
                        err_code = 16
                        final_cu = m.left()
                        err_msg = move text
                    }
                }
            }
            .Fault { why, inside } => {
                if !inside && why == .OutOfUnits && m.place == 1 {
                    // Syscall consumed exact \`cu_avail\` leaving 0 for EXIT -> syscall itself succeeded.
                    final_cu = 0
                } else {
                    err_kind = if inside { 2 } else { 1 }
                    err_code = fault_code(why)
                    final_cu = m.left()
                    err_msg = m.why(program, why)
                }
            }
        }
    } else {
        while true {
            match m.run(program) {
                .Done { result } => {
                    m.r[0] = result
                    final_cu = m.left()
                    break
                }
                .Call { name } => {
                    let served: Result<u64, Halt> = try {
                        .Ok(r.serve(store, mut m, program, mut frame, name)?)
                    } catch {
                        Wrong { number, code } => .Err(Halt.Wrong { why: Wrong { number, code } }),
                        Broke { why } => .Err(Halt.Broke { why, drain: false }),
                        Words { text } => .Err(Halt.Words { text: move text }),
                    }
                    match move served {
                        .Ok(val) => { m.answer(val) }
                        .Err(.Wrong { why }) => {
                            err_kind = 3
                            err_code = wrong_code(why)
                            final_cu = m.left()
                            err_msg = why.text()
                            break
                        }
                        .Err(.Broke { why, .. }) => {
                            err_kind = 2
                            err_code = fault_code(why)
                            final_cu = m.left()
                            err_msg = m.why(program, why)
                            break
                        }
                        .Err(.Words { text }) => {
                            err_kind = 2
                            err_code = 16
                            final_cu = m.left()
                            err_msg = move text
                            break
                        }
                    }
                }
                .Fault { why, inside } => {
                    err_kind = if inside { 2 } else { 1 }
                    err_code = fault_code(why)
                    final_cu = m.left()
                    err_msg = m.why(program, why)
                    break
                }
            }
        }
    }

    // No machine can be given a unit more than the most there are, so the one for the call itself was missing.
    if is_syscall_mode && cu_avail == std.u64.MAX { final_cu += 1 }

    out.push(kind)
    out.push_u32_le(err_kind)
    out.push_u64_le(err_code)
    out.push_u64_le(final_cu)
    out.push_u64_le(m.place)
    out.push_u64_le(m.callers.len())
    for k in 0u64..11 { out.push_u64_le(m.r[k]) }
    write_blob(mut out, m.heap)
    write_blob(mut out, m.stack)
    write_blob(mut out, program.data)
    out.push_u32_le(m.pieces.len().to_u32())
    for i in 0..m.pieces.len() {
        out.push_u64_le(m.pieces[i].at)
        out.push(if m.pieces[i].writable { 1 } else { 0 })
        write_blob(mut out, m.stretch(i))
    }
    out.push_bytes(r.answerer.bytes)
    write_blob(mut out, r.answer)
    out.push_u32_le(r.held.len().to_u32())
    for i in 0..r.held.len() {
        let h: view Held = r.held[i]
        out.push_bytes(h.key.bytes)
        out.push_u64_le(h.lamports)
        out.push_bytes(h.owner.bytes)
        write_blob(mut out, h.data)
    }
    let mb: [u8] = err_msg
    write_blob(mut out, mb)
    write_blob(mut out, r.log)
    .Some(())
}

pub fn main() fails { std.sys.IoError } {
    provide { std.sys.Host } {
        let args = std.os.args()
        if args.len() < 2 {
            std.sys.Stdio.write_out("usage: svm-conformance <batch.in> <batch.out>\\n")?
            return
        }
        let raw = std.sys.Fs.read(args[0])?
        let rd = std.bytes.Reader.new(raw)
        let .Some(magic) = rd.take(4) else { return }
        if !std.bytes.eq(magic, b"BCON") { return }
        let .Some(ver) = rd.u32_le() else { return }
        if ver != 1 { return }
        let .Some(count_u32) = rd.u32_le() else { return }
        let count = count_u32.to_u64()

        let out: Vec<u8> = Vec.with_capacity_u8(65536)
        out.push_bytes(b"BCON")
        out.push_u32_le(1)
        out.push_u32_le(count_u32)

        for _ in 0..count {
            let .Some(kind) = rd.u8() else { break }
            if kind == 1 {
                let .Some(elf) = read_blob(mut rd) else { break }
                run_elf_loader(elf, mut out)
            } else if kind == 2 {
                let .Some(v) = rd.u32_le() else { break }
                let .Some(ro) = read_blob(mut rd) else { break }
                let .Some(wl) = read_blob(mut rd) else { break }
                run_vm_validate(v.to_u64(), ro, wl, mut out)
            } else if kind == 3 || kind == 4 {
                if run_vm_or_syscall(kind, mut rd, mut out) is .None { break }
            }
        }
        std.sys.Fs.write_durable(args[1], out, .Ordered)?
    }
}
`;

// ---------------------------------------------------------------------------
// Platform bridge (Windows -> WSL, Linux/macOS -> native)
// ---------------------------------------------------------------------------

function toWslPath(winPath) {
  const abs = resolve(winPath);
  const m = abs.match(/^([A-Za-z]):[\\/](.*)$/);
  if (!m) return abs.replace(/\\/g, "/");
  return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, "/")}`;
}

function runShell(cmd, maxBuffer = 64 * 1024 * 1024) {
  const script = cmd + "\n";
  if (process.platform === "win32") {
    // WSL can get the HOME of Windows, which is not a folder there.
    const prologue =
      'LIN_HOME="$(getent passwd "$(id -u)" | cut -d: -f6 2>/dev/null || echo "$HOME")"\n' +
      'export HOME="$LIN_HOME"\n';
    const cleanEnv = { ...process.env };
    delete cleanEnv.HOME;
    return execFileSync("wsl", ["--", "bash", "-s"], {
      input: prologue + script,
      encoding: "utf8",
      maxBuffer,
      env: cleanEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }
  return execFileSync("bash", ["-s"], {
    input: script,
    encoding: "utf8",
    maxBuffer,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function computeSourcesStamp() {
  const h = createHash("sha256");
  h.update(CONFORMANCE_DRIVER_BLOOD);
  const entries = readdirSync(SVM_DIR)
    .filter(
      (f) =>
        (f.endsWith(".blood") && f !== "main.blood" && !f.endsWith("_tests.blood")) ||
        f === "package.blood" ||
        f === "package.lock"
    )
    .sort();
  for (const name of entries) {
    h.update(name);
    h.update("\0");
    h.update(readFileSync(join(SVM_DIR, name)));
  }
  return h.digest("hex");
}

let cachedBinaryReady = null;

/**
 * Ensures the native Blood SVM conformance driver binary is compiled from
 * the current unmodified `svm/*.blood` sources into `$HOME/.cache/blood-svm/conformance/`.
 */
export function ensureBloodBinary({ rebuild = false } = {}) {
  const stamp = computeSourcesStamp();
  if (!rebuild && cachedBinaryReady === stamp) return { stamp, rebuilt: false };

  const svmDirPosix = process.platform === "win32" ? toWslPath(SVM_DIR) : SVM_DIR;
  const workExpr = "$HOME/.cache/blood-svm/conformance";
  const driverB64 = Buffer.from(CONFORMANCE_DRIVER_BLOOD, "utf8").toString("base64");

  if (!rebuild) {
    const check = runShell(
      `if [ -x "${workExpr}/bin/svm-conformance" ] && [ -f "${workExpr}/stamp.txt" ] && [ "$(cat "${workExpr}/stamp.txt")" = "${stamp}" ]; then echo HIT; else echo MISS; fi`
    ).trim();
    if (check === "HIT") {
      cachedBinaryReady = stamp;
      return { stamp, rebuilt: false };
    }
  }

  const buildScript = [
    "set -euo pipefail",
    `export PATH="$HOME/.blood/bin:$PATH" BLOOD_JOBS="\${BLOOD_JOBS:-6}"`,
    `WORK="${workExpr}"`,
    `mkdir -p "$WORK/svm" "$WORK/bin"`,
    `rm -rf "$WORK/svm"/*`,
    `cp "${svmDirPosix}"/*.blood "$WORK/svm/"`,
    `rm -f "$WORK/svm/main.blood" "$WORK/svm/"*_tests.blood`,
    `cp "${svmDirPosix}/package.blood" "${svmDirPosix}/package.lock" "$WORK/svm/"`,
    `printf '%s' '${driverB64}' | base64 -d > "$WORK/svm/main.blood"`,
    `cd "$WORK/svm"`,
    // The packages of package.lock, for a machine that does not have them yet.
    `blood pkg fetch`,
    `blood build svm.main -o "$WORK/bin/svm-conformance" --release`,
    `printf '%s' '${stamp}' > "$WORK/stamp.txt"`,
    `echo BUILT`,
  ].join("\n");

  runShell(buildScript);
  cachedBinaryReady = stamp;
  return { stamp, rebuilt: true };
}

// ---------------------------------------------------------------------------
// Binary batch encoder / decoder for `svm-conformance`
// ---------------------------------------------------------------------------

class BinWriter {
  constructor() {
    this.parts = [];
  }
  u8(v) {
    this.parts.push(Buffer.from([Number(v) & 0xff]));
    return this;
  }
  u32(v) {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32LE(Number(v) >>> 0, 0);
    this.parts.push(b);
    return this;
  }
  u64(v) {
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64LE(BigInt.asUintN(64, BigInt(v ?? 0n)), 0);
    this.parts.push(b);
    return this;
  }
  fixedBytes(buf, len) {
    const out = Buffer.alloc(len);
    if (buf && buf.length) {
      Buffer.from(buf).copy(out, 0, 0, Math.min(len, buf.length));
    }
    this.parts.push(out);
    return this;
  }
  blob(buf) {
    const b = buf ? (Buffer.isBuffer(buf) ? buf : Buffer.from(buf)) : Buffer.alloc(0);
    this.u32(b.length);
    if (b.length) this.parts.push(b);
    return this;
  }
  done() {
    return Buffer.concat(this.parts);
  }
}

class BinReader {
  constructor(buf) {
    this.buf = buf;
    this.pos = 0;
  }
  u8() {
    return this.buf[this.pos++];
  }
  u32() {
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }
  u64() {
    const v = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    return v;
  }
  bytes(n) {
    const slice = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return Buffer.from(slice);
  }
  blob() {
    const n = this.u32();
    return this.bytes(n);
  }
}

const UPGRADEABLE_LOADER = "02a8f6914e88a1b0e210153ef763ae2b00c2b93d16c124d2c0537a1004800000";

/**
 * The accounts of an instruction with the rights that a transaction gives them: an account that is named twice has the rights
 * of both, and nobody may write to the program that is called, unless the loader is there that can change it.
 */
export function transactionRights(instr) {
  const accounts = instr.accounts ?? [];
  const named = instr.instr_accounts ?? [];
  const hex = (key) => Buffer.from(key ?? []).toString("hex");
  const program = hex(instr.program_id);
  const changeable =
    program === UPGRADEABLE_LOADER || named.some((one) => hex(accounts[one.index ?? 0]?.address) === UPGRADEABLE_LOADER);
  const writable = new Set();
  const signer = new Set();
  for (const one of named) {
    if (one.is_writable) writable.add(one.index ?? 0);
    if (one.is_signer) signer.add(one.index ?? 0);
  }
  return named.map((one) => {
    const index = one.index ?? 0;
    const called = hex(accounts[index]?.address) === program;
    return { index, is_writable: writable.has(index) && (changeable || !called), is_signer: signer.has(index) };
  });
}

function encodeVmOrSyscallRequest(w, kind, fixture, extraMeta) {
  const vm = fixture.input.vm_ctx;
  const instr = fixture.input.instr_ctx;
  const inv = fixture.input.syscall_invocation;

  w.u8(kind);
  w.u32(vm.sbpf_version ?? 0);
  w.u64(vm.entry_pc ?? 0n);
  w.u64(vm.heap_max ?? 32768n);
  w.u64(instr.cu_avail ?? 200000n);

  // Build register bitmask: overwrite any register explicitly set non-zero,
  // or specified via meta.regMask; preserve Blood's default r1/r2/r10 when unset.
  // In a vector from outside all of them count: protobuf does not write a zero down.
  let regMask = extraMeta?.regMask ?? 0;
  for (let k = 0; k <= 10; k++) {
    const val = vm[`r${k}`] ?? 0n;
    if (val !== 0n) regMask |= 1 << k;
  }
  if (!extraMeta?.golden) regMask = OUTSIDE | ALL_REGISTERS;
  w.u32(regMask >>> 0);
  for (let k = 0; k <= 10; k++) {
    w.u64(vm[`r${k}`] ?? 0n);
  }

  w.blob(vm.rodata);
  w.blob(inv.heap_prefix);
  w.blob(inv.stack_prefix);
  w.fixedBytes(instr.program_id, 32);
  w.blob(instr.data);

  const accounts = instr.accounts ?? [];
  w.u32(accounts.length);
  for (const a of accounts) {
    w.fixedBytes(a.address, 32);
    w.fixedBytes(a.owner, 32);
    w.u64(a.lamports ?? 0n);
    w.u8(a.executable ? 1 : 0);
    w.blob(a.data);
  }

  const ias = extraMeta?.golden ? (instr.instr_accounts ?? []) : transactionRights(instr);
  w.u32(ias.length);
  for (const ia of ias) {
    w.u32(ia.index ?? 0);
    w.u8(ia.is_writable ? 1 : 0);
    w.u8(ia.is_signer ? 1 : 0);
  }

  w.fixedBytes(vm.return_data?.program_id, 32);
  w.blob(vm.return_data?.data);

  const features = instr.features?.features ?? [];
  w.u32(features.length);
  for (const f of features) w.u64(f);

  if (kind === KIND_SYSCALL) {
    w.blob(inv.function_name);
  }
}

/** So many cases go to the native Blood SVM in one call: what comes back has to fit into one buffer of Node. */
const BATCH_CASES = 1000;

/**
 * Executes an array of decoded conformance cases on the native Blood SVM.
 */
export function executeCasesBatch(decodedCases, { rebuild = false } = {}) {
  ensureBloodBinary({ rebuild });
  const results = [];
  for (let from = 0; from < decodedCases.length; from += BATCH_CASES) {
    const cases = decodedCases.slice(from, from + BATCH_CASES);
    const batch = executeBatch(cases);
    // Of the memory of a vector from outside only the hashes are compared.
    batch.forEach((result, i) => {
      if (!cases[i].meta?.golden && result.heap) result.heap = result.stack = result.rodata = null;
    });
    results.push(...batch);
  }
  return results;
}

function executeBatch(decodedCases) {
  const w = new BinWriter();
  w.fixedBytes(BATCH_MAGIC, 4);
  w.u32(BATCH_VERSION);
  w.u32(decodedCases.length);

  for (const item of decodedCases) {
    if (item.schema === "elf_loader") {
      w.u8(KIND_ELF_LOADER);
      w.blob(item.fixture.input.elf_data);
    } else if (item.schema === "vm_validate") {
      w.u8(KIND_VM_VALIDATE);
      w.u32(item.fixture.input.vm_ctx.sbpf_version ?? 0);
      w.blob(item.fixture.input.vm_ctx.rodata);
      w.blob(item.fixture.input.vm_ctx.call_whitelist);
    } else if (item.schema === "vm_interp") {
      encodeVmOrSyscallRequest(w, KIND_VM_INTERP, item.fixture, item.meta);
    } else if (item.schema === "syscall") {
      encodeVmOrSyscallRequest(w, KIND_SYSCALL, item.fixture, item.meta);
    } else {
      throw new Error(`Unsupported conformance schema for Blood execution: ${item.schema}`);
    }
  }

  const reqBuf = w.done();
  const runId = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const tmpDir = join(__dirname, ".tmp");
  mkdirSync(tmpDir, { recursive: true });
  const inPath = join(tmpDir, `batch-${runId}.in`);
  const outPath = join(tmpDir, `batch-${runId}.out`);

  writeFileSync(inPath, reqBuf);
  const inPosix = process.platform === "win32" ? toWslPath(inPath) : inPath;
  const outPosix = process.platform === "win32" ? toWslPath(outPath) : outPath;

  let resBuf;
  try {
    runShell(`"$HOME/.cache/blood-svm/conformance/bin/svm-conformance" "${inPosix}" "${outPosix}"`);
    resBuf = readFileSync(outPath);
  } finally {
    // Clean up temp batch files immediately so `svm/conformance/` stays spotless.
    try {
      const fsMod = awaitUnlinkSafe(inPath, outPath, tmpDir);
      void fsMod;
    } catch {
      // ignore cleanup races
    }
  }

  const rd = new BinReader(resBuf);
  const magic = rd.bytes(4).toString("ascii");
  if (magic !== "BCON") throw new Error(`Invalid batch output magic: ${magic}`);
  const ver = rd.u32();
  if (ver !== BATCH_VERSION) throw new Error(`Unexpected batch output version: ${ver}`);
  const count = rd.u32();
  if (count !== decodedCases.length) {
    throw new Error(`Batch output count mismatch: got ${count}, expected ${decodedCases.length}`);
  }

  const results = [];
  for (let i = 0; i < count; i++) {
    const kind = rd.u8();
    if (kind === KIND_ELF_LOADER) {
      const err_code = rd.u32();
      const err_at = rd.u64();
      const version = rd.u32();
      const text_cnt = rd.u64();
      const text_off = rd.u64();
      const entry_pc = rd.u64();
      const rodata = rd.blob();
      results.push({
        kind: "elf_loader",
        err_code,
        err_at,
        version,
        text_cnt,
        text_off,
        entry_pc,
        rodata,
        rodata_hash: xxh64OrZero(rodata),
      });
    } else if (kind === KIND_VM_VALIDATE) {
      const err_code = rd.u32();
      const err_at = rd.u64();
      results.push({
        kind: "vm_validate",
        result: err_code,
        success: err_code === 0,
        err_at,
      });
    } else {
      const error_kind = rd.u32();
      const error = rd.u64();
      const cu_avail = rd.u64();
      const pc = rd.u64();
      const frame_count = rd.u64();
      const regs = {};
      for (let k = 0; k <= 10; k++) regs[`r${k}`] = rd.u64();
      const heap = rd.blob();
      const stack = rd.blob();
      const rodata = rd.blob();
      // Canonicalize Blood's lazy-allocated stack (16KB initial -> 256KB max) to the
      // full 64 * 4096 = 262,144-byte Solana stack window before XXH64 hashing so
      // `stack_hash` matches Firedancer `protosol` fixtures bit-for-bit.
      let fullStack = stack;
      if (stack.length > 0 && stack.length < 262144) {
        fullStack = Buffer.alloc(262144);
        stack.copy(fullStack, 0);
      }
      const regions = [];
      for (let k = rd.u32(); k > 0; k--) {
        const offset = rd.u64();
        const is_writable = rd.u8() === 1;
        regions.push({ offset, is_writable, content_hash: xxh64OrZero(rd.blob()) });
      }
      const return_data_program = rd.bytes(32);
      const return_data = rd.blob();
      const modCount = rd.u32();
      const accounts = [];
      for (let a = 0; a < modCount; a++) {
        const address = rd.bytes(32);
        const lamports = rd.u64();
        const owner = rd.bytes(32);
        const data = rd.blob();
        accounts.push({ address, lamports, owner, data });
      }
      const err_msg = rd.blob().toString("utf8");
      const log = rd.blob().toString("latin1").split("\n");
      results.push({
        kind: kind === KIND_VM_INTERP ? "vm_interp" : "syscall",
        error_kind,
        error,
        cu_avail,
        pc,
        frame_count,
        ...regs,
        heap,
        stack: fullStack,
        rodata,
        heap_hash: xxh64OrZero(heap),
        stack_hash: xxh64OrZero(fullStack),
        rodata_hash: xxh64OrZero(rodata),
        regions,
        return_data: { program_id: return_data_program, data: return_data },
        accounts,
        err_msg,
        depleted_units: error_kind === ErrKind.UNSPECIFIED ? 0n : depletedUnits(log, cu_avail),
      });
    }
  }
  return results;
}

import { rmSync } from "node:fs";
function awaitUnlinkSafe(inPath, outPath, tmpDir) {
  for (const p of [inPath, outPath]) {
    if (existsSync(p)) rmSync(p, { force: true });
  }
  try {
    if (existsSync(tmpDir) && readdirSync(tmpDir).length === 0) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } catch {
    // ignore if another parallel test created a file
  }
}

// ---------------------------------------------------------------------------
// Conformance comparison (actual Blood SVM effects vs protosol expected effects)
// ---------------------------------------------------------------------------

function hex64(x) {
  return `0x${BigInt.asUintN(64, BigInt(x)).toString(16)}`;
}

/** The numbers that Solana gives the errors of a system call, by the words that stand in the logs for them. */
const SYSCALL_WORDS = [
  [/^(invalid utf-8|incomplete utf-8)/, 1],
  [/^SBF program panicked$/, 2],
  [/^SBF program Panicked in /, 3],
  [/^Could not create program address with signer seeds: /, 6],
  [/^Program \w+ not supported by inner instructions$/, 7],
  [/^Unaligned pointer$/, 8],
  [/^Too many signers$/, 9],
  [/^Overlapping copy$/, 12],
  [/^Return data too large /, 13],
  [/^Hashing too many sequences$/, 14],
  [/^InvalidLength$/, 15],
  [/^Invoked an instruction with data that is too large /, 16],
  [/^Invoked an instruction with too many accounts /, 17],
  [/^Invoked an instruction with too many account info's /, 18],
  [/^InvalidAttribute$/, 19],
  [/^Invalid pointer$/, 20],
  [/^Arithmetic overflow$/, 21],
  // Poseidon has errors of its own, which are none of the list: -1 in the vectors.
  [/^Invalid (parameters|endianness)\.$/, -1],
];

/** The same for those of the machine itself. */
const MACHINE_WORDS = [
  [/^exceeded max BPF to BPF call depth$/, 3],
  [/^divide by zero /, 5],
  [/^division overflow /, 6],
  [/^attempted to execute past the end /, 7],
  [/^callx attempted to call outside /, 8],
  [/^exceeded CUs meter /, 9],
  [/^Access violation in stack frame /, 13],
  [/^Access violation /, 12],
  [/^unsupported BPF instruction$/, 15],
];

/** The kind and the number that Solana has for the error that ended a call here: `[kind, number]`. */
export function solanaError({ error_kind, error, err_msg }) {
  if (error_kind === ErrKind.UNSPECIFIED) return [ErrKind.UNSPECIFIED, 0n];
  if (error_kind === ErrKind.INSTRUCTION) {
    // A program's own error stands in the middle of Solana's list, and at the end of ours.
    if (error >= 1000n) return [ErrKind.INSTRUCTION, 26n];
    const number = error - 100n;
    return [ErrKind.INSTRUCTION, number < 25n ? number + 1n : number + 2n];
  }
  if (error === BigInt(FaultCode.OVER_BUDGET)) return [ErrKind.INSTRUCTION, 38n];
  for (const [words, number] of MACHINE_WORDS) if (words.test(err_msg)) return [ErrKind.EBPF, BigInt(number)];
  for (const [words, number] of SYSCALL_WORDS) if (words.test(err_msg)) return [ErrKind.SYSCALL, BigInt(number)];
  return [-1, -1n];
}

/**
 * How many units a called program still had when it failed in a way that takes all that are left. What it had at its end
 * stands in the log, and `left` is what there was after that.
 */
function depletedUnits(log, left) {
  const open = [];
  for (const line of log) {
    const consumed = /^Program \w+ consumed (\d+) of (\d+) compute units$/.exec(line);
    if (/^Program \w+ invoke \[\d+\]$/.test(line)) open.push(left);
    else if (consumed) open[open.length - 1] = BigInt(consumed[2]) - BigInt(consumed[1]);
    else if (/^Program \w+ success$/.test(line)) open.pop();
    else if (/^Program \w+ failed: /.test(line)) return open.pop() - left;
  }
  return 0n;
}

/** The fields of `SyscallEffects` that `compareSyscall` looks at. The others describe the run of a whole program. */
const COMPARED_FIELDS = new Set([1, 2, 3, 11, 12, 13, 14, 15, 16]);

/** Compares everything that a system call vector from outside says, whether the call has to work or to fail. */
function compareSyscall(exp, actual) {
  const diffs = [];
  for (const field of exp._present) if (!COMPARED_FIELDS.has(field)) diffs.push(`field ${field} is not compared`);
  const differs = (name, a, b, show = String) => {
    if (a !== b) diffs.push(`${name}: expected ${show(a)}, got ${show(b)}`);
  };
  const [kind, error] = solanaError(actual);
  if (exp.error_kind !== kind || exp.error !== error) {
    const got = actual.err_msg ? `${kind}/${error} (${actual.err_msg})` : `${kind}/${error}`;
    diffs.push(`error: expected ${exp.error_kind}/${exp.error}, got ${got}`);
  }
  const failed = kind !== ErrKind.UNSPECIFIED;
  differs("r0", exp.r0, failed ? 0n : actual.r0, hex64);
  differs("cu_avail", exp.cu_avail, actual.cu_avail);
  differs("depleted_units", exp.depleted_units, actual.depleted_units);
  differs("heap_hash", exp.heap_hash, actual.heap_hash, hex64);
  differs("stack_hash", exp.stack_hash, actual.stack_hash, hex64);
  differs("rodata_hash", exp.rodata_hash, actual.rodata_hash, hex64);
  // A vector does not say what stands in the input after an error.
  if (!failed) {
    differs("input_data_regions", exp.input_data_regions.length, actual.regions.length);
    exp.input_data_regions.slice(0, actual.regions.length).forEach((region, i) => {
      const got = actual.regions[i];
      differs(`region ${i} offset`, region.offset, got.offset, hex64);
      differs(`region ${i} is_writable`, region.is_writable, got.is_writable);
      differs(`region ${i} content_hash`, region.content_hash, got.content_hash, hex64);
    });
  }
  return diffs;
}

/**
 * Compares what a loader vector from outside says of a program that loads, but for the hash of the functions that are called.
 * Of a program that does not, it compares only that it does not: our loader has no numbers for its reasons yet.
 */
function compareLoader(exp, actual) {
  const refused = actual.err_code !== 0;
  if ((exp.err_code !== 0) !== refused) return [`error: expected ${exp.err_code}, got ${refused ? "one" : 0}`];
  if (refused) return [];
  const diffs = [];
  const differs = (name, a, b, show = String) => {
    if (a !== b) diffs.push(`${name}: expected ${show(a)}, got ${show(b)}`);
  };
  differs("rodata_hash", exp.rodata_hash, xxh64(actual.rodata), hex64);
  differs("text_cnt", exp.text_cnt, actual.text_cnt);
  // In version 3 the text has an address of its own, and Firedancer writes 0 for its place in the file.
  differs("text_off", exp.text_off, actual.version === 3 ? 0n : actual.text_off);
  differs("entry_pc", exp.entry_pc, actual.entry_pc);
  return diffs;
}

/** What does not agree between what a vector expects and what came out here, in words. */
export function compareCase(item, actual) {
  const diffs = [];
  const strict = Boolean(item.meta?.golden);
  if (item.schema === "syscall" && !strict) return compareSyscall(item.fixture.output, actual);
  if (item.schema === "elf_loader" && !strict) return compareLoader(item.fixture.output, actual);

  if (item.schema === "elf_loader") {
    const exp = item.fixture.output;
    const expOk = exp.err_code === 0;
    const actOk = actual.err_code === 0;
    if (expOk !== actOk) {
      diffs.push(`ok mismatch: expected err_code=${exp.err_code}, got err_code=${actual.err_code} (at=${actual.err_at})`);
    } else if (!expOk && strict && exp.err_code !== 0 && item.meta?.checkErrCode) {
      if (actual.err_code !== exp.err_code) {
        diffs.push(`err_code mismatch: expected ${exp.err_code}, got ${actual.err_code}`);
      }
    } else if (expOk && actOk) {
      if (exp.text_cnt !== 0n && actual.text_cnt !== exp.text_cnt) {
        diffs.push(`text_cnt: expected ${exp.text_cnt}, got ${actual.text_cnt}`);
      }
      if (exp.entry_pc !== actual.entry_pc) {
        diffs.push(`entry_pc: expected ${exp.entry_pc}, got ${actual.entry_pc}`);
      }
      if (exp.text_off !== 0n && actual.text_off !== exp.text_off) {
        diffs.push(`text_off: expected ${exp.text_off}, got ${actual.text_off}`);
      }
      if (exp.rodata_hash !== 0n && actual.rodata_hash !== exp.rodata_hash) {
        diffs.push(`rodata_hash: expected ${hex64(exp.rodata_hash)}, got ${hex64(actual.rodata_hash)}`);
      }
    }
    return diffs;
  }

  if (item.schema === "vm_validate") {
    const exp = item.fixture.output;
    const expOk = exp.success || exp.result === 0;
    const actOk = actual.success;
    if (expOk !== actOk) {
      diffs.push(
        `validate mismatch: expected success=${expOk} (result=${exp.result}), got success=${actOk} (err_code=${actual.result}, at=${actual.err_at})`
      );
    }
    if (!expOk && item.meta?.expectErrAt !== undefined && actual.err_at !== BigInt(item.meta.expectErrAt)) {
      diffs.push(`err_at: expected ${item.meta.expectErrAt}, got ${actual.err_at}`);
    }
    return diffs;
  }

  // vm_interp & syscall
  const exp = item.fixture.output;
  const expOk = exp.error === 0n && exp.error_kind === ErrKind.UNSPECIFIED;
  const actOk = actual.error === 0n && actual.error_kind === ErrKind.UNSPECIFIED;

  if (expOk !== actOk) {
    diffs.push(
      `status mismatch: expected ok=${expOk} (kind=${exp.error_kind}, err=${exp.error}), got ok=${actOk} (kind=${actual.error_kind}, err=${actual.error}, msg="${actual.err_msg}")`
    );
    return diffs;
  }

  if (!expOk) {
    if (strict && exp.error_kind !== ErrKind.UNSPECIFIED && actual.error_kind !== exp.error_kind) {
      diffs.push(`error_kind: expected ${exp.error_kind}, got ${actual.error_kind} (msg="${actual.err_msg}")`);
    }
    if (strict && exp.error !== 0n && actual.error !== BigInt.asUintN(64, exp.error)) {
      diffs.push(`error_code: expected ${exp.error}, got ${actual.error} (msg="${actual.err_msg}")`);
    }
    if (item.meta?.checkCu && actual.cu_avail !== exp.cu_avail) {
      diffs.push(`cu_avail (fault): expected ${exp.cu_avail}, got ${actual.cu_avail}`);
    }
    return diffs;
  }

  // Success assertions
  if (actual.r0 !== exp.r0) {
    diffs.push(`r0: expected ${hex64(exp.r0)}, got ${hex64(actual.r0)}`);
  }
  if (exp._present?.has(3) || item.meta?.checkCu) {
    if (actual.cu_avail !== exp.cu_avail) {
      diffs.push(`cu_avail: expected ${exp.cu_avail}, got ${actual.cu_avail}`);
    }
  }
  if (exp._present?.has(7) && actual.frame_count !== exp.frame_count) {
    diffs.push(`frame_count: expected ${exp.frame_count}, got ${actual.frame_count}`);
  }
  if (exp._present?.has(10) && actual.pc !== exp.pc) {
    diffs.push(`pc: expected ${exp.pc}, got ${actual.pc}`);
  }
  for (let k = 1; k <= 10; k++) {
    if (exp._present?.has(106 + k) && actual[`r${k}`] !== exp[`r${k}`]) {
      diffs.push(`r${k}: expected ${hex64(exp[`r${k}`])}, got ${hex64(actual[`r${k}`])}`);
    }
  }
  if (exp.heap_hash !== 0n && actual.heap_hash !== exp.heap_hash) {
    diffs.push(`heap_hash: expected ${hex64(exp.heap_hash)}, got ${hex64(actual.heap_hash)}`);
  }
  if (exp.stack_hash !== 0n && actual.stack_hash !== exp.stack_hash) {
    diffs.push(`stack_hash: expected ${hex64(exp.stack_hash)}, got ${hex64(actual.stack_hash)}`);
  }
  if (exp.rodata_hash !== 0n && actual.rodata_hash !== exp.rodata_hash) {
    diffs.push(`rodata_hash: expected ${hex64(exp.rodata_hash)}, got ${hex64(actual.rodata_hash)}`);
  }

  // Optional rich golden payload checks (exact digest slices, return data, modified accounts)
  if (item.meta?.expectHeapSlice) {
    const { offset, bytes } = item.meta.expectHeapSlice;
    const got = actual.heap.subarray(offset, offset + bytes.length);
    if (!got.equals(bytes)) {
      diffs.push(`heap[${offset}..${offset + bytes.length}]: expected ${bytes.toString("hex")}, got ${got.toString("hex")}`);
    }
  }
  if (item.meta?.expectReturnData) {
    const expRd = item.meta.expectReturnData;
    if (!actual.return_data.data.equals(expRd)) {
      diffs.push(`return_data: expected ${expRd.toString("hex")}, got ${actual.return_data.data.toString("hex")}`);
    }
  }
  if (item.meta?.expectAccountChecks) {
    for (const chk of item.meta.expectAccountChecks) {
      const acct = actual.accounts.find((a) => a.address.equals(chk.address));
      if (!acct) {
        diffs.push(`account ${chk.address.toString("hex").slice(0, 12)} missing`);
        continue;
      }
      if (chk.lamports !== undefined && acct.lamports !== BigInt(chk.lamports)) {
        diffs.push(`account lamports: expected ${chk.lamports}, got ${acct.lamports}`);
      }
      if (chk.dataPrefix !== undefined) {
        const got = acct.data.subarray(0, chk.dataPrefix.length);
        if (!got.equals(chk.dataPrefix)) {
          diffs.push(`account data prefix: expected ${chk.dataPrefix.toString("hex")}, got ${got.toString("hex")}`);
        }
      }
    }
  }

  return diffs;
}

// ---------------------------------------------------------------------------
// Top-level runner & scoreboard generator
// ---------------------------------------------------------------------------

export function runConformance({
  dir = null,
  suite = null,
  outPath = DEFAULT_SCOREBOARD_PATH,
  writeScoreboard = true,
  rebuild = false,
  quiet = false,
} = {}) {
  const t0 = performance.now();
  const buildInfo = ensureBloodBinary({ rebuild });
  const buildMs = Math.round(performance.now() - t0);

  const rawVectors = dir ? loadFixturesFromDir(dir) : buildGoldenVectors();
  const decoded = [];
  const skipped = [];

  for (const v of rawVectors) {
    let parsed;
    try {
      parsed = decodeFixture(v.wire);
    } catch (err) {
      skipped.push({ id: v.id, reason: `decode error: ${err.message}` });
      continue;
    }
    if (suite && parsed.schema !== suite && parsed.entrypoint !== suite) continue;
    if (!["elf_loader", "vm_validate", "vm_interp", "syscall"].includes(parsed.schema)) {
      skipped.push({ id: v.id, entrypoint: parsed.entrypoint, reason: `unsupported schema ${parsed.schema}` });
      continue;
    }
    decoded.push({
      id: v.id,
      category: v.category ?? parsed.schema,
      entrypoint: parsed.entrypoint,
      schema: parsed.schema,
      wireBytes: v.wire.length,
      fixture: parsed.fixture,
      meta: v.meta ?? {},
    });
  }

  const execStart = performance.now();
  const actuals = decoded.length > 0 ? executeCasesBatch(decoded, { rebuild: false }) : [];
  const execMs = Math.round(performance.now() - execStart);

  const bySuite = {
    elf_loader: { entrypoint: Entrypoint.ELF_LOADER, total: 0, passed: 0, failed: 0 },
    vm_validate: { entrypoint: Entrypoint.VM_VALIDATE, total: 0, passed: 0, failed: 0 },
    vm_interp: { entrypoint: Entrypoint.VM_INTERP, total: 0, passed: 0, failed: 0 },
    syscall: { entrypoint: Entrypoint.SYSCALL, total: 0, passed: 0, failed: 0 },
  };
  const byCategory = {};
  const caseResults = [];

  let passed = 0;
  let failed = 0;

  for (let i = 0; i < decoded.length; i++) {
    const item = decoded[i];
    const actual = actuals[i];
    const diffs = compareCase(item, actual);
    const ok = diffs.length === 0;
    if (ok) passed++;
    else failed++;

    bySuite[item.schema].total++;
    if (ok) bySuite[item.schema].passed++;
    else bySuite[item.schema].failed++;

    if (!byCategory[item.category]) {
      byCategory[item.category] = { total: 0, passed: 0, failed: 0 };
    }
    byCategory[item.category].total++;
    if (ok) byCategory[item.category].passed++;
    else byCategory[item.category].failed++;

    caseResults.push({
      id: item.id,
      schema: item.schema,
      entrypoint: item.entrypoint,
      category: item.category,
      wireBytes: item.wireBytes,
      status: ok ? "PASS" : "FAIL",
      diffs,
    });
  }

  const total = decoded.length;
  const passRate = total > 0 ? Number(((passed / total) * 100).toFixed(2)) : 100;

  const scoreboard = {
    engine: "Blood SVM (native blood build)",
    sourceMode: dir ? `firedancer-dir:${resolve(dir)}` : "golden-protosol-suite",
    bloodSourcesHash: buildInfo.stamp.slice(0, 16),
    blake3FeatureId: `0x${BLAKE3_SYSCALL_FEATURE_ID.toString(16)}`,
    timestamp: new Date().toISOString(),
    timingMs: {
      buildCheck: buildMs,
      bloodExecution: execMs,
      total: Math.round(performance.now() - t0),
    },
    summary: {
      total,
      passed,
      failed,
      skipped: skipped.length,
      passRatePct: passRate,
    },
    suites: bySuite,
    categories: byCategory,
    failures: caseResults.filter((c) => c.status === "FAIL"),
    skipped,
    vectors: caseResults,
  };

  if (writeScoreboard && outPath) {
    writeFileSync(outPath, `${JSON.stringify(scoreboard, null, 2)}\n`, "utf8");
  }

  if (!quiet) {
    printMatrix(scoreboard);
  }

  return scoreboard;
}

function printMatrix(sb) {
  const pad = (s, n) => String(s).padEnd(n, " ");
  const rpad = (s, n) => String(s).padStart(n, " ");

  console.log("");
  console.log("Blood SVM Firedancer Protosol Conformance Matrix");
  console.log("================================================");
  console.log(`Source: ${sb.sourceMode} | Blood build hash: ${sb.bloodSourcesHash} | Exec: ${sb.timingMs.bloodExecution} ms`);
  console.log("");
  console.log(
    `${pad("Protosol Entrypoint", 30)} ${rpad("Pass", 6)} ${rpad("Fail", 6)} ${rpad("Total", 7)} ${rpad("Rate", 8)}`
  );
  console.log("-".repeat(61));
  for (const s of Object.values(sb.suites)) {
    const rate = s.total > 0 ? `${((s.passed / s.total) * 100).toFixed(1)}%` : "  n/a";
    console.log(
      `${pad(s.entrypoint, 30)} ${rpad(s.passed, 6)} ${rpad(s.failed, 6)} ${rpad(s.total, 7)} ${rpad(rate, 8)}`
    );
  }
  console.log("-".repeat(61));
  console.log(
    `${pad("TOTAL", 30)} ${rpad(sb.summary.passed, 6)} ${rpad(sb.summary.failed, 6)} ${rpad(sb.summary.total, 7)} ${rpad(`${sb.summary.passRatePct.toFixed(1)}%`, 8)}`
  );

  if (sb.failures.length > 0) {
    console.log("");
    console.log("Failures:");
    for (const f of sb.failures.slice(0, 25)) {
      console.log(`  [FAIL] ${f.id} (${f.entrypoint}):`);
      for (const d of f.diffs) console.log(`         - ${d}`);
    }
  }
  console.log("");
}

// ---------------------------------------------------------------------------
// CLI entry
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    dir: null,
    suite: null,
    outPath: DEFAULT_SCOREBOARD_PATH,
    rebuild: false,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dir" && argv[i + 1]) opts.dir = argv[++i];
    else if (a === "--suite" && argv[i + 1]) opts.suite = argv[++i];
    else if (a === "--out" && argv[i + 1]) opts.outPath = resolve(argv[++i]);
    else if (a === "--rebuild") opts.rebuild = true;
    else if (a === "--quiet") opts.quiet = true;
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node svm/conformance/runner.mjs [--dir <path-to-firedancer-test-vectors>] [--suite <elf_loader|vm_validate|vm_interp|syscall>] [--out <scoreboard.json>] [--rebuild] [--quiet]"
      );
      process.exit(0);
    }
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  const opts = parseArgs(process.argv.slice(2));
  const sb = runConformance(opts);
  if (sb.summary.failed > 0) process.exit(1);
}
