//! Random programs that get past the verifier. `test_total_chaos` of the crate rolls its programs byte by byte, and
//! of 3,000 of them one is a program. These here are made of valid instructions, with registers that point into
//! memory and to its borders, calls, system calls, a handler for access violations and budgets that run out. The
//! interpreter of the crate and the JIT that `SBPF_JIT_BACKEND` names have to do exactly the same with each: the
//! result, the instructions that it counts, the last program counter, and every byte of memory.
//!
//! `SBPF_SEED` is the seed, `SBPF_PROGRAMS` the number of programs that each of the five versions gets.

#![cfg(all(feature = "jit", not(target_os = "windows"), target_arch = "x86_64"))]
#![allow(clippy::arithmetic_side_effects)]

use rand::{rngs::SmallRng, seq::SliceRandom, Rng, SeedableRng};
use solana_sbpf::{
    aligned_memory::AlignedMemory,
    declare_builtin_function, ebpf,
    elf::Executable,
    memory_region::{AccessType, MemoryRegion},
    program::{BuiltinProgram, FunctionRegistry, SBPFVersion},
    test_syscalls,
    test_utils::{create_memory_mapping, TestContextObject},
    verifier::{RequisiteVerifier, Verifier},
    vm::{CallFrame, Config, ContextObject, EbpfVm, ExecutionMode},
};
use std::{cell::RefCell, collections::BTreeMap, rc::Rc, sync::Arc};

declare_builtin_function!(
    /// Takes some units, and says how many are left. So the program notices how many it has paid until now.
    SyscallSpend,
    fn rust(
        context_object: &mut TestContextObject,
        arg1: u64,
        _arg2: u64,
        _arg3: u64,
        _arg4: u64,
        _arg5: u64,
    ) -> Result<u64, Box<dyn std::error::Error>> {
        context_object.consume(arg1 % 16);
        Ok(context_object.get_remaining())
    }
);

declare_builtin_function!(
    /// Fails for one number of eight.
    SyscallMoody,
    fn rust(
        _context_object: &mut TestContextObject,
        arg1: u64,
        arg2: u64,
        _arg3: u64,
        _arg4: u64,
        _arg5: u64,
    ) -> Result<u64, Box<dyn std::error::Error>> {
        if arg1 % 8 == 7 {
            Err(format!("not {arg1}").into())
        } else {
            Ok(arg1 ^ arg2)
        }
    }
);

const SYSCALLS: [&str; 4] = ["gather", "frob", "spend", "moody"];

/// What an instruction does, as far as making one is concerned.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Compute,
    Load,
    Store,
    Jump,
    Call,
    CallRegister,
    Exit,
    Wide,
}

struct Instructions(BTreeMap<u8, Kind>);

impl Instructions {
    /// Asks the verifier which operations the version has.
    fn of(version: SBPFVersion) -> Self {
        let moved = version.move_memory_instruction_classes();
        let mut all = BTreeMap::new();
        for operation in 0..=255u8 {
            // Some take a number of bits here, some a register.
            let known = [16u8, 1].iter().any(|immediate| {
                let mut program = [0u8; 24];
                program[..8].copy_from_slice(&[operation, 0x21, 0, 0, *immediate, 0, 0, 0]);
                program[16] = ebpf::EXIT;
                if operation != ebpf::LD_DW_IMM {
                    program[8] = ebpf::EXIT;
                }
                let registry = FunctionRegistry::<usize>::default();
                RequisiteVerifier::verify(&program, version, &Config::default(), &registry).is_ok()
            });
            if !known {
                continue;
            }
            let kind = match operation {
                ebpf::LD_DW_IMM => Kind::Wide,
                ebpf::CALL_IMM => Kind::Call,
                ebpf::CALL_REG => Kind::CallRegister,
                ebpf::EXIT => Kind::Exit,
                0x2c | 0x3c | 0x8c | 0x9c if moved => Kind::Load,
                0x27 | 0x2f | 0x37 | 0x3f | 0x87 | 0x8f | 0x97 | 0x9f if moved => Kind::Store,
                _ => match operation & 7 {
                    1 => Kind::Load,
                    2 | 3 => Kind::Store,
                    5 => Kind::Jump,
                    6 if version.enable_jmp32() => Kind::Jump,
                    _ => Kind::Compute,
                },
            };
            all.insert(operation, kind);
        }
        Self(all)
    }

