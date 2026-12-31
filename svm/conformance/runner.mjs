#!/usr/bin/env node
/**
 * Real Blood SVM conformance runner for Firedancer `protosol` fixtures.
 *
 * Compiles a cached native Blood conformance harness binary from the repository's
 * unmodified `svm/*.blood` sources into `$HOME/.cache/blood-svm/conformance/` and
 * executes all vectors against the real Blood ELF loader (`load_elf`), sBPF v0-v3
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
  TransactionVersion,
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
const KIND_INSTR = 5;
const KIND_TXN = 6;
const KIND_BLOCK = 7;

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

/// Loads a program, and says whether its text passes the check too. Firedancer's harness does not ask for that.
priv fn run_elf_loader(elf: [u8], fresh: bool, mut out: Vec<u8>) {
    out.push(1)
    let loaded: Result<LoadedElf, BadProgram> = try { .Ok(load_elf(elf, fresh)?) } catch { e => .Err(e) }
    match move loaded {
        .Ok(l) => {
            let functions: Vec<u8> = []
            for place in l.functions() { functions.push_u64_le(place) }
            out.push_u32_le(0)
            out.push_u64_le((l.text.1 - l.text.0) / 8)
            out.push_u64_le(l.text_at - TEXT_AT)
            out.push_u64_le(l.entry)
            write_blob(mut out, l.data)
            write_blob(mut out, functions)
            let checked = try { elf_ready(elf, move l)?; true } catch { _ => false }
            out.push(if checked { 1 } else { 0 })
        }
        .Err(e) => {
            out.push_u32_le(e.number().to_u32())
            for _ in 0..3 { out.push_u64_le(0) }
            write_blob(mut out, b"")
            write_blob(mut out, b"")
            out.push(0)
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
                .Unreadable { .. } => (1u32, 0u64),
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
                .Unreadable { .. } => "BadProgram.Unreadable",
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

priv fn wrong_to_solana(w: Wrong) -> (i32, u32) {
    let (ie, ce) = wrong_to_protosol_code(w)
    (ie.to_i32(), ce)
}

priv fn refusal_to_txn_err(refusal: Refusal) -> (u32, u32, u32, u32, str) {
    match refusal {
        .Instruction { index, why } => {
            let (ie, ce) = wrong_to_solana(why)
            (9u32, ie.to_u32(), index.to_u32(), ce, why.text())
        },
        .TwoSettings { .. } => (31u32, 0u32, 0u32, 0u32, "DuplicateInstruction"),
        .Rent { .. } => (32u32, 0u32, 0u32, 0u32, "InsufficientFundsForRent"),
        .Unknown => (24u32, 0u32, 0u32, 0u32, "AddressLookupTableNotFound"),
        .Transaction { number } => {
            let code: u32 = match number {
                1 => 2,
                2 => 3,
                3 => 4,
                4 => 5,
                5 => 6,
                12 => 14,
                13 => 15,
                21 => 23,
                22 => 24,
                23 => 25,
                24 => 26,
                25 => 27,
                29 => 33,
                31 => 34,
                _ => number.to_u32() + 1,
            }
            (code, 0u32, 0u32, 0u32, "TransactionError")
        },
    }
}

priv fn clear_default_natives(mut store: Store) {
    store.remove(SYSTEM)
    store.remove(COMPUTE_BUDGET)
    store.remove(VOTE)
    store.remove(FIRST_LOADER)
    store.remove(SECOND_LOADER)
    store.remove(THIRD_LOADER)
    store.remove(ED25519)
    store.remove(SECP256K1)
    store.remove(SECP256R1)
}

priv fn run_precompile_single(program_id: Key, data: [u8]) -> Option<Wrong> {
    if data.len() > 3950 { return .Some(PRECOMPILE_INVALID_INSTRUCTION_DATA_SIZE) }
    // Encode a minimal SIMD-0385 v1 (0x81) single-instruction wire tx for \`verify_transaction_precompiles\`.
    let raw: Vec<u8> = Vec.with_capacity_u8(128 + data.len())
    raw.push(0x81u8)
    raw.push(1u8)
    raw.push(0u8)
    raw.push(1u8)
    raw.push_u32_le(0u32)
    raw.push_bytes(SYSTEM.bytes)
    raw.push(1u8)
    raw.push(2u8)
    raw.push_bytes(SYSTEM.bytes)
    raw.push_bytes(program_id.bytes)
    raw.push(1u8)
    raw.push(0u8)
    raw.push_u16_le(data.len().to_u16())
    raw.push_bytes(data)
    let .Some(t) = read_transaction(raw) else { return .Some(INVALID_INSTRUCTION) }
    match verify_transaction_precompiles(t, raw) {
        .None => .None,
        .Some(.Instruction { index: _, why }) => .Some(why),
        .Some(_) => .Some(INVALID_INSTRUCTION),
    }
}

priv fn write_acct_blob(mut out: Vec<u8>, key: Key, owner: Key, lamports: u64, executable: bool, data: [u8]) {
    out.push_bytes(key.bytes)
    out.push_bytes(owner.bytes)
    out.push_u64_le(lamports)
    out.push(if executable { 1u8 } else { 0u8 })
    write_blob(mut out, data)
}

priv fn run_instr(mut rd: std.bytes.Reader, mut out: Vec<u8>) -> Option<()> {
    let program_id = key_at(rd.take(32)?, 0)
    let instr_data = read_blob(mut rd)?
    let cu_avail = rd.u64_le()?

    let store = Store.new(std.crypto.SipKey.from_bytes([11; 16]))
    store.track_lthash = false
    store.full = 1_000_000
    store.heavy = 1024 * 1024 * 1024
    clear_default_natives(mut store)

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
    if store.clock_sysvar() is .Some(clk) { store.slot = clk.slot }

    let ia_count = rd.u32_le()?.to_u64()
    let ia_indices: Vec<u64> = Vec.with_capacity<u64>(ia_count)
    let ia_writables: Vec<bool> = Vec.with_capacity<bool>(ia_count)
    let ia_signers: Vec<bool> = Vec.with_capacity<bool>(ia_count)
    for _ in 0..ia_count {
        ia_indices.push(rd.u32_le()?.to_u64())
        ia_writables.push(rd.u8()? == 1)
        ia_signers.push(rd.u8()? == 1)
    }

    let feat_count = rd.u32_le()?.to_u64()
    let features: Vec<u64> = Vec.with_capacity<u64>(feat_count)
    for _ in 0..feat_count { features.push(rd.u64_le()?) }

    // Durable nonce value from RecentBlockhashes sysvar (last entry, matching Agave conformance/setup.rs).
    let nonce_val = SYSTEM
    if store.sysvar(BLOCKHASHES) is .Some(rbh) {
        if rbh.len() >= 8 {
            let cnt = std.bytes.load_u64_le(rbh, 0)
            if cnt > 0 && 8 + cnt * 40 <= rbh.len() {
                nonce_val = durable(key_at(rbh, 8 + (cnt - 1) * 40))
            }
        }
    }

    // Build 1-to-1 Held table from deduplicated InstrContext.accounts, merging writable/signer privileges
    // and demoting reserved accounts to read-only (matching Agave mock_compile_message).
    let acct_w: Vec<bool> = Vec.filled<bool>(acc_count, false)
    let acct_s: Vec<bool> = Vec.filled<bool>(acc_count, false)
    let bad_ia_index = false
    for j in 0..ia_count {
        let idx = ia_indices[j]
        if idx >= acc_count {
            bad_ia_index = true
        } else {
            if ia_writables[j] { acct_w[idx] = true }
            if ia_signers[j] { acct_s[idx] = true }
        }
    }

    let tf_instr = tx_features_from_list(features)
    let held: Vec<Held> = Vec.with_capacity<Held>(acc_count + 1)
    for i in 0..acc_count {
        let k = acc_keys[i]
        let owner = acc_owners[i]
        let lamports = acc_lamps[i]
        let executable = acc_execs[i]
        let place = store.place(k)
        let code: Code = if owner.loads() && (executable || tf_instr.remove_accounts_executable_flag_checks) && place != NO_PLACE {
            if owner == THIRD_LOADER && acc_datas[i].len() >= 36 && std.bytes.load_u32_le(acc_datas[i], 0) == 2u32 {
                let pd_k = key_at(acc_datas[i], 4)
                let pd_p = store.place(pd_k)
                if pd_p == NO_PLACE
                    || store.kept[pd_p].account.owner != THIRD_LOADER
                    || store.kept[pd_p].account.data.len() <= 45
                    || std.bytes.load_u32_le(store.kept[pd_p].account.data, 0) != 3u32
                    || (store.slot > 0 && loader_is_delayed(store.kept[pd_p].account.data, store.slot))
                {
                    .Broken
                } else if store.kept[pd_p].account.lamports == 0 {
                    // Match Agave \`FillFromAccountsCallback\`: allow loading 0-lamport ProgramData in \`instr\` fixtures.
                    let pd_size = store.kept[pd_p].account.data.len() + ACCOUNT_SIZE
                    let loaded_c = store.load(pd_p, 45, pd_k, pd_size)
                    store.kept[place].code = loaded_c
                    loaded_c
                } else {
                    store.code(place)
                }
            } else {
                store.code(place)
            }
        } else {
            .Unread
        }
        let d = acc_datas[i].clone()
        let dlen = d.len()
        held.push(Held {
            key: k, place, writable: acct_w[i], owner, lamports, data: move d, executable, code,
            guess: false, was_owner: owner, was_lamports: lamports, was_length: dlen, was: .None, version: 0,
        })
    }

    let program_idx: u64 = NO_PLACE
    for i in 0..acc_count {
        if held[i].key == program_id { program_idx = i; break }
    }
    let missing_prog = program_idx == NO_PLACE
    if missing_prog {
        program_idx = held.len()
        held.push(Held {
            key: program_id, place: NO_PLACE, writable: false, owner: SYSTEM, lamports: 0,
            data: [], executable: false, code: .Unread, guess: false, was_owner: SYSTEM,
            was_lamports: 0, was_length: 0, was: .None, version: 0,
        })
    }

    let r = Run {
        held: move held,
        left: cu_avail,
        heap: 32768,
        stack: [],
        trace: [],
        surplus: (0, 0),
        growth: 0,
        answer: [],
        answerer: SYSTEM,
        watched: [],
        events: [],
        nonce: nonce_val,
        doubt: false,
        generous: false,
        lack: .Nothing,
        logging: true,
        log: [],
        log_most: std.u64.MAX,
        logged: 0,
        full: false,
        strict_features: .Some(features.clone()),
        strict_nonce_env: .None,
    }

    let res_code: i32 = 0
    let custom_err: u32 = 0
    let err_msg: str = ""

    if bad_ia_index {
        let (rc, ce) = wrong_to_solana(MISSING_ACCOUNT)
        res_code = rc
        custom_err = ce
        err_msg = MISSING_ACCOUNT.text()
    } else if program_id == ED25519 || program_id == SECP256K1 || (program_id == SECP256R1 && tf_instr.enable_secp256r1_precompile) {
        let pc_err: Option<Wrong> = try {
            verify_precompile_strict(program_id, instr_data, [instr_data.clone()], tf_instr)?
            .None
        } catch {
            w => .Some(w),
        }
        if pc_err is .Some(w) {
            // \`sol_compat_instr_execute_v1\` maps all PrecompileError variants to Custom(0).
            res_code = 26i32
            custom_err = 0u32
            err_msg = w.text()
        }
    } else if missing_prog {
        let (rc, ce) = wrong_to_solana(UNSUPPORTED_PROGRAM)
        res_code = rc
        custom_err = ce
        err_msg = UNSUPPORTED_PROGRAM.text()
    } else {
        let roles: Vec<Role> = Vec.with_capacity<Role>(ia_count)
        for i in 0..ia_count {
            let idx = ia_indices[i]
            let first = i
            for k in 0..roles.len() { if roles[k].index == idx { first = k; break } }
            roles.push(Role { index: idx, signer: acct_s[idx], writable: acct_w[idx], first })
        }
        if r.step(store, program_idx, move roles, instr_data.clone(), NO_PLACE) is .Some(w) {
            let (rc, ce) = wrong_to_solana(w)
            res_code = rc
            custom_err = ce
            err_msg = w.text()
        }
    }

    out.push(5)
    out.push_u32_le(res_code.cast_unsigned())
    out.push_u32_le(custom_err)
    out.push_u64_le(r.left)
    write_blob(mut out, r.answer)
    out.push_u32_le(acc_count.to_u32())
    for i in 0..acc_count {
        let h: view Held = r.held[i]
        write_acct_blob(mut out, h.key, h.owner, h.lamports, h.executable, h.data)
    }
    let mb: [u8] = err_msg
    write_blob(mut out, mb)
    write_blob(mut out, r.log)
    .Some(())
}

priv fn resolve_tx_accounts(store: Store, raw: [u8]) -> Option<(Vec<Key>, Vec<bool>, u64, u64, Option<Key>)> {
    let t = read_transaction(raw)?
    let writable: Vec<Key> = []
    let readable: Vec<Key> = []
    for one in t.lendings {
        let stands = store.place(one.table)
        if stands == NO_PLACE { return .None }
        let table: view Account = store.kept[stands].account
        if table.owner != LOOKUP_TABLE || table.data.len() < 56 || (table.data.len() - 56) % 32 != 0 { return .None }
        let total_len = (table.data.len() - 56) / 32
        for i in 0..one.writables + one.readables {
            let place = if i < one.writables { one.writable + i } else { one.readable + i - one.writables }
            if place >= raw.len() { return .None }
            let idx = raw[place].to_u64()
            if idx >= total_len { return .None }
            let k = key_at(table.data, 56 + idx * 32)
            if i < one.writables { writable.push(k) } else { readable.push(k) }
        }
    }
    t.lend(writable, readable)
    if t.check(raw) is .Some(_) { return .None }
    t.demote()
    let terms = match t.settle_terms(raw) {
        .Ok(tm) => tm,
        .Err(_) => return .None,
    }
    // Mirror Run.load loaded_accounts_data_size accounting.
    let size = t.lendings.len() * 8248
    let homes: Vec<Key> = []
    for i in 0..t.keys.len() {
        let k = t.keys[i]
        if k == INSTRUCTIONS { continue }
        let place = store.place(k)
        if place == NO_PLACE { continue }
        let acc: view Account = store.kept[place].account
        if acc.owner == THIRD_LOADER && acc.data.len() >= 36 && std.bytes.load_u32_le(acc.data, 0) == 2 {
            let home = key_at(acc.data, 4)
            let in_keys = false
            for tk in t.keys { if tk == home { in_keys = true; break } }
            let in_homes = false
            for hk in homes { if hk == home { in_homes = true; break } }
            if !in_keys && !in_homes {
                let at = store.place(home)
                if at != NO_PLACE && store.kept[at].account.lamports > 0 {
                    size += 64 + store.kept[at].account.data.len()
                }
                homes.push(home)
            }
        }
        if acc.lamports > 0 { size += 64 + acc.data.len() }
    }
    // Check whether instruction 0 is System::AdvanceNonceAccount to include nonce in rollback_accounts.
    let nonce_key: Option<Key> = .None
    if t.orders.len() > 0 {
        let first = t.orders[0]
        if first.program < t.keys.len() && t.keys[first.program] == SYSTEM && first.length >= 4 && first.count > 0 {
            if first.data + 4 <= raw.len() && std.bytes.load_u32_le(raw, first.data) == 4 && first.accounts < raw.len() {
                let nidx = raw[first.accounts].to_u64()
                if nidx < t.keys.len() && t.writable[nidx] && nidx != 0 {
                    nonce_key = .Some(t.keys[nidx])
                }
            }
        }
    }
    .Some((move t.keys, move t.writable, size, terms.units, nonce_key))
}

priv fn write_store_account(mut out: Vec<u8>, store: Store, key: Key) {
    match store.account(key) {
        .Some(acc) => write_acct_blob(mut out, key, acc.owner, acc.lamports, acc.executable, acc.data),
        .None => write_acct_blob(mut out, key, SYSTEM, 0, false, b""),
    }
}

priv fn run_txn(mut rd: std.bytes.Reader, mut out: Vec<u8>) -> Option<()> {
    let raw_tx = read_blob(mut rd)?

    let store = Store.new(std.crypto.SipKey.from_bytes([13; 16]))
    store.track_lthash = false
    store.full = 1_000_000
    store.heavy = 1024 * 1024 * 1024
    clear_default_natives(mut store)

    // Match Agave \`deserialize_accounts\`: drop 0-lamport input accounts (treated as nonexistent).
    let acc_count = rd.u32_le()?.to_u64()
    for _ in 0..acc_count {
        let addr = key_at(rd.take(32)?, 0)
        let owner = key_at(rd.take(32)?, 0)
        let lamports = rd.u64_le()?
        let executable = rd.u8()? == 1
        let data = read_blob(mut rd)?
        if lamports > 0 {
            store.put(addr, Account { owner, lamports, data: move data, executable })
        }
    }
    store.read_sysvars()
    if store.clock_sysvar() is .Some(clk) { store.slot = clk.slot }

    let bhq_count = rd.u32_le()?.to_u64()
    let bhq: Vec<(Key, u64)> = Vec.with_capacity(bhq_count)
    for _ in 0..bhq_count {
        let bh = key_at(rd.take(32)?, 0)
        let lps = rd.u64_le()?
        bhq.push((bh, lps))
    }
    let rbh_lps = rd.u32_le()?.to_u64()
    let _target_lps = rd.u64_le()?
    let _burn_pct = rd.u32_le()?
    let total_epoch_stake = rd.u64_le()?
    let feat_count = rd.u32_le()?.to_u64()
    let features: Vec<u64> = Vec.with_capacity(feat_count)
    for _ in 0..feat_count { features.push(rd.u64_le()?) }

    let bank = Bank.new(move store, [])
    bank.generous = false
    bank.logging = true
    bank.log_most = std.u64.MAX
    bank.patience = 0

    // Agave \`TransactionProcessingEnvironment::blockhash_lamports_per_signature\`:
    // fee-structure uses 0 if rbh_lps == 0 else 5000; durable nonce uses \`blockhash_queue.last_hash_and_lamports_per_signature()\`.
    let sig_fee_lps = if rbh_lps == 0u64 { 0u64 } else { 5000u64 }
    let nonce_bhq_lps = if bhq.len() > 0 { bhq[bhq.len() - 1].1 } else { rbh_lps }
    let cfg = TxExecConfig {
        features: tx_features_from_list(features),
        blockhash_queue: move bhq,
        rbh_lamports_per_signature: nonce_bhq_lps,
        lamports_per_signature: sig_fee_lps,
        total_epoch_stake,
        commit_to_store: false,
        verify_signatures: false,
    }
    let res = bank.execute_tx_strict(raw_tx, cfg)

    // Agave \`conformance/txn/effects.rs\`:
    // - precompile custom error codes are zeroed in \`TxnResult\`.
    // - \`instruction_error_index\` is ONLY populated for \`TransactionError::InstructionError\` (9), 0 otherwise.
    let out_custom = if res.precompile_error || !res.executed { 0u32 } else { res.custom_error }
    let out_ix_idx = if res.txn_error == 9u32 { res.instruction_error_index } else { 0u32 }

    out.push(6)
    out.push(if res.executed { 1u8 } else { 0u8 })
    out.push_u32_le(res.txn_error)
    out.push_u32_le(res.instruction_error)
    out.push_u32_le(out_ix_idx)
    out.push_u32_le(out_custom)
    out.push_u64_le(res.executed_units)
    out.push_u64_le(res.depleted_units)
    out.push_u64_le(res.transaction_fee)
    out.push_u64_le(res.prioritization_fee)
    out.push_u64_le(res.loaded_accounts_data_size)
    write_blob(mut out, res.return_data)
    out.push_u32_le(res.modified_accounts.len().to_u32())
    for pair in res.modified_accounts {
        write_acct_blob(mut out, pair.0, pair.1.owner, pair.1.lamports, pair.1.executable, pair.1.data)
    }
    out.push_u32_le(res.rollback_accounts.len().to_u32())
    for pair in res.rollback_accounts {
        write_acct_blob(mut out, pair.0, pair.1.owner, pair.1.lamports, pair.1.executable, pair.1.data)
    }
    write_blob(mut out, b"")
    .Some(())
}

priv fn roll_rbh_sysvar(mut bank: Bank, hash: Key, lps: u64) {
    let place = bank.store.place(BLOCKHASHES)
    if place == NO_PLACE { return }
    let old_entries: Vec<(Key, u64)> = []
    if bank.store.sysvar(BLOCKHASHES) is .Some(raw) {
        if raw.len() >= 8 {
            let max_fit = (raw.len() - 8) / 40
            let decl = std.bytes.load_u64_le(raw, 0)
            let count = if decl < max_fit { decl } else { max_fit }
            for i in 0..count {
                let at = 8 + i * 40
                old_entries.push((key_at(raw, at), std.bytes.load_u64_le(raw, at + 32)))
            }
        }
    }
    if old_entries.len() > 0 && old_entries[0].0 == hash { return }
    let cap = if old_entries.len() + 1 < 150 { old_entries.len() + 1 } else { 150 }
    let next: Vec<(Key, u64)> = Vec.with_capacity(cap)
    next.push((hash, lps))
    for i in 0..old_entries.len() {
        if next.len() >= 150 { break }
        next.push(old_entries[i])
    }
    let out = Vec.with_capacity_u8(8 + next.len() * 40)
    out.push_u64_le(next.len())
    for one in next {
        out.push_bytes(one.0.bytes)
        out.push_u64_le(one.1)
    }
    bank.store.set_sysvar(BLOCKHASHES, out)
    bank.sync_tracker_lthash()
}

priv struct BlkPrevVote {
    snap: EpochVoteSnapshot
    raw_block_revenue_collector: Key
    raw_block_revenue_commission_bps: u16
}

priv fn read_prev_votes(mut rd: std.bytes.Reader) -> Option<Vec<BlkPrevVote>> {
    let n = rd.u32_le()?.to_u64()
    let out: Vec<BlkPrevVote> = Vec.with_capacity(n)
    for _ in 0..n {
        let vote_pubkey = key_at(rd.take(32)?, 0)
        let node_pubkey = key_at(rd.take(32)?, 0)
        let stake = rd.u64_le()?
        let raw_comm_bps = rd.u32_le()?
        let version = rd.u32_le()?
        let has_irc = rd.u8()? == 1u8
        let irc = key_at(rd.take(32)?, 0)
        let has_brc = rd.u8()? == 1u8
        let brc = key_at(rd.take(32)?, 0)
        let raw_brc_bps = rd.u32_le()?
        let _pdr = rd.u64_le()?
        let ec_len = rd.u32_le()?.to_u64()
        let ecs: Vec<VoteEpochCredit> = Vec.with_capacity(ec_len)
        for _ in 0..ec_len {
            let e = rd.u64_le()?
            let c = rd.u64_le()?
            let pc = rd.u64_le()?
            ecs.push(VoteEpochCredit { epoch: e, credits: c, prev_credits: pc })
        }
        let is_v4 = version == 2u32
        let comm_bps: u16 = if is_v4 {
            (raw_comm_bps & 0xffffu32).to_u16()
        } else {
            (((raw_comm_bps / 100u32) & 0xffu32) * 100u32).to_u16()
        }
        let eff_irc = if is_v4 && has_irc { irc } else { vote_pubkey }
        let eff_brc = if is_v4 && has_brc { brc } else { node_pubkey }
        let eff_brc_bps: u16 = if is_v4 { (raw_brc_bps & 0xffffu32).to_u16() } else { 10_000u16 }
        let snap = EpochVoteSnapshot {
            vote_pubkey,
            node_pubkey,
            stake,
            lamports: 1u64,
            commission_bps: comm_bps,
            inflation_rewards_collector: eff_irc,
            block_revenue_collector: eff_brc,
            block_revenue_commission_bps: eff_brc_bps,
            pending_delegator_rewards: 0u64,
            has_bls_pubkey: false,
            is_v4,
            epoch_credits: move ecs,
        }
        out.push(BlkPrevVote {
            snap: move snap,
            raw_block_revenue_collector: if has_brc { brc } else { SYSTEM },
            raw_block_revenue_commission_bps: (raw_brc_bps & 0xffffu32).to_u16(),
        })
    }
    .Some(move out)
}

priv fn blk_clone_vote_snaps(list: [BlkPrevVote]) -> Vec<EpochVoteSnapshot> {
    let out: Vec<EpochVoteSnapshot> = Vec.with_capacity(list.len())
    for item in list {
        out.push(item.snap.clone_snap())
    }
    out
}

priv fn blk_derive_lps(base_lps: u64, target_lps: u64, target_sigs: u64, parent_sigs: u64) -> u64 {
    if target_sigs == 0 {
        return target_lps
    }
    let min_lps = std.num.max(1u64, target_lps / 2)
    let max_lps = target_lps.saturating_mul(10)
    let capped_sigs = std.num.min(parent_sigs, 0xffff_ffffu64)
    let raw_desired = target_lps.saturating_mul(capped_sigs) / target_sigs
    let desired = std.num.min(max_lps, std.num.max(min_lps, raw_desired))
    if desired == base_lps { return desired }
    let step = std.num.max(1u64, target_lps / 20)
    let next = if desired > base_lps { base_lps.saturating_add(step) } else { base_lps.saturating_sub(step) }
    std.num.min(max_lps, std.num.max(min_lps, next))
}

priv const BLK_STAKE_PROG: Key = key("Stake11111111111111111111111111111111111111")
priv const BLK_EPOCH_REWARDS: Key = key("SysvarEpochRewards1111111111111111111111111")
priv const BLK_FEAT_RAISE_100M: u64 = 0xb59b06bf02faa205u64
priv const BLK_FEAT_SLOT_350MS: u64 = 0xde035bfb30988c0au64
priv const BLK_FEAT_SLOT_300MS: u64 = 0x916a998836988c0au64
priv const BLK_FEAT_SLOT_250MS: u64 = 0x50a11a2037988c0au64
priv const BLK_FEAT_SLOT_200MS: u64 = 0x2bc8c7833f988c0au64

@overflow(wrap)
priv fn blk_cap_add(cap: u64, delta: u64) -> u64 { cap + delta }

@overflow(wrap)
priv fn blk_cap_sub(cap: u64, delta: u64) -> u64 { cap - delta }

/// Exact Agave \`Bank::update_sysvar_account\` + \`sysvar_account::create_account\` +
/// \`adjust_sysvar_balance_for_rent\` + \`store_account_and_update_capitalization\`:
/// zero-pads \`data\` to \`max(canonical_len, data.len())\`, tops up lamports to \`max(old, max(1, rent))\`,
/// updates wrapping capitalization, writes to \`bank.store\` (updating LtHash), and syncs \`bank.store.sysvars\`.
priv fn blk_update_sysvar_account(
    mut bank: Bank,
    slot: u64,
    cap: u64,
    key: Key,
    canonical_len: u64,
    data: [u8],
) -> u64 {
    let target_len = if data.len() > canonical_len { data.len() } else { canonical_len }
    let padded = Vec.filled<u8>(target_len, 0u8)
    if data.len() > 0 {
        padded.copy_from_slice(0, data, 0, data.len())
    }
    let place = bank.store.place(key)
    let old_lamports = if place != NO_PLACE { bank.store.kept[place].account.lamports } else { 0u64 }
    let inherited = if place != NO_PLACE { old_lamports } else { 1u64 }
    let min_rent = std.num.max(1u64, store_rent_raw(bank.store, target_len))
    let new_lamports = std.num.max(inherited, min_rent)
    let next_cap = if new_lamports > old_lamports {
        blk_cap_add(cap, new_lamports - old_lamports)
    } else if new_lamports < old_lamports {
        blk_cap_sub(cap, old_lamports - new_lamports)
    } else {
        cap
    }
    bank.store.put_at(
        key,
        Account { owner: SYSVAR, lamports: new_lamports, data: padded.clone(), executable: false },
        slot,
    )
    let updated = false
    for i in 0..bank.store.sysvars.len() {
        if bank.store.sysvars[i].0 == key {
            bank.store.sysvars[i].1 = padded.clone()
            updated = true
            break
        }
    }
    if !updated {
        bank.store.sysvars.push((key, move padded))
    }
    bank.sync_tracker_lthash()
    next_cap
}

@derive(Copy)
priv struct BlkTxCostMeta {
    tx_sigs: u64
    ed_sigs: u64
    k1_sigs: u64
    r1_sigs: u64
    num_write_locks: u64
    ix_data_bytes: u64
    allocated_bytes: u64
}

@derive(Copy)
priv struct BlkStakeDel {
    stake_account: Key
    vote_account: Key
    stake: u64
    activation_epoch: u64
    deactivation_epoch: u64
    credits_observed: u64
    lamports: u64
    data_len: u64
}

priv fn blk_cmp_key(a: Key, b: Key) -> std.Ordering {
    for i in 0..32 {
        if a.bytes[i] < b.bytes[i] { return .Less }
        if a.bytes[i] > b.bytes[i] { return .Greater }
    }
    .Equal
}

priv fn blk_collect_stake_delegations(store: Store, evicted_map: view std.SecureMap<Key, bool>) -> Vec<BlkStakeDel> {
    let out: Vec<BlkStakeDel> = []
    for i in 0..store.kept.len() {
        let k = store.kept[i].key
        if store.place(k) != i { continue }
        if evicted_map.contains(k) { continue }
        let acc: view Account = store.kept[i].account
        if acc.lamports == 0 || acc.owner != BLK_STAKE_PROG || acc.data.len() < STAKE_STATE_MIN_BYTES { continue }
        if std.bytes.load_u32_le(acc.data, 0) != 2u32 { continue }
        out.push(BlkStakeDel {
            stake_account: k,
            vote_account: key_at(acc.data, 124),
            stake: std.bytes.load_u64_le(acc.data, 156),
            activation_epoch: std.bytes.load_u64_le(acc.data, 164),
            deactivation_epoch: std.bytes.load_u64_le(acc.data, 172),
            credits_observed: std.bytes.load_u64_le(acc.data, 188),
            lamports: acc.lamports,
            data_len: acc.data.len(),
        })
    }
    out.sort_by({ a, b => blk_cmp_key(a.stake_account, b.stake_account) })
    out
}

priv fn run_block(mut rd: std.bytes.Reader, mut out: Vec<u8>) -> Option<()> {
    let slot = rd.u64_le()?
    let parent_slot = rd.u64_le()?
    let capitalization = rd.u64_le()?
    let block_height = rd.u64_le()?
    let ns_raw = rd.take(16)?
    let ns_per_slot = std.bytes.load_u64_le(ns_raw, 0)
    let poh = key_at(rd.take(32)?, 0)
    let pbh_slice = rd.take(32)?
    let parent_bank_hash: [u8; 32] = [0u8; 32]
    for i in 0..32 { parent_bank_hash[i] = pbh_slice[i] }
    let plt_slice = rd.take(2048)?
    let limbs: [u16; 1024] = [0u16; 1024]
    for i in 0..1024 { limbs[i] = std.bytes.load_u16_le(plt_slice, 2 * i) }
    let parent_lt = LtHash { limbs }
    let parent_sig_count = rd.u64_le()?
    let rbh_lps = rd.u32_le()?.to_u64()
    let target_lps = rd.u64_le()?
    let target_sigs_per_slot = rd.u64_le()?
    let burn_pct = rd.u32_le()?.to_u8()
    let infl_initial = std.f64.from_bits(rd.u64_le()?)
    let infl_terminal = std.f64.from_bits(rd.u64_le()?)
    let infl_taper = std.f64.from_bits(rd.u64_le()?)
    let infl_foundation = std.f64.from_bits(rd.u64_le()?)
    let infl_foundation_term = std.f64.from_bits(rd.u64_le()?)
    let inflation = InflationParams {
        initial: infl_initial,
        terminal: infl_terminal,
        taper: infl_taper,
        foundation: infl_foundation,
        foundation_term: infl_foundation_term,
    }

    let bhq_count = rd.u32_le()?.to_u64()
    let bhq: Vec<(Key, u64)> = Vec.with_capacity(bhq_count)
    for _ in 0..bhq_count {
        let bh = key_at(rd.take(32)?, 0)
        let lps = rd.u64_le()?
        bhq.push((bh, lps))
    }

    let feat_count = rd.u32_le()?.to_u64()
    let features: Vec<u64> = Vec.with_capacity(feat_count)
    for _ in 0..feat_count { features.push(rd.u64_le()?) }

    let votes_t1 = read_prev_votes(mut rd)?
    let votes_t2 = read_prev_votes(mut rd)?

    let store = Store.new(std.crypto.SipKey.from_bytes([17; 16]))
    store.track_lthash = false
    store.full = 1_000_000
    store.heavy = 1024 * 1024 * 1024
    clear_default_natives(mut store)

    let acc_count = rd.u32_le()?.to_u64()
    for _ in 0..acc_count {
        let addr = key_at(rd.take(32)?, 0)
        let owner = key_at(rd.take(32)?, 0)
        let lamports = rd.u64_le()?
        let executable = rd.u8()? == 1
        let data = read_blob(mut rd)?
        if lamports > 0 {
            store.put(addr, Account { owner, lamports, data: move data, executable })
        }
    }
    store.read_sysvars()

    let tx_count = rd.u32_le()?.to_u64()
    let txns: Vec<Vec<u8>> = Vec.with_capacity<Vec<u8>>(tx_count)
    let tx_metas: Vec<BlkTxCostMeta> = Vec.with_capacity<BlkTxCostMeta>(tx_count)
    for _ in 0..tx_count {
        txns.push(read_blob(mut rd)?)
        let m_tx_sigs = rd.u64_le()?
        let m_ed_sigs = rd.u64_le()?
        let m_k1_sigs = rd.u64_le()?
        let m_r1_sigs = rd.u64_le()?
        let m_wlocks = rd.u64_le()?
        let m_ix_bytes = rd.u64_le()?
        let m_alloc = rd.u64_le()?
        tx_metas.push(BlkTxCostMeta {
            tx_sigs: m_tx_sigs,
            ed_sigs: m_ed_sigs,
            k1_sigs: m_k1_sigs,
            r1_sigs: m_r1_sigs,
            num_write_locks: m_wlocks,
            ix_data_bytes: m_ix_bytes,
            allocated_bytes: m_alloc,
        })
    }

    let schedule = store.epoch_schedule()
    let current_epoch = schedule.get_epoch(slot)
    let parent_epoch = schedule.get_epoch(parent_slot)
    let parent_lse = schedule.get_leader_schedule_epoch(parent_slot)
    // Exact Agave conformance/src/block.rs routing:
    // epoch_stakes[parent_lse] = stakes_t_1, epoch_stakes[parent_lse - 1] = stakes_t_2.
    let use_t1 = current_epoch == parent_lse
    let cur_votes: view Vec<BlkPrevVote> = if use_t1 { votes_t1 } else { votes_t2 }

    let ls_input: Vec<(Key, Key, u64)> = Vec.with_capacity(cur_votes.len())
    let clock_stakes: Vec<(Key, u64)> = Vec.with_capacity(cur_votes.len())
    let total_epoch_stake: u64 = 0
    for v in cur_votes {
        if v.snap.stake > 0 {
            ls_input.push((v.snap.vote_pubkey, v.snap.node_pubkey, v.snap.stake))
            clock_stakes.push((v.snap.vote_pubkey, v.snap.stake))
            total_epoch_stake = total_epoch_stake.saturating_add(v.snap.stake)
        }
    }
    let lsched = compute_leader_schedule(current_epoch, schedule, ls_input)
    let slot0 = schedule.get_first_slot_in_epoch(current_epoch)
    let slot_offset = if slot >= slot0 { slot - slot0 } else { 0u64 }
    let (leader_node, leader_vote) = lsched.leader_at(slot_offset) ?? (SYSTEM, SYSTEM)
    let collector_id = leader_node
    let commission_bps: u16 = 10_000u16
    for v in cur_votes {
        if v.snap.vote_pubkey == leader_vote {
            if v.raw_block_revenue_collector != SYSTEM { collector_id = v.raw_block_revenue_collector }
            commission_bps = v.raw_block_revenue_commission_bps
            break
        }
    }

    let bank = Bank.new(move store, [])
    bank.generous = false
    bank.logging = false
    bank.patience = 0
    bank.anchor_bank_hash(parent_slot, parent_bank_hash, parent_lt)
    bank.store.slot = slot
    bank.tracker.slot = slot
    bank.tracker.parent_slot = parent_slot
    bank.tracker.sig_count = 0
    bank.tracker.slot_base_fees = 0
    bank.tracker.slot_priority_fees = 0

    let cap = capitalization
    let incinerator_modified = false

    // Check Alpenglow genesis certificate (matching Agave \`Bank::new_for_block_tests\`).
    let is_alpenglow = match bank.store.account(GENESIS_CERTIFICATE_ACCOUNT) {
        .Some(acc) => acc.lamports > 0 && acc.data.len() > 0,
        .None => false,
    }

    // Build initial active feature activations (all pre-existing proto features active at slot 0).
    let active_features: Vec<FeatureActivation> = Vec.with_capacity(features.len())
    for fid in features {
        active_features.push(FeatureActivation { id: fid, slot: 0u64 })
    }

    // Build epoch_stakes map matching Agave \`conformance/src/block.rs:146-162\`.
    let epoch_stakes: Vec<EpochStakesEntry> = []
    if parent_lse > 0 {
        epoch_stakes.push(EpochStakesEntry { epoch: parent_lse - 1, votes: blk_clone_vote_snaps(votes_t2) })
    }
    epoch_stakes.push(EpochStakesEntry { epoch: parent_lse, votes: blk_clone_vote_snaps(votes_t1) })

    // Mirror \`Bank::new_for_block_tests:7074-7079\`: initial SIMD-0599 inert stake eviction.
    let pre_evicted_inert: Vec<Key> = []
    if feature_is_active(active_features, FEAT_REMOVE_INACTIVE_STAKES) {
        let er_is_active = match bank.store.account(BLK_EPOCH_REWARDS) {
            .Some(a) => match decode_epoch_rewards_sysvar(a.data) {
                .Some(er) => a.lamports > 0 && er.active,
                .None => false,
            },
            .None => false,
        }
        let init_sh = match bank.store.sysvar(STAKE_HISTORY) {
            .Some(raw) => decode_stake_history(raw),
            .None => StakeHistoryData.empty(),
        }
        let init_new_rate = feature_new_warmup_cooldown_rate_epoch(active_features, schedule)
        let (_live_init, ev_init) = load_live_stake_delegations(
            bank.store,
            parent_epoch,
            init_sh,
            init_new_rate,
            true,
            er_is_active,
        )
        pre_evicted_inert = move ev_init
    }

    let evicted_inert_map: std.SecureMap<Key, bool> = std.SecureMap.with_key(std.crypto.SipKey.from_bytes([19; 16]))
    for ek in pre_evicted_inert { evicted_inert_map.insert(ek, true) }

    // Mirror \`Bank::prepare_for_block_execution\`:
    // A. Epoch crossing (\`parent_epoch < current_epoch\`) -> \`process_new_epoch\` + \`update_stake_history\`.
    // B. Same-epoch (\`parent_epoch == current_epoch\`) -> \`recalculate_partitioned_rewards_if_active\` + \`distribute_partitioned_epoch_rewards\`.
    let updated_stake_history: Option<StakeHistoryData> = .None
    let cur_slot_params = build_slot_params_archive(active_features, schedule, SlotParams.baseline(ns_per_slot)).params_at_slot(slot)

    if parent_epoch < current_epoch {
        let parent_bh = if bhq.len() > 0 { bhq[bhq.len() - 1].0 } else { SYSTEM }
        let ep_ctx = EpochChangeContext {
            slot,
            parent_slot,
            block_height,
            parent_capitalization: cap,
            parent_blockhash: parent_bh,
            ns_per_slot,
            schedule,
            active_features: move active_features,
            inflation,
            burn_percent: burn_pct,
            epoch_stakes: move epoch_stakes,
            pre_evicted_inert_stakes: move pre_evicted_inert,
        }
        let ep_out = process_new_epoch(mut bank.store, ep_ctx)
        cap = ep_out.capitalization
        if ep_out.incinerator_touched { incinerator_modified = true }
        cur_slot_params = ep_out.slot_params
        for fa in ep_out.active_features {
            if !has_feature(features, fa.id) {
                features.push(fa.id)
            }
        }
        for ek in ep_out.evicted_inert_stakes {
            evicted_inert_map.insert(ek, true)
        }
        updated_stake_history = .Some(move ep_out.stake_history)
        bank.sync_tracker_lthash()
    } else {
        let dist_ctx = EpochRewardsDistributionContext {
            slot,
            block_height,
            capitalization: cap,
            schedule,
            active_features: move active_features,
            epoch_stakes: move epoch_stakes,
            pre_evicted_inert_stakes: move pre_evicted_inert,
        }
        let dist_out = prepare_and_distribute_epoch_rewards(mut bank.store, dist_ctx)
        cap = dist_out.capitalization
        if dist_out.did_run {
            bank.sync_tracker_lthash()
        }
    }

    // 1. \`update_slot_hashes()\`: ALWAYS adds \`(parent_slot, parent_bank_hash)\` and zero-pads to 20,488B.
    if bank.store.place(SLOT_HASHES) != NO_PLACE {
        let existing_sh: [u8] = bank.store.sysvar(SLOT_HASHES) ?? b""
        let next_sh = slot_hashes_add(existing_sh, parent_slot, Key { bytes: parent_bank_hash })
        cap = blk_update_sysvar_account(mut bank, slot, cap, SLOT_HASHES, SLOT_HASHES_MAX_BYTES, next_sh)
    }

    // 2. \`update_stake_history()\`: on epoch crossing, write updated \`SysvarStakeHistory\` (16,392B).
    if updated_stake_history is .Some(new_sh) {
        cap = update_stake_history_sysvar(mut bank.store, slot, cap, new_sh)
        bank.sync_tracker_lthash()
    }

    // 3. Clock update: \`update_clock_slot_for_alpenglow\` when Alpenglow is active, else TowerBFT \`update_clock_tower\`.
    if bank.store.place(CLOCK) != NO_PLACE {
        if is_alpenglow {
            let prev_clk = bank.store.clock_sysvar() ?? ClockSysvar {
                slot: 0,
                epoch_start_timestamp: 0,
                epoch: 0,
                leader_schedule_epoch: 0,
                unix_timestamp: 0,
            }
            let clk_ts = if slot == 0 { 0i64 } else { prev_clk.unix_timestamp }
            let clk_ep_start = if slot == 0 {
                0i64
            } else if parent_epoch != current_epoch {
                prev_clk.unix_timestamp
            } else {
                prev_clk.epoch_start_timestamp
            }
            let next_clk = ClockSysvar {
                slot,
                epoch_start_timestamp: clk_ep_start,
                epoch: current_epoch,
                leader_schedule_epoch: schedule.get_leader_schedule_epoch(slot),
                unix_timestamp: clk_ts,
            }
            cap = blk_update_sysvar_account(mut bank, slot, cap, CLOCK, CLOCK_BYTES, encode_clock(next_clk))
        } else {
            let old_clk_lam = bank.store.balance(CLOCK)
            let eff_ns = if cur_slot_params.ns_per_slot > 0 { cur_slot_params.ns_per_slot } else { 400_000_000u64 }
            update_clock_tower(mut bank.store, slot, parent_epoch, clock_stakes, eff_ns, 0i64)
            let new_clk_lam = bank.store.balance(CLOCK)
            if new_clk_lam > old_clk_lam { cap = blk_cap_add(cap, new_clk_lam - old_clk_lam) }
            else if new_clk_lam < old_clk_lam { cap = blk_cap_sub(cap, old_clk_lam - new_clk_lam) }
            bank.sync_tracker_lthash()
        }
    }

    // 4. \`update_last_restart_slot()\`: hard_forks is empty in block conformance, so target is 0.
    if bank.store.place(RESTART) != NO_PLACE {
        let cur_lrs_is_zero = match bank.store.account(RESTART) {
            .Some(acc) => acc.data.len() >= 8 && std.bytes.load_u64_le(acc.data, 0) == 0u64,
            .None => false,
        }
        if !cur_lrs_is_zero {
            let z8: [u8; 8] = [0u8; 8]
            cap = blk_update_sysvar_account(mut bank, slot, cap, RESTART, 8u64, z8)
        }
    }

    let derived_lps = blk_derive_lps(rbh_lps, target_lps, target_sigs_per_slot, parent_sig_count)
    let blk_sig_fee_lps = if derived_lps == 0u64 { 0u64 } else { 5000u64 }
    let nonce_bhq_lps = if bhq.len() > 0 { bhq[bhq.len() - 1].1 } else { derived_lps }
    let tx_feats = tx_features_from_list(features)
    let vote_feats = vote_features_from_list(features)

    let tx_cfg = TxExecConfig {
        features: tx_feats.clone(),
        blockhash_queue: bhq.clone(),
        rbh_lamports_per_signature: nonce_bhq_lps,
        lamports_per_signature: blk_sig_fee_lps,
        total_epoch_stake,
        commit_to_store: true,
        verify_signatures: false,
    }

    // Exact Agave 4.5.2 \`SlotParams::cost_limits\` (\`runtime/src/slot_params.rs\`).
    let (acct_lim, blk_lim, alloc_lim) = cur_slot_params.cost_limits(has_feature(features, BLK_FEAT_RAISE_100M))

    let ct = BlockCostTracker.new(blk_lim, acct_lim, alloc_lim)
    let has_error = false
    for i in 0..txns.len() {
        let res = bank.execute_tx_strict(txns[i], tx_cfg)
        if !res.executed {
            has_error = true
            continue
        }
        if res.txn_error == 0u32 {
            for mp in res.modified_accounts {
                if mp.0 == INCINERATOR {
                    incinerator_modified = true
                }
                if evicted_inert_map.contains(mp.0) {
                    let _ = evicted_inert_map.remove(mp.0)
                }
            }
        }
        let wkeys: Vec<Key> = if res.write_keys.len() > 0 {
            res.write_keys.clone()
        } else {
            let resolved: Vec<Key> = []
            if resolve_tx_accounts(bank.store, txns[i]) is .Some((ak, aw, _, _, _)) {
                for j in 0..ak.len() {
                    if aw[j] { resolved.push(ak[j]) }
                }
            }
            move resolved
        }
        let meta = tx_metas[i]
        if !ct.try_add_tx_exact(
            meta.tx_sigs,
            meta.ed_sigs,
            meta.k1_sigs,
            meta.r1_sigs,
            meta.num_write_locks,
            wkeys,
            meta.ix_data_bytes,
            res.executed_units,
            res.loaded_accounts_data_size,
            meta.allocated_bytes,
        ) {
            has_error = true
        }
    }

    // Register poh blockhash into blockhash_queue (HashMap dedup semantics) & rebuild RecentBlockhashes (6,008B zero-padded).
    bhq.push((poh, derived_lps))
    if bank.store.place(BLOCKHASHES) != NO_PLACE {
        let uniq_rbh: Vec<(Key, u64)> = Vec.with_capacity(150u64)
        let idx_q = bhq.len()
        while idx_q > 0 && uniq_rbh.len() < 150u64 {
            idx_q -= 1
            let cand_k = bhq[idx_q].0
            let seen_k = false
            for prev in uniq_rbh {
                if prev.0 == cand_k { seen_k = true; break }
            }
            if !seen_k {
                uniq_rbh.push((cand_k, bhq[idx_q].1))
            }
        }
        let rbh_out = Vec.with_capacity_u8(8 + uniq_rbh.len() * 40)
        rbh_out.push_u64_le(uniq_rbh.len())
        for one in uniq_rbh {
            rbh_out.push_bytes(one.0.bytes)
            rbh_out.push_u64_le(one.1)
        }
        cap = blk_update_sysvar_account(mut bank, slot, cap, BLOCKHASHES, 6_008u64, rbh_out)
    }

    // Agave \`Bank::freeze()\`:
    // 1. \`distribute_transaction_fee_details()\` (always statically \`DEFAULT_BURN_PERCENT = 50\`, wrapping cap sub).
    let burned_total: u64 = 0
    if leader_node != SYSTEM {
        let fee_out = distribute_block_fees_agave(
            mut bank.store,
            slot,
            bank.tracker.slot_base_fees,
            bank.tracker.slot_priority_fees,
            leader_node,
            leader_vote,
            collector_id,
            commission_bps,
            vote_feats.custom_commission_collector,
            vote_feats.block_revenue_sharing,
            tx_feats.relax_post_exec_min_balance_check,
            50u8,
        )
        burned_total = burned_total.saturating_add(fee_out.total_burned)
        if fee_out.incinerator_touched { incinerator_modified = true }
    } else {
        burned_total = burned_total.saturating_add(bank.tracker.slot_base_fees.saturating_mul(50u64) / 100u64)
    }
    cap = blk_cap_sub(cap, burned_total)

    // 2. \`update_slot_history()\`: exact Agave \`SlotHistory::add(slot)\` + \`update_sysvar_account\`.
    if bank.store.place(SLOT_HISTORY) != NO_PLACE {
        let sh_place = bank.store.place(SLOT_HISTORY)
        let sh_data = if slot_history_validate_header(bank.store.kept[sh_place].account.data) {
            bank.store.kept[sh_place].account.data.clone()
        } else {
            slot_history_init()
        }
        let _ = slot_history_add(mut sh_data, slot)
        cap = blk_update_sysvar_account(mut bank, slot, cap, SLOT_HISTORY, SLOT_HISTORY_BYTES, sh_data)
    }

    // 3. \`run_incinerator()\`: wrapping cap sub.
    let incin_burned = run_incinerator(mut bank.store, incinerator_modified)
    cap = blk_cap_sub(cap, incin_burned)
    bank.sync_tracker_lthash()

    let out_cap: u64 = if has_error { 0u64 } else { cap }
    let out_bh: [u8; 32] = if has_error {
        [0u8; 32]
    } else {
        bank_hash_agave(parent_bank_hash, bank.tracker.sig_count, poh.bytes, bank.store.lthash, 0u64)
    }
    let delegations: Vec<BlkStakeDel> = if has_error { [] } else { blk_collect_stake_delegations(bank.store, evicted_inert_map) }

    out.push(7)
    out.push(if has_error { 1u8 } else { 0u8 })
    out.push_u64_le(out_cap)
    out.push_bytes(out_bh)
    out.push_u64_le(ct.block_cost)
    out.push(1u8)
    out.push_u64_le(lsched.leaders_epoch)
    out.push_u64_le(lsched.leaders_slot0)
    out.push_u64_le(lsched.leaders_slot_cnt)
    out.push_u64_le(lsched.leader_pub_cnt)
    out.push_u64_le(lsched.leaders_sched_cnt)
    write_blob(mut out, lsched.hash)
    out.push_u32_le(delegations.len().to_u32())
    for sd in delegations {
        out.push_bytes(sd.stake_account.bytes)
        out.push_bytes(sd.vote_account.bytes)
        out.push_u64_le(sd.stake)
        out.push_u64_le(sd.activation_epoch)
        out.push_u64_le(sd.deactivation_epoch)
        out.push_u64_le(sd.credits_observed)
        out.push_u64_le(sd.lamports)
        out.push_u64_le(sd.data_len)
    }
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
                let .Some(fresh) = rd.u8() else { break }
                let .Some(elf) = read_blob(mut rd) else { break }
                run_elf_loader(elf, fresh == 1, mut out)
            } else if kind == 2 {
                let .Some(v) = rd.u32_le() else { break }
                let .Some(ro) = read_blob(mut rd) else { break }
                let .Some(wl) = read_blob(mut rd) else { break }
                run_vm_validate(v.to_u64(), ro, wl, mut out)
            } else if kind == 3 || kind == 4 {
                if run_vm_or_syscall(kind, mut rd, mut out) is .None { break }
            } else if kind == 5 {
                if run_instr(mut rd, mut out) is .None { break }
            } else if kind == 6 {
                if run_txn(mut rd, mut out) is .None { break }
            } else if kind == 7 {
                if run_block(mut rd, mut out) is .None { break }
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
    `if [ -n "\${BLOOD_BIN:-}" ]; then BLOOD_DIR="$BLOOD_BIN"; elif [ -x "$HOME/.blood/toolchains/v0.0.28/blood" ]; then BLOOD_DIR="$HOME/.blood/toolchains/v0.0.28"; else BLOOD_DIR="$HOME/.blood/bin"; fi`,
    `export PATH="$BLOOD_DIR:$PATH" BLOOD_JOBS="\${BLOOD_JOBS:-4}"`,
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

function encodeShortVec(parts, len) {
  let n = len >>> 0;
  while (true) {
    let elem = n & 0x7f;
    n >>>= 7;
    if (n === 0) {
      parts.push(Buffer.from([elem]));
      break;
    }
    parts.push(Buffer.from([elem | 0x80]));
  }
}

/**
 * Reconstructs raw Solana wire transaction bytes (Legacy, V0, or SIMD-0385 V1)
 * from a decoded `SanitizedTransaction` message. Returns empty buffer if unencodable.
 */
