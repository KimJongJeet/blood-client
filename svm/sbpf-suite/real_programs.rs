//! How long real programs of Solana's mainnet take: on the interpreter of the crate, on the JIT that
//! `SBPF_JIT_BACKEND` names, and to compile. Written like `vm_execution.rs` next to it, the crate's own benchmark.
//!
//! `REAL_PROGRAMS` is `svm/fixtures/real.bin`: programs, and instructions of real transactions with the accounts as
//! they stood then. The units that each one took in LiteSVM are in there too, and every run here has to take as many.

use criterion::{criterion_group, criterion_main, Criterion};
use solana_sbpf::{
    aligned_memory::AlignedMemory,
    declare_builtin_function, ebpf,
    elf::Executable,
    error::ProgramResult,
    memory_region::{AccessType, MemoryRegion},
    program::BuiltinProgram,
    test_utils::{create_memory_mapping, TestContextObject},
    verifier::RequisiteVerifier,
    vm::{CallFrame, Config, ContextObject, EbpfVm, ExecutionMode},
};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

const UNITS: u64 = 200_000;

fn memory(
    context_object: &mut TestContextObject,
    access: AccessType,
    at: u64,
    length: u64,
) -> Result<*mut u8, Box<dyn std::error::Error>> {
    if length == 0 {
        return Ok(std::ptr::NonNull::dangling().as_ptr());
    }
    let there = Result::from(context_object.memory_mapping.map(access, at, length))?;
    Ok(there.ptr_mut().cast())
}

declare_builtin_function!(
    /// Pays for the line, and reads it.
    SyscallLog,
    fn rust(
        context_object: &mut TestContextObject,
        at: u64,
        length: u64,
        _arg3: u64,
        _arg4: u64,
        _arg5: u64,
    ) -> Result<u64, Box<dyn std::error::Error>> {
        context_object.consume(length.max(100));
        let line = memory(context_object, AccessType::Load, at, length)?;
        // SAFETY: The mapping says that so many bytes are there.
        std::str::from_utf8(unsafe { std::slice::from_raw_parts(line, length as usize) })?;
        Ok(0)
    }
);

declare_builtin_function!(
    SyscallMemcpy,
    fn rust(
        context_object: &mut TestContextObject,
        to: u64,
        from: u64,
        length: u64,
        _arg4: u64,
        _arg5: u64,
    ) -> Result<u64, Box<dyn std::error::Error>> {
        context_object.consume((length / 250).max(10));
        let from = memory(context_object, AccessType::Load, from, length)?;
        let to = memory(context_object, AccessType::Store, to, length)?;
        // SAFETY: The mapping says that so many bytes are there.
        unsafe { std::ptr::copy(from, to, length as usize) };
        Ok(0)
    }
);

/// One instruction of a real transaction.
struct Case {
    program: usize,
    /// Its first bytes say which instruction of the program it is.
    data: Vec<u8>,
    data_at: u64,
    /// Length, address, and whether it can be written to, of the pieces that the input is made of.
    pieces: Vec<(usize, u64, bool)>,
    input: Vec<u8>,
    units: u64,
}

struct Tape(Vec<u8>, usize);

impl Tape {
    fn number(&mut self, size: usize) -> u64 {
        let mut bytes = [0; 8];
        bytes[..size].copy_from_slice(self.bytes(size));
        u64::from_le_bytes(bytes)
    }

    fn bytes(&mut self, size: usize) -> &[u8] {
        self.1 += size;
        &self.0[self.1 - size..self.1]
    }

    fn blob(&mut self) -> Vec<u8> {
        let size = self.number(4) as usize;
        self.bytes(size).to_vec()
    }
}

fn read() -> (Vec<Vec<u8>>, Vec<Case>) {
    let path = std::env::var("REAL_PROGRAMS").expect("REAL_PROGRAMS names svm/fixtures/real.bin");
    let mut tape = Tape(std::fs::read(path).unwrap(), 0);
    let programs = (0..tape.number(4)).map(|_| tape.blob()).collect();
    let cases = (0..tape.number(4))
        .map(|_| {
            let program = tape.number(4) as usize;
            let (_address, _budget, _clock) = (tape.blob(), tape.number(8), tape.blob());
            let data_at = tape.number(8);
            let mut address = ebpf::MM_INPUT_START;
            let pieces: Vec<_> = (0..tape.number(4))
                .map(|_| {
                    let (length, room) = (tape.number(8) as usize, tape.number(8));
                    let writable = tape.number(1) == 1;
                    let _owner = tape.number(1);
                    address += room;
                    (length, address - room, writable)
                })
                .collect();
            let input = tape.blob();
            let _good = tape.number(1);
            let log: Vec<String> = (0..tape.number(4))
                .map(|_| String::from_utf8(tape.blob()).unwrap())
                .collect();
            for _ in 0..tape.number(4) {
                let _account_after = (tape.number(1), tape.blob());
            }
            let units = log
                .iter()
                .find_map(|line| {
                    let (_, after) = line.split_once(" consumed ")?;
                    after.split(' ').next()?.parse().ok()
                })
                .unwrap();
            // The data of the instruction are in the last piece, as far as this file is concerned.
            let mut start = 0;
            let mut data = Vec::new();
            for (length, at, _) in &pieces {
                if (*at..*at + *length as u64).contains(&data_at) {
                    let from = start + (data_at - at) as usize;
                    data = input[from..(from + 8).min(input.len())].to_vec();
                }
                start += length;
            }
            Case {
                program,
                data,
                data_at,
                pieces,
                input,
                units,
            }
        })
        .collect();
    (programs, cases)
}