    fn pick(&self, prng: &mut SmallRng, kind: Kind) -> u8 {
        let those: Vec<u8> = self
            .0
            .iter()
            .filter(|(_, k)| **k == kind)
            .map(|(operation, _)| *operation)
            .collect();
        *those.choose(prng).unwrap()
    }
}

fn number(prng: &mut SmallRng) -> i32 {
    match prng.gen_range(0..6) {
        0 => *[0, 1, -1, 2, 7, 8, i32::MIN, i32::MAX, 0xffff, 1 << 16]
            .choose(prng)
            .unwrap(),
        1 => 1i32.wrapping_shl(prng.gen_range(0..32)),
        2 | 3 => prng.gen_range(-64..64),
        _ => prng.gen(),
    }
}

/// The start of a run: everything that is the same for the interpreter and the JIT.
#[derive(Debug)]
struct Start {
    text: Vec<u8>,
    functions: Vec<(u32, usize)>,
    registers: [u64; 10],
    budget: u64,
    /// Lengths and addresses of the three pieces of the input. The second one can only be read, unless `redirect`.
    input: [usize; 3],
    input_at: [u64; 3],
    heap: usize,
    /// The first write to the second piece makes the handler put memory there that can be written to.
    redirect: bool,
}

fn make_config(prng: &mut SmallRng) -> Config {
    Config {
        max_call_depth: match prng.gen_range(0..20) {
            0 => 1,
            1..=16 => prng.gen_range(2..9),
            _ => 64,
        },
        stack_frame_size: *[128, 256, 256, 4096].choose(prng).unwrap(),
        aligned_memory_mapping: prng.gen_bool(0.3),
        ..Config::default()
    }
}