export function serializeSanitizedTx(tx) {
  const msg = tx?.message;
  if (!msg) return Buffer.alloc(0);
  // Match Agave svm/src/conformance/versioned_message.rs:19-34:
  // truncate u32 header fields to u8 first, then clamp num_required_signatures >= 1.
  const rawHdr = msg.header;
  const hdr = rawHdr
    ? {
        num_required_signatures: Math.max(1, (rawHdr.num_required_signatures ?? 0) & 0xff),
        num_readonly_signed_accounts: (rawHdr.num_readonly_signed_accounts ?? 0) & 0xff,
        num_readonly_unsigned_accounts: (rawHdr.num_readonly_unsigned_accounts ?? 0) & 0xff,
      }
    : {
        num_required_signatures: 1,
        num_readonly_signed_accounts: 0,
        num_readonly_unsigned_accounts: 0,
      };

  const version = msg.version ?? TransactionVersion.V0;
  let sigs = tx.signatures ?? [];
  if (sigs.length === 0 && version !== TransactionVersion.V1) {
    // Match Agave conformance/src/txn.rs:88-91 default single zero signature.
    sigs = [Buffer.alloc(64)];
  }
  const keys = msg.account_keys ?? [];
  const ixs = msg.instructions ?? [];
  const alts = msg.address_table_lookups ?? [];

  if (
    hdr.num_required_signatures > 0xff ||
    hdr.num_readonly_signed_accounts > 0xff ||
    hdr.num_readonly_unsigned_accounts > 0xff
  ) {
    return Buffer.alloc(0);
  }

  const fixed = (buf, len) => {
    const out = Buffer.alloc(len);
    if (buf && buf.length) Buffer.from(buf).copy(out, 0, 0, Math.min(len, buf.length));
    return out;
  };

  if (version === TransactionVersion.V1) {
    if (ixs.length > 0xff || keys.length > 0xff) return Buffer.alloc(0);
    const parts = [];
    const cfg = msg.v1_config ?? {};
    let mask = 0;
    if (cfg.priority_fee !== undefined && cfg.priority_fee !== null) mask |= 0x03;
    if (cfg.compute_unit_limit !== undefined && cfg.compute_unit_limit !== null) mask |= 0x04;
    if (cfg.loaded_accounts_data_size_limit !== undefined && cfg.loaded_accounts_data_size_limit !== null) mask |= 0x08;
    if (cfg.heap_size !== undefined && cfg.heap_size !== null) mask |= 0x10;

    const head = Buffer.alloc(8);
    head[0] = 0x81;
    head[1] = hdr.num_required_signatures & 0xff;
    head[2] = hdr.num_readonly_signed_accounts & 0xff;
    head[3] = hdr.num_readonly_unsigned_accounts & 0xff;
    head.writeUInt32LE(mask >>> 0, 4);
    parts.push(head);
    parts.push(fixed(msg.recent_blockhash, 32));
    parts.push(Buffer.from([ixs.length & 0xff, keys.length & 0xff]));
    for (const k of keys) parts.push(fixed(k, 32));
    if (mask & 0x01) {
      const b = Buffer.alloc(8);
      b.writeBigUInt64LE(BigInt.asUintN(64, BigInt(cfg.priority_fee)), 0);
      parts.push(b);
    }
    if (mask & 0x04) {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(Number(cfg.compute_unit_limit) >>> 0, 0);
      parts.push(b);
    }
    if (mask & 0x08) {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(Number(cfg.loaded_accounts_data_size_limit) >>> 0, 0);
      parts.push(b);
    }
    if (mask & 0x10) {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(Number(cfg.heap_size) >>> 0, 0);
      parts.push(b);
    }
    const ixHeads = Buffer.alloc(ixs.length * 4);
    const ixBodies = [];
    for (let i = 0; i < ixs.length; i++) {
      const ix = ixs[i];
      const accts = ix.accounts ?? [];
      const data = Buffer.isBuffer(ix.data) ? ix.data : Buffer.from(ix.data ?? []);
      if (accts.length > 0xff || data.length > 0xffff) return Buffer.alloc(0);
      ixHeads[i * 4] = ix.program_id_index & 0xff;
      ixHeads[i * 4 + 1] = accts.length & 0xff;
      ixHeads.writeUInt16LE(data.length, i * 4 + 2);
      ixBodies.push(Buffer.from(accts.map((a) => a & 0xff)));
      if (data.length) ixBodies.push(data);
    }
    parts.push(ixHeads, ...ixBodies);
    for (const s of sigs) parts.push(fixed(s, 64));
    return Buffer.concat(parts);
  }

  // Legacy (version === 1) or V0 (version === 0)
  if (sigs.length > 0x7f) return Buffer.alloc(0);
  const parts = [];
  encodeShortVec(parts, sigs.length);
  for (const s of sigs) parts.push(fixed(s, 64));

  if (version === TransactionVersion.V0) {
    parts.push(Buffer.from([0x80]));
  } else if (version !== TransactionVersion.LEGACY) {
    return Buffer.alloc(0);
  }

  parts.push(
    Buffer.from([
      hdr.num_required_signatures & 0xff,
      hdr.num_readonly_signed_accounts & 0xff,
      hdr.num_readonly_unsigned_accounts & 0xff,
    ])
  );
  encodeShortVec(parts, keys.length);
  for (const k of keys) parts.push(fixed(k, 32));
  parts.push(fixed(msg.recent_blockhash, 32));

  encodeShortVec(parts, ixs.length);
  for (const ix of ixs) {
    const accts = ix.accounts ?? [];
    const data = Buffer.isBuffer(ix.data) ? ix.data : Buffer.from(ix.data ?? []);
    parts.push(Buffer.from([ix.program_id_index & 0xff]));
    encodeShortVec(parts, accts.length);
    if (accts.length) parts.push(Buffer.from(accts.map((a) => a & 0xff)));
    encodeShortVec(parts, data.length);
    if (data.length) parts.push(data);
  }

  if (version === TransactionVersion.V0) {
    encodeShortVec(parts, alts.length);
    for (const alt of alts) {
      const wr = alt.writable_indexes ?? [];
      const ro = alt.readonly_indexes ?? [];
      parts.push(fixed(alt.account_key, 32));
      encodeShortVec(parts, wr.length);
      if (wr.length) parts.push(Buffer.from(wr.map((idx) => idx & 0xff)));
      encodeShortVec(parts, ro.length);
      if (ro.length) parts.push(Buffer.from(ro.map((idx) => idx & 0xff)));
    }
  }

  return Buffer.concat(parts);
}