fn bench_case(
    c: &mut Criterion,
    name: &str,
    executable: &Executable<TestContextObject>,
    case: &Case,
) {
    let mut input = case.input.clone();
    let mut rest = &mut input[..];
    let mut regions = Vec::new();
    for (length, at, writable) in &case.pieces {
        let (piece, behind) = rest.split_at_mut(*length);
        rest = behind;
        if !piece.is_empty() {
            regions.push(if *writable {
                MemoryRegion::new(&raw mut *piece, *at)
            } else {
                MemoryRegion::new(&raw const *piece, *at)
            });
        }
    }
    let input_address = input.as_mut_ptr();
    let mut stack = AlignedMemory::zero_filled(executable.get_config().stack_size());
    let mut heap = AlignedMemory::zero_filled(32 * 1024);
    let heap_address = heap.as_slice_mut().as_mut_ptr();
    let stack_length = stack.len();
    let mut context_object = TestContextObject::default();
    context_object.memory_mapping =
        create_memory_mapping(executable, &mut stack, &mut heap, regions, None).unwrap();
    let mut vm = EbpfVm::new(
        executable.get_loader().clone(),
        executable.get_sbpf_version(),
        &mut context_object,
        stack_length,
    );
    vm.registers[1] = ebpf::MM_INPUT_START;
    vm.registers[2] = case.data_at;
    let registers = vm.registers;
    let mut call_frames = vec![CallFrame::default(); Config::default().max_call_depth];
    let mut group = c.benchmark_group(name);
    let mut bench = |id: &str, mut mode: ExecutionMode, call_frames: &mut [CallFrame]| {
        group.bench_function(id, |b| {
            b.iter_custom(|iterations| {
                let mut all = Duration::ZERO;
                for _ in 0..iterations {
                    // The accounts as they were, for a transfer that is done twice is not the same one. And
                    // the first eight bytes of the heap, where a program notes how much of it is taken.
                    // SAFETY: Both live to the end of this function, and have these lengths.
                    unsafe {
                        std::ptr::copy_nonoverlapping(
                            case.input.as_ptr(),
                            input_address,
                            case.input.len(),
                        );
                        heap_address.write_bytes(0, 8);
                    };
                    vm.registers = registers;
                    vm.context().remaining = UNITS;
                    let start = Instant::now();
                    let (units, result) = vm.execute_program(executable, &mut mode, call_frames);
                    all += start.elapsed();
                    assert!(matches!(result, ProgramResult::Ok(0)), "{:?}", result);
                    assert_eq!(units, case.units);
                }
                all
            })
        });
    };
    bench("interpreter", ExecutionMode::Interpreted, &mut call_frames);
    bench("jit", ExecutionMode::Jit, &mut []);
    group.finish();
}

fn bench_real_programs(c: &mut Criterion) {
    let (programs, cases) = read();
    let executables: Vec<_> = programs
        .iter()
        .map(|elf| {
            let mut loader = BuiltinProgram::new_loader(Config::default());
            loader.register_definition::<SyscallLog>("sol_log_").unwrap();
            loader
                .register_definition::<SyscallMemcpy>("sol_memcpy_")
                .unwrap();
            let executable =
                Executable::<TestContextObject>::from_elf(elf, Arc::new(loader)).unwrap();
            executable.verify::<RequisiteVerifier>().unwrap();
            executable.jit_compile().unwrap();
            executable
        })
        .collect();
    // The first byte of the data of an SPL Token instruction is its number: 3 is Transfer, 12 is TransferChecked.
    for (name, program, first) in [
        ("real/spl_token_transfer", 3, Some(3)),
        ("real/spl_token_transfer_checked", 3, Some(12)),
        ("real/memo", 1, None),
    ] {
        let case = cases
            .iter()
            .find(|case| case.program == program && (first.is_none() || case.data.first() == first.as_ref()))
            .unwrap();
        bench_case(c, name, &executables[program], case);
    }
    for (name, program) in [("spl_token", 3), ("memo", 1), ("associated_token", 2)] {
        c.bench_function(&format!("compile/{name}/jit"), |b| {
            b.iter(|| executables[program].jit_compile().unwrap())
        });
    }
}

criterion_group!(benches, bench_real_programs);
criterion_main!(benches);