fn make_start(
    prng: &mut SmallRng,
    version: SBPFVersion,
    config: &Config,
    all: &Instructions,
) -> Start {
    const DUMP: usize = 12;
    let wide = !version.disable_lddw();
    let old = !version.static_syscalls();
    let count = DUMP + prng.gen_range(2..48);

    // First what stands where, so that jumps and calls know where they can lead.
    let mut kinds = vec![Kind::Compute; count];
    let mut second = vec![false; count];
    let mut place = DUMP;
    while place < count {
        let kind = match prng.gen_range(0..100) {
            0..=47 => Kind::Compute,
            48..=61 => Kind::Load,
            62..=79 => Kind::Store,
            80..=89 => Kind::Jump,
            90..=94 => Kind::Call,
            95 => Kind::CallRegister,
            96..=97 => Kind::Exit,
            _ if wide && place + 1 < count => Kind::Wide,
            _ => Kind::Compute,
        };
        kinds[place] = kind;
        if kind == Kind::Wide {
            second[place + 1] = true;
            place += 1;
        }
        place += 1;
    }
    if !second[count - 1] && prng.gen_bool(0.9) {
        kinds[count - 1] = Kind::Exit;
    }

    let mut functions = vec![(0x1000, DUMP)];
    for key in 1..prng.gen_range(1..4) {
        functions.push((0x1000 + key, prng.gen_range(DUMP..count)));
    }

    let mut text = Vec::with_capacity(count * ebpf::INSN_SIZE);
    let mut put = |operation: u8, dst: u8, src: u8, offset: i16, immediate: i32| {
        text.push(operation);
        text.push(src << 4 | dst);
        text.extend_from_slice(&offset.to_le_bytes());
        text.extend_from_slice(&immediate.to_le_bytes());
    };

    // The program calls the random part, and writes down what that leaves in the registers.
    if old {
        put(ebpf::CALL_IMM, 0, 0, 0, 0x1000);
    } else {
        put(ebpf::CALL_IMM, 0, 1, 0, DUMP as i32 - 1);
    }
    let store = if version.move_memory_instruction_classes() {
        ebpf::ST_8B_REG
    } else {
        ebpf::ST_DW_REG
    };
    for register in 0..10u8 {
        put(store, 10, register, -8 * (i16::from(register) + 1), 0);
    }
    put(ebpf::EXIT, 0, 0, 0, 0);

    let mut place = DUMP;
    while place < count {
        let mut operation = all.pick(prng, kinds[place]);
        // Registers 6 to 9 point somewhere. They are seldom written to, or nothing would come of the accesses.
        let mut dst = if prng.gen_bool(0.97) {
            prng.gen_range(0..6)
        } else {
            prng.gen_range(6..10)
        };
        let mut src = prng.gen_range(0..11u8);
        let mut offset: i16 = prng.gen();
        let mut immediate = number(prng);
        // Register 6 is in the middle of a piece of memory, 7 and 8 are at a border, 10 is the end of the frame.
        let address = |prng: &mut SmallRng| -> (u8, i16) {
            match prng.gen_range(0..100) {
                0..=44 => (10, -prng.gen_range(1..12) * 8),
                45..=79 => (6, prng.gen_range(-16..9)),
                80..=91 => (prng.gen_range(7..9), prng.gen_range(-12..12)),
                92..=95 => (
                    *[1, 6, 7, 8].choose(prng).unwrap(),
                    prng.gen_range(-300..300),
                ),
                96..=97 => (10, prng.gen_range(-300..300)),
                _ => (prng.gen_range(0..10), prng.gen()),
            }
        };
        match kinds[place] {
            Kind::Compute => match operation {
                ebpf::LE | ebpf::BE => immediate = *[16, 32, 64].choose(prng).unwrap(),
                ebpf::LSH32_IMM | ebpf::RSH32_IMM | ebpf::ARSH32_IMM => immediate &= 31,
                ebpf::LSH64_IMM | ebpf::RSH64_IMM | ebpf::ARSH64_IMM => immediate &= 63,
                ebpf::ADD64_IMM if version.manual_stack_frame_bump() && prng.gen_bool(0.5) => {
                    dst = 10;
                    immediate = prng.gen_range(-3..4) * 64;
                }
                // Those that divide refuse a zero. It does the others no harm to have few of them.
                _ if immediate == 0 && prng.gen_bool(0.9) => immediate = 3,
                _ => {}
            },
            Kind::Load => (src, offset) = address(prng),
            Kind::Store => (dst, offset) = address(prng),
            Kind::Jump => {
                let ahead = prng.gen_bool(0.7) && place + 1 < count;
                let mut to = prng.gen_range(if ahead { place + 1 } else { 0 }..count);
                if second[to] {
                    to -= 1;
                }
                offset = (to as i64 - place as i64 - 1) as i16;
            }
            Kind::Call => {
                let name = SYSCALLS.choose(prng).unwrap();
                let syscall = ebpf::hash_symbol_name(name.as_bytes()) as i32;
                match prng.gen_range(0..10) {
                    0..=4 => (src, immediate) = (0, syscall),
                    5..=8 if old => immediate = functions.choose(prng).unwrap().0 as i32,
                    5..=8 => {
                        src = 1;
                        immediate = prng.gen_range(-2..count as i32 + 2) - place as i32 - 1;
                    }
                    _ => {}
                }
            }
            Kind::CallRegister => {
                let register = *[9, 9, 9, 0, 6].choose(prng).unwrap();
                (dst, src, immediate) = (register, register, i32::from(register));
                if !version.callx_uses_dst_reg() {
                    dst = 0;
                }
                if !version.callx_uses_src_reg() {
                    src = 0;
                }
            }
            Kind::Exit => {}
            Kind::Wide => {
                put(operation, dst, src, offset, immediate);
                (operation, dst, src, offset, immediate) = (0, 0, 0, 0, number(prng));
                place += 1;
            }
        }
        put(operation, dst, src, offset, immediate);
        place += 1;
    }

    let input = [
        prng.gen_range(33..80),
        prng.gen_range(1..80),
        prng.gen_range(1..80),
    ];
    let input_at = if config.aligned_memory_mapping || version >= SBPFVersion::V4 {
        [4, 5, 6].map(|area| area * ebpf::MM_REGION_SIZE)
    } else {
        // The first two touch each other.
        [0, input[0] as u64, 0x1000].map(|offset| ebpf::MM_INPUT_START + offset)
    };
    let heap = prng.gen_range(0..80);
    let stack = (config.stack_frame_size * config.max_call_depth) as u64;
    let rodata = if version.enable_lower_rodata_vaddr() {
        ebpf::MM_RODATA_START
    } else {
        ebpf::MM_BYTECODE_START
    };
    let mut registers = [0; 10];
    for register in registers.iter_mut().take(6) {
        *register = match prng.gen_range(0..4) {
            0 => number(prng) as i64 as u64,
            1 => number(prng) as u32 as u64,
            2 => *[u64::MAX, 1 << 63, (1 << 63) - 1, 1 << 32, 0]
                .choose(prng)
                .unwrap(),
            _ => prng.gen(),
        };
    }
    registers[1] = input_at[0];
    registers[6] = *[
        input_at[0] + 16,
        input_at[0] + 16,
        input_at[2] + 16,
        ebpf::MM_HEAP_START + 16,
        ebpf::MM_STACK_START + 16,
        rodata + 16,
    ]
    .choose(prng)
    .unwrap();
    let mut borders = vec![
        ebpf::MM_HEAP_START,
        ebpf::MM_HEAP_START + heap as u64,
        ebpf::MM_STACK_START,
        ebpf::MM_STACK_START + stack / 2,
        ebpf::MM_STACK_START + stack,
        rodata,
        rodata + 8 * count as u64,
    ];
    for (at, length) in input_at.iter().zip(input) {
        borders.extend_from_slice(&[*at, *at + length as u64]);
    }
    for register in &mut registers[7..9] {
        let border = *borders.choose(prng).unwrap();
        *register = border.wrapping_add_signed(prng.gen_range(-8..8));
    }
    registers[9] = ebpf::MM_BYTECODE_START
        .wrapping_add_signed(8 * prng.gen_range(-1..count as i64 + 1))
        + *[0, 0, 0, 3, 7].choose(prng).unwrap();
    Start {
        text,
        functions,
        registers,
        budget: match prng.gen_range(0..4) {
            0 => prng.gen_range(0..30),
            1 => prng.gen_range(0..200),
            _ => 1000,
        },
        input,
        input_at,
        heap,
        redirect: prng.gen_bool(0.3),
    }
}