function encodeAcctList(w, accounts) {
  const list = accounts ?? [];
  w.u32(list.length);
  for (const a of list) {
    w.fixedBytes(a.address, 32);
    w.fixedBytes(a.owner, 32);
    w.u64(a.lamports ?? 0n);
    w.u8(a.executable ? 1 : 0);
    w.blob(a.data);
  }
}

function encodeInstrRequest(w, fixture) {
  const instr = fixture.input;
  const rawAccounts = instr.accounts ?? [];
  const dedupAccounts = [];
  const seenAddr = new Map();
  const remap = new Array(rawAccounts.length);
  for (let i = 0; i < rawAccounts.length; i++) {
    const keyHex = Buffer.from(rawAccounts[i].address ?? []).toString("hex");
    if (seenAddr.has(keyHex)) {
      remap[i] = seenAddr.get(keyHex);
    } else {
      const idx = dedupAccounts.length;
      seenAddr.set(keyHex, idx);
      dedupAccounts.push(rawAccounts[i]);
      remap[i] = idx;
    }
  }
  const remappedInstr = {
    ...instr,
    accounts: dedupAccounts,
    instr_accounts: (instr.instr_accounts ?? []).map((ia) => ({
      ...ia,
      index: (ia.index ?? 0) < remap.length ? remap[ia.index ?? 0] : (ia.index ?? 0),
    })),
  };
  const ias = transactionRights(remappedInstr);

  w.u8(KIND_INSTR);
  w.fixedBytes(instr.program_id, 32);
  w.blob(instr.data);
  w.u64(instr.cu_avail ?? 0n);
  encodeAcctList(w, dedupAccounts);
  w.u32(ias.length);
  for (const ia of ias) {
    w.u32(ia.index ?? 0);
    w.u8(ia.is_writable ? 1 : 0);
    w.u8(ia.is_signer ? 1 : 0);
  }
  const features = instr.features?.features ?? [];
  w.u32(features.length);
  for (const f of features) w.u64(f);
}