/// Everything that a run leaves behind.
#[derive(PartialEq, Eq)]
struct End {
    result: String,
    instructions: u64,
    due: u64,
    left: u64,
    pc: u64,
    stack: Vec<u8>,
    heap: Vec<u8>,
    input: [Vec<u8>; 3],
    redirected: Vec<u8>,
}

fn run(executable: &Executable<TestContextObject>, start: &Start, mut mode: ExecutionMode) -> End {
    let config = executable.get_config();
    let fill = |length: usize, first: u8| -> Vec<u8> {
        (0..length)
            .map(|i| (i as u8).wrapping_mul(37) ^ first)
            .collect()
    };
    let mut input = [
        fill(start.input[0], 0x11),
        fill(start.input[1], 0x80),
        fill(start.input[2], 0xf3),
    ];
    let redirected = Rc::new(RefCell::new(input[1].clone()));
    let mut only_read = MemoryRegion::new(&raw const input[1][..], start.input_at[1]);
    only_read.access_violation_handler_payload = start.redirect.then_some(0);
    let regions = vec![
        MemoryRegion::new(&raw mut input[0][..], start.input_at[0]),
        only_read,
        MemoryRegion::new(&raw mut input[2][..], start.input_at[2]),
    ];
    let there = redirected.clone();
    let mut context_object = TestContextObject::new(start.budget);
    let mut stack = AlignedMemory::zero_filled(config.stack_size());
    let mut heap = AlignedMemory::from_slice(&fill(start.heap, 0x42));
    let stack_length = stack.len();
    context_object.memory_mapping = create_memory_mapping(
        executable,
        &mut stack,
        &mut heap,
        regions,
        Some(Box::new(move |context_object, region, _, access, _, _| {
            if region.access_violation_handler_payload == Some(0) && access == AccessType::Store {
                region.access_violation_handler_payload = None;
                context_object.consume(5);
                // SAFETY: The vector lives as long as the mapping, and nobody changes its length.
                unsafe { region.redirect(&raw mut there.borrow_mut()[..]) };
            }
        })),
    )
    .unwrap();
    let mut call_frames = vec![CallFrame::default(); config.max_call_depth];
    let (instructions, result, due, pc) = {
        let mut vm = EbpfVm::new(
            executable.get_loader().clone(),
            executable.get_sbpf_version(),
            &mut context_object,
            stack_length,
        );
        vm.registers[..10].copy_from_slice(&start.registers);
        let (instructions, result) = vm.execute_program(executable, &mut mode, &mut call_frames);
        (
            instructions,
            format!("{result:?}"),
            vm.due_insn_count,
            vm.registers[11],
        )
    };
    let left = context_object.get_remaining();
    drop(context_object);
    let redirected = redirected.borrow().clone();
    End {
        result,
        instructions,
        due,
        left,
        pc,
        stack: stack.as_slice().to_vec(),
        heap: heap.as_slice().to_vec(),
        input,
        redirected,
    }
}