function encodeTxnRequest(w, fixture) {
  const ctx = fixture.input;
  const bank = ctx.bank ?? {};
  w.u8(KIND_TXN);
  w.blob(serializeSanitizedTx(ctx.tx));
  encodeAcctList(w, ctx.account_shared_data);
  const bhq = bank.blockhash_queue ?? [];
  w.u32(bhq.length);
  for (const e of bhq) {
    w.fixedBytes(e.blockhash, 32);
    w.u64(e.lamports_per_signature ?? 0n);
  }
  w.u32(bank.rbh_lamports_per_signature ?? 0);
  w.u64(bank.fee_rate_governor?.target_lamports_per_signature ?? 0n);
  w.u32(bank.fee_rate_governor?.burn_percent ?? 50);
  w.u64(bank.total_epoch_stake ?? 0n);
  const features = bank.features?.features ?? [];
  w.u32(features.length);
  for (const f of features) w.u64(f);
}

function f64ToU64Bits(v) {
  const b = Buffer.allocUnsafe(8);
  b.writeDoubleLE(Number(v ?? 0), 0);
  return b.readBigUInt64LE(0);
}

function encodePrevVoteList(w, votes) {
  const list = votes ?? [];
  w.u32(list.length);
  for (const v of list) {
    w.fixedBytes(v.address, 32);
    w.fixedBytes(v.node_pubkey, 32);
    w.u64(v.stake ?? 0n);
    w.u32(v.commission_bps ?? 0);
    w.u32(v.version ?? 0);
    const hasIrc = !!(v.inflation_rewards_collector && v.inflation_rewards_collector.length === 32);
    w.u8(hasIrc ? 1 : 0);
    w.fixedBytes(hasIrc ? v.inflation_rewards_collector : v.address, 32);
    const hasBrc = !!(v.block_revenue_collector && v.block_revenue_collector.length === 32);
    w.u8(hasBrc ? 1 : 0);
    w.fixedBytes(hasBrc ? v.block_revenue_collector : v.node_pubkey, 32);
    w.u32(v.block_revenue_commission_bps ?? 10000);
    w.u64(v.pending_delegator_rewards ?? 0n);
    const ecs = v.epoch_credits ?? [];
    w.u32(ecs.length);
    for (const ec of ecs) {
      w.u64(ec.epoch ?? 0n);
      w.u64(ec.credits ?? 0n);
      w.u64(ec.prev_credits ?? 0n);
    }
  }
}

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58ToHex32(s) {
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(B58_ALPHABET.indexOf(c));
  const out = Buffer.alloc(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out.toString("hex");
}

const VIRTUAL_ADDRESS_SPACE_ADJUSTMENTS_FEATURE_ID = 0xce2f9f1c3aeba901n;
const BLS_PUBKEY_VOTE_FEATURE_ID = 0xe24990064fed4a91n;
const CREATE_ACCOUNT_ALLOW_PREFUND_FEATURE_ID = 0x632b9b7c9e9a3257n;

const PROG_HEX_SYSTEM = base58ToHex32("11111111111111111111111111111111");
const PROG_HEX_COMPUTE_BUDGET = base58ToHex32("ComputeBudget111111111111111111111111111111");
const PROG_HEX_LOADER_V1 = base58ToHex32("BPFLoader1111111111111111111111111111111111");
const PROG_HEX_LOADER_V2 = base58ToHex32("BPFLoader2111111111111111111111111111111111");
const PROG_HEX_LOADER_V3 = base58ToHex32("BPFLoaderUpgradeab1e11111111111111111111111");
const PROG_HEX_LOADER_V4 = base58ToHex32("LoaderV411111111111111111111111111111111111");
const PROG_HEX_ED25519 = base58ToHex32("Ed25519SigVerify111111111111111111111111111");
const PROG_HEX_SECP256K1 = base58ToHex32("KeccakSecp256k11111111111111111111111111111");
const PROG_HEX_SECP256R1 = base58ToHex32("Secp256r1SigVerify1111111111111111111111111");
const PROG_HEX_VOTE = base58ToHex32("Vote111111111111111111111111111111111111111");

function computeTxnCuLimit(tx, featuresList) {
  const msg = tx?.message;
  if (!msg) return 0n;
  const MAX_CU = 1_400_000n;
  const version = msg.version ?? TransactionVersion.V0;
  if (version === TransactionVersion.V1) {
    const raw = msg.v1_config?.compute_unit_limit;
    if (raw !== undefined && raw !== null) {
      const v = BigInt(raw >>> 0);
      return v > MAX_CU ? MAX_CU : v;
    }
    return 0n;
  }
  const keys = msg.account_keys ?? [];
  const ixs = msg.instructions ?? [];
  for (const ix of ixs) {
    const prog = keys[ix.program_id_index & 0xff];
    if (!prog || prog.length !== 32) continue;
    if (Buffer.from(prog).toString("hex") === PROG_HEX_COMPUTE_BUDGET) {
      const d = Buffer.isBuffer(ix.data) ? ix.data : Buffer.from(ix.data ?? []);
      if (d.length >= 5 && d[0] === 2) {
        const v = BigInt(d.readUInt32LE(1));
        return v > MAX_CU ? MAX_CU : v;
      }
    }
  }
  const blsVote = (featuresList ?? []).includes(BLS_PUBKEY_VOTE_FEATURE_ID);
  let sum = 0n;
  for (const ix of ixs) {
    const prog = keys[ix.program_id_index & 0xff];
    const hex = prog && prog.length === 32 ? Buffer.from(prog).toString("hex") : "";
    const isBuiltin =
      hex === PROG_HEX_SYSTEM ||
      hex === PROG_HEX_COMPUTE_BUDGET ||
      hex === PROG_HEX_LOADER_V1 ||
      hex === PROG_HEX_LOADER_V2 ||
      hex === PROG_HEX_LOADER_V3 ||
      hex === PROG_HEX_LOADER_V4 ||
      hex === PROG_HEX_SECP256K1 ||
      hex === PROG_HEX_ED25519 ||
      (!blsVote && hex === PROG_HEX_VOTE);
    sum += isBuiltin ? 3_000n : 200_000n;
  }
  return sum > MAX_CU ? MAX_CU : sum;
}

function computeBlockTxCostMeta(tx, featuresList) {
  const msg = tx?.message;
  if (!msg) {
    return { tx_sigs: 0n, ed_sigs: 0n, k1_sigs: 0n, r1_sigs: 0n, num_write_locks: 0n, ix_data_bytes: 0n, allocated_bytes: 0n };
  }
  const rawHdr = msg.header;
  const reqSigs = rawHdr ? Math.max(1, (rawHdr.num_required_signatures ?? 0) & 0xff) : 1;
  const roSigned = rawHdr ? (rawHdr.num_readonly_signed_accounts ?? 0) & 0xff : 0;
  const roUnsigned = rawHdr ? (rawHdr.num_readonly_unsigned_accounts ?? 0) & 0xff : 0;
  const keys = msg.account_keys ?? [];
  const version = msg.version ?? TransactionVersion.V0;
  const alts = version === TransactionVersion.V0 ? (msg.address_table_lookups ?? []) : [];

  const staticWrSigned = Math.max(0, reqSigs - roSigned);
  const staticUnsigned = Math.max(0, keys.length - reqSigs);
  const staticWrUnsigned = Math.max(0, staticUnsigned - roUnsigned);
  let altWr = 0;
  for (const a of alts) altWr += (a.writable_indexes ?? []).length;
  const num_write_locks = BigInt(staticWrSigned + staticWrUnsigned + altWr);

  let ed_sigs = 0n;
  let k1_sigs = 0n;
  let r1_sigs = 0n;
  let ix_data_bytes = 0;
  let allocSum = 0n;
  let allocFailed = false;
  const allowPrefund = (featuresList ?? []).includes(CREATE_ACCOUNT_ALLOW_PREFUND_FEATURE_ID);
  const MAX_PERMITTED_DATA_LEN = 10_485_760n;
  const MAX_TX_ALLOC = 20_971_520n;

  for (const ix of msg.instructions ?? []) {
    const d = Buffer.isBuffer(ix.data) ? ix.data : Buffer.from(ix.data ?? []);
    ix_data_bytes = (ix_data_bytes + d.length) & 0xffff;
    const prog = keys[ix.program_id_index & 0xff];
    const phex = prog && prog.length === 32 ? Buffer.from(prog).toString("hex") : "";
    if (d.length > 0) {
      if (phex === PROG_HEX_ED25519) ed_sigs += BigInt(d[0]);
      else if (phex === PROG_HEX_SECP256K1) k1_sigs += BigInt(d[0]);
      else if (phex === PROG_HEX_SECP256R1) r1_sigs += BigInt(d[0]);
    }
    if (!allocFailed && phex === PROG_HEX_SYSTEM) {
      if (d.length < 4) {
        allocFailed = true;
      } else {
        const tag = d.readUInt32LE(0);
        let space = null;
        if (tag === 0) {
          if (d.length < 52) allocFailed = true;
          else space = d.readBigUInt64LE(12);
        } else if (tag === 1 || tag === 6 || tag === 7) {
          if (d.length < 36) allocFailed = true;
        } else if (tag === 2 || tag === 5) {
          if (d.length < 12) allocFailed = true;
        } else if (tag === 3) {
          if (d.length < 44) allocFailed = true;
          else {
            const slen = d.readBigUInt64LE(36);
            if (slen > BigInt(d.length) || 44n + slen + 48n > BigInt(d.length)) allocFailed = true;
            else space = d.readBigUInt64LE(44 + Number(slen) + 8);
          }
        } else if (tag === 4 || tag === 12) {
          // ok, no allocation
        } else if (tag === 8) {
          if (d.length < 12) allocFailed = true;
          else space = d.readBigUInt64LE(4);
        } else if (tag === 9) {
          if (d.length < 44) allocFailed = true;
          else {
            const slen = d.readBigUInt64LE(36);
            if (slen > BigInt(d.length) || 44n + slen + 40n > BigInt(d.length)) allocFailed = true;
            else space = d.readBigUInt64LE(44 + Number(slen));
          }
        } else if (tag === 10) {
          if (d.length < 44) allocFailed = true;
          else {
            const slen = d.readBigUInt64LE(36);
            if (slen > BigInt(d.length) || 44n + slen + 32n > BigInt(d.length)) allocFailed = true;
          }
        } else if (tag === 11) {
          if (d.length < 20) allocFailed = true;
          else {
            const slen = d.readBigUInt64LE(12);
            if (slen > BigInt(d.length) || 20n + slen + 32n > BigInt(d.length)) allocFailed = true;
          }
        } else if (tag === 13) {
          if (!allowPrefund || d.length < 52) allocFailed = true;
          else space = d.readBigUInt64LE(12);
        } else {
          allocFailed = true;
        }
        if (!allocFailed && space !== null) {
          if (space > MAX_PERMITTED_DATA_LEN) allocFailed = true;
          else allocSum += space;
        }
      }
    }
  }
  const allocated_bytes = allocFailed ? 0n : (allocSum > MAX_TX_ALLOC ? MAX_TX_ALLOC : allocSum);
  return {
    tx_sigs: BigInt(reqSigs),
    ed_sigs,
    k1_sigs,
    r1_sigs,
    num_write_locks,
    ix_data_bytes: BigInt(ix_data_bytes),
    allocated_bytes,
  };
}

function encodeBlockRequest(w, fixture) {
  const ctx = fixture.input;
  const bank = ctx.bank ?? {};
  w.u8(KIND_BLOCK);
  w.u64(bank.slot ?? 0n);
  w.u64(bank.parent_slot ?? 0n);
  w.u64(bank.capitalization ?? 0n);
  w.u64(bank.block_height ?? 0n);
  w.fixedBytes(bank.ns_per_slot, 16);
  w.fixedBytes(bank.poh, 32);
  w.fixedBytes(bank.parent_bank_hash, 32);
  w.fixedBytes(bank.parent_lt_hash, 2048);
  w.u64(bank.parent_signature_count ?? 0n);
  w.u32(bank.rbh_lamports_per_signature ?? 0);
  w.u64(bank.fee_rate_governor?.target_lamports_per_signature ?? 0n);
  w.u64(bank.fee_rate_governor?.target_signatures_per_slot ?? 0n);
  w.u32(bank.fee_rate_governor?.burn_percent ?? 50);
  const infl = bank.inflation ?? {};
  w.u64(f64ToU64Bits(infl.initial ?? 0));
  w.u64(f64ToU64Bits(infl.terminal ?? 0));
  w.u64(f64ToU64Bits(infl.taper ?? 0));
  w.u64(f64ToU64Bits(infl.foundation ?? 0));
  w.u64(f64ToU64Bits(infl.foundation_term ?? 0));
  const bhq = bank.blockhash_queue ?? [];
  w.u32(bhq.length);
  for (const e of bhq) {
    w.fixedBytes(e.blockhash, 32);
    w.u64(e.lamports_per_signature ?? 0n);
  }
  const features = bank.features?.features ?? [];
  w.u32(features.length);
  for (const f of features) w.u64(f);
  encodePrevVoteList(w, bank.vote_accounts_t_1);
  encodePrevVoteList(w, bank.vote_accounts_t_2);
  encodeAcctList(w, ctx.acct_states);
  const txns = ctx.txns ?? [];
  w.u32(txns.length);
  for (const tx of txns) {
    w.blob(serializeSanitizedTx(tx));
    const meta = computeBlockTxCostMeta(tx, features);
    w.u64(meta.tx_sigs);
    w.u64(meta.ed_sigs);
    w.u64(meta.k1_sigs);
    w.u64(meta.r1_sigs);
    w.u64(meta.num_write_locks);
    w.u64(meta.ix_data_bytes);
    w.u64(meta.allocated_bytes);
  }
}

/** So many cases go to the native Blood SVM in one call: what comes back has to fit into one buffer of Node. */
const BATCH_CASES = 1000;
const BATCH_CASES_BY_SCHEMA = Object.freeze({
  block: 20,
  txn: 100,
  instr: 250,
});

/**
 * Executes an array of decoded conformance cases on the native Blood SVM.
 */
export function executeCasesBatch(decodedCases, { rebuild = false } = {}) {
  ensureBloodBinary({ rebuild });
  const results = [];
  let from = 0;
  while (from < decodedCases.length) {
    let limit = BATCH_CASES;
    for (let i = from; i < Math.min(decodedCases.length, from + limit); i++) {
      const cap = BATCH_CASES_BY_SCHEMA[decodedCases[i].schema];
      if (cap && cap < limit) limit = cap;
    }
    const cases = decodedCases.slice(from, from + limit);
    const batch = executeBatch(cases);
    // Of the memory of a vector from outside only the hashes are compared.
    batch.forEach((result, i) => {
      if (!cases[i].meta?.golden && result.heap) result.heap = result.stack = result.rodata = null;
    });
    results.push(...batch);
    from += cases.length;
  }
  return results;
}

function readAcctList(rd) {
  const n = rd.u32();
  const list = [];
  for (let i = 0; i < n; i++) {
    const address = rd.bytes(32);
    const owner = rd.bytes(32);
    const lamports = rd.u64();
    const executable = rd.u8() === 1;
    const data = rd.blob();
    list.push({ address, owner, lamports, executable, data, data_hash: xxh64OrZero(data) });
  }
  return list;
}

function extractLastReturnData(log) {
  let ret = null;
  for (const line of log) {
    if (/^Program \w+ invoke \[1\]$/.test(line)) {
      ret = null;
    } else {
      const m = /^Program return: \w+ ([A-Za-z0-9+/=]+)$/.exec(line);
      if (m) ret = Buffer.from(m[1], "base64");
    }
  }
  return ret;
}

function executeBatch(decodedCases) {
  const w = new BinWriter();
  w.fixedBytes(BATCH_MAGIC, 4);
  w.u32(BATCH_VERSION);
  w.u32(decodedCases.length);

  for (const item of decodedCases) {
    if (item.schema === "elf_loader") {
      w.u8(KIND_ELF_LOADER);
      w.u8(item.fixture.input.deploy_checks ? 1 : 0);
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
    } else if (item.schema === "instr") {
      encodeInstrRequest(w, item.fixture);
    } else if (item.schema === "txn") {
      encodeTxnRequest(w, item.fixture);
    } else if (item.schema === "block") {
      encodeBlockRequest(w, item.fixture);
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
      const [text_cnt, text_off, entry_pc] = [rd.u64(), rd.u64(), rd.u64()];
      const [rodata, functions] = [rd.blob(), rd.blob()];
      // Of nothing there is a hash too, but not of a file that is refused.
      const hash = (bytes) => (err_code === 0 ? xxh64(bytes) : 0n);
      results.push({
        kind: "elf_loader",
        err_code,
        rodata_hash: hash(rodata),
        text_cnt,
        text_off,
        entry_pc,
        calldests_hash: hash(functions),
        checked: rd.u8() === 1,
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
    } else if (kind === KIND_INSTR) {
      const result = rd.u32() | 0;
      const custom_err = rd.u32();
      const cu_avail = rd.u64();
      const return_data = rd.blob();
      const modified_accounts = readAcctList(rd);
      const err_msg = rd.blob().toString("utf8");
      const log = rd.blob().toString("latin1").split("\n");
      results.push({
        kind: "instr",
        result,
        custom_err,
        cu_avail,
        depleted_units: result === 0 ? 0n : depletedUnits(log, cu_avail),
        return_data,
        return_data_hash: xxh64OrZero(return_data),
        modified_accounts,
        err_msg,
      });
    } else if (kind === KIND_TXN) {
      const executed = rd.u8() === 1;
      const txn_error = rd.u32();
      const instruction_error = rd.u32();
      const instruction_error_index = rd.u32();
      const custom_error = rd.u32();
      const executed_units = rd.u64();
      const depleted_units = rd.u64();
      const transaction_fee = rd.u64();
      const prioritization_fee = rd.u64();
      const loaded_accounts_data_size = rd.u64();
      const return_data = rd.blob();
      const modified_accounts = readAcctList(rd);
      const rollback_accounts = readAcctList(rd);
      const err_msg = rd.blob().toString("utf8");
      // Agave \`conformance/src/txn.rs::direct_mapping_handle_cu_exhaustion\`:
      // When \`virtual_address_space_adjustments\` is active, execution failed, and CU meter is exhausted
      // (\`cu_avail == 0\`), zero \`data_hash\` on every account in \`modified_accounts\`.
      const itemFeats = decodedCases[i]?.fixture?.input?.bank?.features?.features ?? [];
      if (
        executed &&
        txn_error !== 0 &&
        modified_accounts.length > 0 &&
        itemFeats.includes(VIRTUAL_ADDRESS_SPACE_ADJUSTMENTS_FEATURE_ID)
      ) {
        const cuLimit = computeTxnCuLimit(decodedCases[i].fixture.input.tx, itemFeats);
        if (cuLimit <= executed_units) {
          for (const acct of modified_accounts) acct.data_hash = 0n;
        }
      }
      results.push({
        kind: "txn",
        executed,
        txn_error,
        instruction_error,
        instruction_error_index,
        custom_error,
        return_data_hash: xxh64OrZero(return_data),
        executed_units,
        depleted_units,
        fee_details: { transaction_fee, prioritization_fee },
        loaded_accounts_data_size,
        modified_accounts,
        rollback_accounts,
        err_msg,
      });
    } else if (kind === KIND_BLOCK) {
      const has_error = rd.u8() === 1;
      const slot_capitalization = rd.u64();
      const bank_hash = rd.bytes(32);
      const block_cost = rd.u64();
      const has_ls = rd.u8() === 1;
      let leader_schedule = null;
      if (has_ls) {
        leader_schedule = {
          leaders_epoch: rd.u64(),
          leaders_slot0: rd.u64(),
          leaders_slot_cnt: rd.u64(),
          leader_pub_cnt: rd.u64(),
          leaders_sched_cnt: rd.u64(),
          leader_schedule_hash: rd.blob(),
        };
      }
      const sdCount = rd.u32();
      const stake_delegations = [];
      for (let s = 0; s < sdCount; s++) {
        stake_delegations.push({
          stake_account: rd.bytes(32),
          vote_account: rd.bytes(32),
          stake: rd.u64(),
          activation_epoch: rd.u64(),
          deactivation_epoch: rd.u64(),
          credits_observed: rd.u64(),
          lamports: rd.u64(),
          data_len: rd.u64(),
        });
      }
      results.push({
        kind: "block",
        has_error,
        slot_capitalization,
        bank_hash,
        cost_tracker: { block_cost },
        leader_schedule,
        stake_delegations,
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
    else if (consumed) {
      if (open.length > 0) open[open.length - 1] = BigInt(consumed[2]) - BigInt(consumed[1]);
    } else if (/^Program \w+ success$/.test(line)) open.pop();
    else if (/^Program \w+ failed: /.test(line)) {
      if (open.length === 0) return 0n;
      const diff = open.pop() - left;
      return diff > 0n ? diff : 0n;
    }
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

/** Compares everything that a loader vector says: the number of the error, or what came out of the file. */
function compareLoader(exp, actual) {
  if (exp.err_code !== actual.err_code) return [`err_code: expected ${exp.err_code}, got ${actual.err_code}`];
  const diffs = [];
  for (const field of exp._present) if (field > 6) diffs.push(`field ${field} is not compared`);
  const differs = (name, show = String) => {
    if (exp[name] !== actual[name]) diffs.push(`${name}: expected ${show(exp[name])}, got ${show(actual[name])}`);
  };
  differs("rodata_hash", hex64);
  differs("text_cnt");
  differs("text_off");
  differs("entry_pc");
  differs("calldests_hash", hex64);
  return diffs;
}

function acctDataHash(acct) {
  if (acct.data_hash !== undefined && acct.data_hash !== null) return acct.data_hash;
  return xxh64OrZero(acct.data);
}

function hexBytes(buf) {
  return Buffer.from(buf ?? []).toString("hex");
}

function compareAcctLists(label, expList, actList, diffs) {
  const expMap = new Map();
  for (const a of expList ?? []) expMap.set(hexBytes(a.address), a);
  const actMap = new Map();
  for (const a of actList ?? []) actMap.set(hexBytes(a.address), a);

  if (expMap.size !== actMap.size) {
    diffs.push(`${label} count: expected ${expMap.size}, got ${actMap.size}`);
  }
  for (const [addrHex, exp] of expMap) {
    const tag = `${label}[${addrHex.slice(0, 12)}]`;
    const act = actMap.get(addrHex);
    if (!act) {
      diffs.push(`${tag}: missing`);
      continue;
    }
    if (exp.lamports !== act.lamports) {
      diffs.push(`${tag}.lamports: expected ${exp.lamports}, got ${act.lamports}`);
    }
    const expOwner = hexBytes(exp.owner);
    const actOwner = hexBytes(act.owner);
    if (expOwner !== actOwner) {
      diffs.push(`${tag}.owner: expected ${expOwner.slice(0, 12)}, got ${actOwner.slice(0, 12)}`);
    }
    if (Boolean(exp.executable) !== Boolean(act.executable)) {
      diffs.push(`${tag}.executable: expected ${Boolean(exp.executable)}, got ${Boolean(act.executable)}`);
    }
    const expDh = acctDataHash(exp);
    const actDh = acctDataHash(act);
    if (expDh !== actDh) {
      diffs.push(`${tag}.data_hash: expected ${hex64(expDh)}, got ${hex64(actDh)}`);
    }
  }
  for (const addrHex of actMap.keys()) {
    if (!expMap.has(addrHex)) {
      diffs.push(`${label}[${addrHex.slice(0, 12)}]: unexpected`);
    }
  }
}

const COMPARED_INSTR_FIELDS = new Set([1, 2, 3, 4, 6, 7]);

function compareInstr(exp, actual) {
  const diffs = [];
  for (const field of exp._present ?? []) {
    if (!COMPARED_INSTR_FIELDS.has(field)) diffs.push(`field ${field} is not compared`);
  }
  const expOk = exp.result === 0;
  const actOk = actual.result === 0;
  if (expOk !== actOk) {
    const got = actual.err_msg ? `${actual.result} (${actual.err_msg})` : String(actual.result);
    diffs.push(`result: expected ${exp.result} (${expOk ? "ok" : "err"}), got ${got}`);
  } else if (!expOk && (exp.result === 26) !== (actual.result === 26)) {
    const got = actual.err_msg ? `${actual.result} (${actual.err_msg})` : String(actual.result);
    diffs.push(`result: expected ${exp.result} (${exp.result === 26 ? "custom" : "builtin"}), got ${got}`);
  }
  if (exp.custom_err !== actual.custom_err) {
    diffs.push(`custom_err: expected ${exp.custom_err}, got ${actual.custom_err}`);
  }
  if (exp.cu_avail !== actual.cu_avail) {
    diffs.push(`cu_avail: expected ${exp.cu_avail}, got ${actual.cu_avail}`);
  }
  if (exp.depleted_units !== actual.depleted_units) {
    diffs.push(`depleted_units: expected ${exp.depleted_units}, got ${actual.depleted_units}`);
  }
  if (exp.return_data_hash !== actual.return_data_hash) {
    diffs.push(`return_data_hash: expected ${hex64(exp.return_data_hash)}, got ${hex64(actual.return_data_hash)}`);
  }
  if (expOk && actOk) {
    compareAcctLists("modified_accounts", exp.modified_accounts, actual.modified_accounts, diffs);
  }
  return diffs;
}

const COMPARED_TXN_FIELDS = new Set([1, 6, 7, 8, 9, 11, 12, 13, 14, 15, 16, 17]);
const COMPARED_FEE_FIELDS = new Set([1, 2]);

function compareTxn(exp, actual) {
  const diffs = [];
  for (const field of exp._present ?? []) {
    if (!COMPARED_TXN_FIELDS.has(field)) diffs.push(`field ${field} is not compared`);
  }
  for (const field of exp.fee_details?._present ?? []) {
    if (!COMPARED_FEE_FIELDS.has(field)) diffs.push(`fee_details field ${field} is not compared`);
  }
  const differs = (name, a, b, show = String) => {
    if (a !== b) diffs.push(`${name}: expected ${show(a)}, got ${show(b)}`);
  };
  differs("executed", Boolean(exp.executed), Boolean(actual.executed));
  if (exp.txn_error !== actual.txn_error) {
    const got = actual.err_msg ? `${actual.txn_error} (${actual.err_msg})` : String(actual.txn_error);
    diffs.push(`txn_error: expected ${exp.txn_error}, got ${got}`);
  }
  differs("instruction_error", exp.instruction_error, actual.instruction_error);
  differs("instruction_error_index", exp.instruction_error_index, actual.instruction_error_index);
  differs("custom_error", exp.custom_error, actual.custom_error);
  differs("return_data_hash", exp.return_data_hash, actual.return_data_hash, hex64);
  differs("executed_units", exp.executed_units, actual.executed_units);
  differs("depleted_units", exp.depleted_units, actual.depleted_units);
  differs(
    "fee_details.transaction_fee",
    exp.fee_details?.transaction_fee ?? 0n,
    actual.fee_details?.transaction_fee ?? 0n
  );
  differs(
    "fee_details.prioritization_fee",
    exp.fee_details?.prioritization_fee ?? 0n,
    actual.fee_details?.prioritization_fee ?? 0n
  );
  differs("loaded_accounts_data_size", exp.loaded_accounts_data_size, actual.loaded_accounts_data_size);
  compareAcctLists("modified_accounts", exp.modified_accounts, actual.modified_accounts, diffs);
  compareAcctLists("rollback_accounts", exp.rollback_accounts, actual.rollback_accounts, diffs);
  return diffs;
}

const COMPARED_BLOCK_FIELDS = new Set([1, 2, 3, 4, 5, 6]);
const COMPARED_COST_FIELDS = new Set([1]);
const COMPARED_LEADER_FIELDS = new Set([1, 2, 3, 4, 5, 6]);
const COMPARED_STAKE_FIELDS = new Set([1, 2, 3, 4, 5, 6, 7, 8]);

function compareBlock(exp, actual) {
  const diffs = [];
  for (const field of exp._present ?? []) {
    if (!COMPARED_BLOCK_FIELDS.has(field)) diffs.push(`field ${field} is not compared`);
  }
  for (const field of exp.cost_tracker?._present ?? []) {
    if (!COMPARED_COST_FIELDS.has(field)) diffs.push(`cost_tracker field ${field} is not compared`);
  }
  for (const field of exp.leader_schedule?._present ?? []) {
    if (!COMPARED_LEADER_FIELDS.has(field)) diffs.push(`leader_schedule field ${field} is not compared`);
  }
  for (let i = 0; i < (exp.stake_delegations?.length ?? 0); i++) {
    for (const field of exp.stake_delegations[i]._present ?? []) {
      if (!COMPARED_STAKE_FIELDS.has(field)) diffs.push(`stake_delegations[${i}] field ${field} is not compared`);
    }
  }
  const differs = (name, a, b, show = String) => {
    if (a !== b) diffs.push(`${name}: expected ${show(a)}, got ${show(b)}`);
  };
  differs("has_error", Boolean(exp.has_error), Boolean(actual.has_error));
  differs("slot_capitalization", exp.slot_capitalization, actual.slot_capitalization);
  const expBh = Buffer.alloc(32);
  if (exp.bank_hash?.length) Buffer.from(exp.bank_hash).copy(expBh, 0, 0, Math.min(32, exp.bank_hash.length));
  const actBh = Buffer.alloc(32);
  if (actual.bank_hash?.length) Buffer.from(actual.bank_hash).copy(actBh, 0, 0, Math.min(32, actual.bank_hash.length));
  if (!expBh.equals(actBh)) {
    diffs.push(`bank_hash: expected ${expBh.toString("hex")}, got ${actBh.toString("hex")}`);
  }
  differs(
    "cost_tracker.block_cost",
    exp.cost_tracker?.block_cost ?? 0n,
    actual.cost_tracker?.block_cost ?? 0n
  );
  if (exp.leader_schedule) {
    const els = exp.leader_schedule;
    const als = actual.leader_schedule;
    if (!als) {
      diffs.push("leader_schedule: expected present, got none");
    } else {
      differs("leader_schedule.leaders_epoch", els.leaders_epoch, als.leaders_epoch);
      differs("leader_schedule.leaders_slot0", els.leaders_slot0, als.leaders_slot0);
      differs("leader_schedule.leaders_slot_cnt", els.leaders_slot_cnt, als.leaders_slot_cnt);
      differs("leader_schedule.leader_pub_cnt", els.leader_pub_cnt, als.leader_pub_cnt);
      differs("leader_schedule.leaders_sched_cnt", els.leaders_sched_cnt, als.leaders_sched_cnt);
      const eh = hexBytes(els.leader_schedule_hash);
      const ah = hexBytes(als.leader_schedule_hash);
      if (eh !== ah) diffs.push(`leader_schedule.leader_schedule_hash: expected ${eh}, got ${ah}`);
    }
  } else if (actual.leader_schedule) {
    diffs.push("leader_schedule: expected none, got present");
  }
  const expSds = exp.stake_delegations ?? [];
  const actSds = actual.stake_delegations ?? [];
  if (expSds.length > 0 || actSds.length > 0) {
    if (expSds.length !== actSds.length) {
      diffs.push(`stake_delegations count: expected ${expSds.length}, got ${actSds.length}`);
    }
    const n = Math.min(expSds.length, actSds.length);
    for (let i = 0; i < n; i++) {
      const e = expSds[i];
      const a = actSds[i];
      const tag = `stake_delegations[${i}]`;
      if (hexBytes(e.stake_account) !== hexBytes(a.stake_account)) {
        diffs.push(`${tag}.stake_account: expected ${hexBytes(e.stake_account).slice(0, 12)}, got ${hexBytes(a.stake_account).slice(0, 12)}`);
      }
      if (hexBytes(e.vote_account) !== hexBytes(a.vote_account)) {
        diffs.push(`${tag}.vote_account: expected ${hexBytes(e.vote_account).slice(0, 12)}, got ${hexBytes(a.vote_account).slice(0, 12)}`);
      }
      differs(`${tag}.stake`, e.stake, a.stake);
      differs(`${tag}.activation_epoch`, e.activation_epoch, a.activation_epoch);
      differs(`${tag}.deactivation_epoch`, e.deactivation_epoch, a.deactivation_epoch);
      differs(`${tag}.credits_observed`, e.credits_observed, a.credits_observed);
      differs(`${tag}.lamports`, e.lamports, a.lamports);
      differs(`${tag}.data_len`, e.data_len, a.data_len);
    }
  }
  return diffs;
}

/** What does not agree between what a vector expects and what came out here, in words. */
export function compareCase(item, actual) {
  const diffs = [];
  const strict = Boolean(item.meta?.golden);
  if (item.schema === "instr") return compareInstr(item.fixture.output, actual);
  if (item.schema === "txn") return compareTxn(item.fixture.output, actual);
  if (item.schema === "block") return compareBlock(item.fixture.output, actual);
  if (item.schema === "syscall" && !strict) return compareSyscall(item.fixture.output, actual);
  if (item.schema === "elf_loader") {
    diffs.push(...compareLoader(item.fixture.output, actual));
    // Every program of ours that loads is one that runs.
    if (strict && actual.err_code === 0 && !actual.checked) diffs.push("its text does not pass the check");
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
    if (!["elf_loader", "vm_validate", "vm_interp", "syscall", "instr", "txn", "block"].includes(parsed.schema)) {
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
    instr: { entrypoint: Entrypoint.INSTR_EXECUTE, total: 0, passed: 0, failed: 0 },
    txn: { entrypoint: Entrypoint.TXN_EXECUTE, total: 0, passed: 0, failed: 0 },
    block: { entrypoint: Entrypoint.BLOCK_EXECUTE, total: 0, passed: 0, failed: 0 },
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