fn random_programs(version: SBPFVersion) {
    let from_outside = |name: &str, or: u64| {
        std::env::var(name).map_or(or, |value| value.parse().expect("a number"))
    };
    let seed = from_outside("SBPF_SEED", 1);
    let wanted = from_outside("SBPF_PROGRAMS", 20_000);
    let mut prng = SmallRng::seed_from_u64(seed ^ (version as u64) << 56);
    let all = Instructions::of(version);
    let mut ends = BTreeMap::<String, u64>::new();
    let (mut made, mut ran, mut instructions) = (0u64, 0u64, 0u64);
    while ran < wanted {
        made += 1;
        assert!(
            made < 10 * wanted + 1000,
            "hardly a program gets past the verifier"
        );
        let config = make_config(&mut prng);
        let start = make_start(&mut prng, version, &config, &all);
        let mut loader = BuiltinProgram::new_loader(config);
        loader
            .register_definition::<test_syscalls::SyscallGatherBytes>(SYSCALLS[0])
            .unwrap();
        loader
            .register_definition::<test_syscalls::SyscallMemFrob>(SYSCALLS[1])
            .unwrap();
        loader
            .register_definition::<SyscallSpend>(SYSCALLS[2])
            .unwrap();
        loader
            .register_definition::<SyscallMoody>(SYSCALLS[3])
            .unwrap();
        let mut functions = FunctionRegistry::default();
        if !version.static_syscalls() {
            for (key, place) in &start.functions {
                functions.register_function(*key, *b"", *place).unwrap();
            }
        }
        let executable = Executable::<TestContextObject>::from_text_bytes(
            &start.text,
            Arc::new(loader),
            version,
            functions,
        )
        .unwrap();
        if executable.verify::<RequisiteVerifier>().is_err() {
            continue;
        }
        executable.jit_compile().unwrap();
        ran += 1;
        let interpreter = run(&executable, &start, ExecutionMode::Interpreted);
        let jit = run(&executable, &start, ExecutionMode::Jit);
        instructions += interpreter.instructions;
        let kind = match interpreter.result.strip_prefix("Err(") {
            Some(error) => error.split(|c: char| !c.is_alphanumeric()).next().unwrap(),
            None => "Ok",
        };
        *ends.entry(kind.to_string()).or_default() += 1;
        if interpreter == jit {
            continue;
        }
        println!(
            "program {made} of seed {seed}, {version:?}: {start:x?}\n{:?}",
            executable.get_config()
        );
        solana_sbpf::static_analysis::Analysis::from_executable(&executable)
            .unwrap()
            .disassemble(&mut std::io::stdout().lock())
            .unwrap();
        for (name, end) in [("interpreter", &interpreter), ("JIT", &jit)] {
            println!(
                "{name}: {}, {} instructions, {} due, {} left, pc {}",
                end.result, end.instructions, end.due, end.left, end.pc
            );
        }
        for (name, theirs, ours) in [
            ("stack", &interpreter.stack, &jit.stack),
            ("heap", &interpreter.heap, &jit.heap),
            ("input 1", &interpreter.input[0], &jit.input[0]),
            ("input 2", &interpreter.input[1], &jit.input[1]),
            ("input 3", &interpreter.input[2], &jit.input[2]),
            (
                "redirected input 2",
                &interpreter.redirected,
                &jit.redirected,
            ),
        ] {
            if let Some(at) = (0..theirs.len()).find(|i| theirs[*i] != ours[*i]) {
                println!("{name} at {at:#x}: {:#x} and {:#x}", theirs[at], ours[at]);
            }
        }
        panic!("The interpreter and the JIT are not of one opinion.");
    }
    println!(
        "{version:?}, seed {seed}: {made} programs made, {} refused by the verifier, {ran} ran, {instructions} instructions; {ends:?}",
        made - ran,
    );
}

#[test]
fn random_programs_v0() {
    random_programs(SBPFVersion::V0);
}

#[test]
fn random_programs_v1() {
    random_programs(SBPFVersion::V1);
}

#[test]
fn random_programs_v2() {
    random_programs(SBPFVersion::V2);
}

#[test]
fn random_programs_v3() {
    random_programs(SBPFVersion::V3);
}

#[test]
fn random_programs_v4() {
    random_programs(SBPFVersion::V4);
}
