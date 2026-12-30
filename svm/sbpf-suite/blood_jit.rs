//! Blood Client's sBPF JIT in the place of the JIT of this crate.
//!
//! `SBPF_JIT_BACKEND=blood` makes `Executable::jit_compile` and `JitProgram::invoke` use the functions that
//! `libblood_svm.so` exports for this (`BLOOD_SVM_LIB` has its path). With `agave`, or without the variable, the
//! JIT of this crate does the work as ever.
//!
//! The machine code runs until it needs its host, and this module is the host. It decides no result by itself: a
//! memory access that is not plainly inside of one region goes to the crate's own `MemoryMapping`, and a system call
//! to the function that is registered for it, both in the way of `interpreter.rs`. There is no interpreter behind
//! the machine code, neither the crate's nor Blood Client's.

#![allow(clippy::arithmetic_side_effects)]

use crate::{
    aligned_memory::Pod,
    ebpf,
    elf::Executable,
    error::{EbpfError, ProgramResult},
    memory_region::{HostBuffer, MemoryRegion},
    program::{BuiltinFunction, JitProgram, SBPFVersion, UnsealedJitProgram},
    vm::{ContextObject, EbpfVm},
};
use std::{
    cell::Cell,
    collections::BTreeSet,
    ffi::{c_char, c_void, CStr, CString},
    io::Write,
    mem::{size_of, transmute, MaybeUninit},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering::Relaxed},
        Mutex, OnceLock,
    },
};

/// `JitSpec` in `svm/jit_host.blood`.
#[repr(C)]
struct Spec {
    version: u64,
    text_at: u64,
    frame: u64,
    deepest: u64,
}

/// `JitImage` in `svm/jit_host.blood`.
#[repr(C)]
#[derive(Default)]
struct Image {
    room: u64,
    memory: u64,
    cold_at: u64,
    used: u64,
    code_len: u64,
    entry: u64,
    ctx_size: u64,
}

/// `Piece` in `svm/machine.blood`: a region that the machine code finds by itself.
#[repr(C)]
struct Piece {
    at: u64,
    length: u64,
    room: u64,
    writable: u64,
    base: u64,
    space: u64,
}

/// A function of this module for the machine code: 0 lets it go on.
type HostFn = unsafe extern "C" fn(context: *mut Context) -> u64;

/// `JitCtx` in `svm/jit_exec.blood`.
#[repr(C)]
struct Context {
    units: u64,
    stack_at: u64,
    stack_limit: u64,
    stack_base: u64,
    near_at: u64,
    near_limit: u64,
    near_store_limit: u64,
    near_base: u64,
    pc: u64,
    call_off: u64,
    exit_kind: u64,
    exit_aux: u64,
    host_call: HostFn,
    host_memory: HostFn,
    open: u64,
    fault_code: u64,
    regs: [u64; 16],
    area_len: [u64; 4],
    area_store_len: [u64; 4],
    area_base: [u64; 4],
    pieces_ptr: *const Piece,
    pieces_len: u64,
    input_at: u64,
    input_ptr: u64,
    /// The rest is for this module: the VM, the program, and where the pieces are kept.
    vm: *mut c_void,
    program: *const Program,
    home: *mut Pieces,
    nothing: [u64; 5],
    /// The machine code writes a line before it reads it.
    call_stack: MaybeUninit<[[u64; 8]; 64]>,
}

/// The lines of the call stack are as far apart as `call_off` counts.
const FRAME: u64 = size_of::<[u64; 8]>() as u64;

/// Where the pieces of a run are kept. Few programs have more regions than `few` has room for.
struct Pieces {
    few: [MaybeUninit<Piece>; 64],
    many: Vec<Piece>,
}

// What `blood_jit_read` and `blood_jit_write` say.
const READY: i32 = 1;
const REFUSED: i32 = 2;

// Why the machine code stopped.
const DONE: i32 = 1;
const NO_UNITS: i32 = 4;
const MEMORY: i32 = 5;
const FAULT: i32 = 6;
const STOPPED: i32 = 8;

type EntryFn = unsafe extern "C" fn(context: *mut Context) -> u64;
type ReadFn = unsafe extern "C" fn(
    text: *const u8,
    text_len: usize,
    functions: *const u64,
    functions_len: usize,
    syscalls: *const u32,
    syscalls_len: usize,
    spec: *const Spec,
    words: *mut u64,
    words_len: usize,
    image: *mut Image,
) -> i32;
type WriteFn = unsafe extern "C" fn(
    words: *const u64,
    words_len: usize,
    spec: *const Spec,
    image: *mut Image,
) -> i32;
type RunFn = unsafe extern "C" fn(
    image: *const Image,
    words: *const u64,
    words_len: usize,
    context: *mut Context,
) -> i32;
type ThreadEnterFn = unsafe extern "C" fn() -> i32;
type ThreadLeaveFn = unsafe extern "C" fn();
type LastTrapFn = unsafe extern "C" fn() -> *const c_char;

/// The functions of `libblood_svm.so`.
struct Library {
    read: ReadFn,
    write: WriteFn,
    run: RunFn,
    thread_enter: ThreadEnterFn,
    thread_leave: ThreadLeaveFn,
    last_trap: LastTrapFn,
}

/// The library if `SBPF_JIT_BACKEND` asks for it.
fn library() -> Option<&'static Library> {
    static LIBRARY: OnceLock<Option<Library>> = OnceLock::new();
    LIBRARY
        .get_or_init(|| match std::env::var("SBPF_JIT_BACKEND").as_deref() {
            Ok("blood") => Some(Library::open()),
            Ok("agave") | Err(_) => None,
            Ok(other) => panic!("SBPF_JIT_BACKEND is blood or agave, not {}", other),
        })
        .as_ref()
}

/// Every thread that calls the library says so once, and says when it ends.
struct Thread(&'static Library);

impl Drop for Thread {
    fn drop(&mut self) {
        unsafe { (self.0.thread_leave)() }
    }
}

thread_local! {
    static THREAD: Option<Thread> = library().map(|library| {
        unsafe { (library.thread_enter)() };
        Thread(library)
    });
}

impl Library {
    fn open() -> Self {
        let path = std::env::var("BLOOD_SVM_LIB").expect("BLOOD_SVM_LIB has no path");
        let c_path = CString::new(path.as_str()).unwrap();
        // SAFETY: The path is of a library that `run.sh` built from `svm/`, and the signatures are those of its
        // header `blood_svm.h`.
        unsafe {
            let handle = libc::dlopen(c_path.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL);
            assert!(!handle.is_null(), "{} cannot be loaded", path);
            let symbol = |name: &str| -> *mut c_void {
                let c_name = CString::new(name).unwrap();
                let found = libc::dlsym(handle, c_name.as_ptr());
                assert!(!found.is_null(), "{} has no {}", path, name);
                found
            };
            Self {
                read: transmute::<*mut c_void, ReadFn>(symbol("blood_jit_read")),
                write: transmute::<*mut c_void, WriteFn>(symbol("blood_jit_write")),
                run: transmute::<*mut c_void, RunFn>(symbol("blood_jit_run")),
                thread_enter: transmute::<*mut c_void, ThreadEnterFn>(symbol("blood_thread_enter")),
                thread_leave: transmute::<*mut c_void, ThreadLeaveFn>(symbol("blood_thread_leave")),
                last_trap: transmute::<*mut c_void, LastTrapFn>(symbol("blood_last_trap_msg")),
            }
        }
    }

    /// The library ended a call by itself. That is a mistake in the library, never a result.
    fn trapped(&self, call: &str, said: i32) -> ! {
        let why = unsafe { (self.last_trap)() };
        let why = if why.is_null() {
            "nothing".into()
        } else {
            unsafe { CStr::from_ptr(why) }.to_string_lossy()
        };
        panic!(
            "{} of Blood Client's JIT returned {}, its last trap: {}",
            call, said, why
        );
    }
}

/// A program that Blood Client's JIT compiled. Its machine code is in the `JitProgram` that this is a part of.
pub(crate) struct Program {
    library: &'static Library,
    entry: EntryFn,
    image: Image,
    /// The text as the JIT reads it. It compiles the last instructions before the units run out from this.
    words: Vec<u64>,
    /// The addresses of the system calls, each at the place that the machine code has for it.
    syscalls: Vec<usize>,
    /// The bits of an address that a region of the VM's memory mapping can reach. A region that is longer than its
    /// slot in `AlignedMemoryMapping` is not known to the end there.
    slot: u64,
}

/// Compiles with Blood Client's JIT if `SBPF_JIT_BACKEND` asks for it.
pub(crate) fn compile<C: ContextObject>(
    executable: &Executable<C>,
) -> Option<Result<JitProgram, EbpfError>> {
    Some(Program::compile(library()?, executable))
}

impl Program {
    fn compile<C: ContextObject>(
        library: &'static Library,
        executable: &Executable<C>,
    ) -> Result<JitProgram, EbpfError> {
        let config = executable.get_config();
        let sbpf_version = executable.get_sbpf_version();
        let (text_at, text) = executable.get_text_bytes();
        // From version 3 on a call says itself where it leads.
        let mut functions: Vec<u64> = Vec::new();
        if !sbpf_version.static_syscalls() {
            functions.extend(executable.get_function_registry().iter().map(
                |(number, (_name, place))| {
                    (u64::from(number) << 32) | (place as u64).min(u64::from(u32::MAX))
                },
            ));
            functions.sort_unstable();
        }
        let mut syscalls: Vec<(u32, usize)> = executable
            .get_loader()
            .get_function_registry()
            .iter()
            .map(|(number, (_name, (function, _codegen)))| (number, function as usize))
            .collect();
        syscalls.sort_unstable();
        let numbers: Vec<u32> = syscalls.iter().map(|(number, _function)| *number).collect();
        let spec = Spec {
            version: match sbpf_version {
                SBPFVersion::V0 => 0,
                SBPFVersion::V1 => 1,
                SBPFVersion::V2 => 2,
                // At this commit version 4 has the instructions of version 3 (`SBPFVersion` in program.rs).
                SBPFVersion::V3 | SBPFVersion::V4 => 3,
                SBPFVersion::Reserved => return Err(EbpfError::UnsupportedInstruction),
            },
            text_at,
            frame: if sbpf_version.manual_stack_frame_bump() {
                0
            } else {
                config.stack_frame_size as u64
            },
            deepest: config.max_call_depth as u64,
        };
        let count = text.len() / ebpf::INSN_SIZE + 1;
        let mut words: Vec<u64> = Vec::with_capacity(count);
        let mut image = Image::default();
        THREAD.with(|_| ());
        // SAFETY: All pointers are of live memory of that length, and the library keeps none of them. It only writes
        // to the words.
        let said = unsafe {
            (library.read)(
                text.as_ptr(),
                text.len(),
                functions.as_ptr(),
                functions.len(),
                numbers.as_ptr(),
                numbers.len(),
                &spec,
                words.as_mut_ptr(),
                count,
                &mut image,
            )
        };
        match said {
            READY => assert_eq!(image.ctx_size as usize, size_of::<Context>()),
            REFUSED => return Err(EbpfError::UnsupportedInstruction),
            other => library.trapped("read", other),
        }
        // SAFETY: The library has written all of them.
        unsafe { words.set_len(count) };
        let mut unsealed = UnsealedJitProgram::new(0, image.room as usize);
        image.memory = unsealed.text_section_mut().as_mut_ptr() as u64;
        // SAFETY: The section has the room that the library asked for.
        let said = unsafe { (library.write)(words.as_ptr(), words.len(), &spec, &mut image) };
        if said != READY {
            library.trapped("write", said);
        }
        let mut program = unsealed.seal(image.used as usize)?;
        program.blood = Some(Self {
            library,
            // SAFETY: The library says that it has written a function with this signature there.
            entry: unsafe { transmute::<usize, EntryFn>(image.entry as usize) },
            image,
            words,
            syscalls: syscalls.iter().map(|(_number, function)| *function).collect(),
            slot: if sbpf_version >= SBPFVersion::V4 || config.aligned_memory_mapping {
                config.aligned_region_size as u64 - 1
            } else {
                u64::MAX
            },
        });
        Ok(program)
    }

    /// What `Interpreter::step` does until the program ends, done by the machine code.
    pub(crate) fn run<C: ContextObject>(&self, vm: &mut EbpfVm<C>, registers: [u64; 12]) {
        let counting = count_run();
        assert_eq!(vm.call_depth, 0, "a VM that did not end its last program");
        let mut home = Pieces {
            few: [const { MaybeUninit::uninit() }; 64],
            many: Vec::new(),
        };
        let mut context = Context {
            units: vm.previous_instruction_meter - vm.due_insn_count,
            stack_at: ebpf::MM_STACK_START,
            stack_limit: 0,
            stack_base: 0,
            near_at: 0,
            near_limit: 0,
            near_store_limit: 0,
            near_base: 0,
            pc: registers[11],
            call_off: 0,
            exit_kind: 0,
            exit_aux: 0,
            host_call: host_call::<C>,
            host_memory: host_memory::<C>,
            open: 0,
            fault_code: 0,
            regs: [0; 16],
            area_len: [0; 4],
            area_store_len: [0; 4],
            area_base: [0; 4],
            pieces_ptr: std::ptr::null(),
            pieces_len: 0,
            input_at: 0,
            input_ptr: 0,
            vm: std::ptr::null_mut(),
            program: self,
            home: &mut home,
            nothing: [0; 5],
            call_stack: MaybeUninit::uninit(),
        };
        context.regs[..11].copy_from_slice(&registers[..11]);
        context.open_windows(vm.memory().get_regions(), self.slot);
        let mut started = !counting;
        // The place of the instruction that ends the run, and with which error, if `vm` does not have it already.
        let (pc, error) = loop {
            context.vm = (vm as *mut EbpfVm<C>).cast();
            // SAFETY: The windows are parts of regions of the VM's memory mapping, which nobody else uses while the
            // program runs.
            let mut kind = unsafe { (self.entry)(&mut context) } as i32;
            if !started {
                started = true;
                COUNTS.started.fetch_add(1, Relaxed);
            }
            if kind == NO_UNITS && context.units != 0 {
                kind = self.end(&mut context);
                // The machine code does not ask by itself on this way.
                if kind == MEMORY {
                    // SAFETY: As above.
                    if unsafe { host_memory::<C>(&mut context) } == 0 {
                        continue;
                    }
                    kind = STOPPED;
                }
            }
            match kind {
                DONE => {
                    vm.program_result = ProgramResult::Ok(context.regs[0]);
                    break (context.pc - 1, None);
                }
                STOPPED => break (context.pc, None),
                NO_UNITS => break (context.pc, Some(EbpfError::ExceededMaxInstructions)),
                FAULT => break context.fault(),
                other => self.library.trapped("run", other),
            }
        };
        vm.due_insn_count = vm.previous_instruction_meter - context.units;
        vm.call_depth = context.call_off / FRAME;
        vm.registers[11] = pc;
        if let Some(error) = error {
            vm.program_result = ProgramResult::Err(error);
        }
        if counting {
            COUNTS.ended.fetch_add(1, Relaxed);
        }
    }

    /// Goes on where the units do not last to the next jump.
    #[cold]
    #[inline(never)]
    fn end(&self, context: &mut Context) -> i32 {
        THREAD.with(|_| ());
        // SAFETY: As in `run`.
        unsafe { (self.library.run)(&self.image, self.words.as_ptr(), self.words.len(), context) }
    }
}

impl Context {
    /// Shows the machine code the memory that it may use without asking: whole regions, each for the addresses it
    /// has in the mapping. Everything else is a question for `host_memory`.
    fn open_windows(&mut self, regions: &[MemoryRegion], slot: u64) {
        // SAFETY: `run` keeps it until the machine code is done.
        let home = unsafe { &mut *self.home };
        let pieces: *mut Piece = if regions.len() <= home.few.len() {
            home.few.as_mut_ptr().cast()
        } else {
            home.many.clear();
            home.many.reserve(regions.len());
            home.many.as_mut_ptr()
        };
        let mut count = 0;
        self.close_windows();
        self.area_len = [0; 4];
        self.area_store_len = [0; 4];
        for region in regions {
            let at = region.vm_addr_range().start;
            let (base, length, writable) = match region.host_buffer() {
                HostBuffer::Immutable(host) => (host.cast::<u8>() as u64, host.len() as u64, 0),
                HostBuffer::Mutable(host) => (host.cast::<u8>() as u64, host.len() as u64, u64::MAX),
            };
            if length == 0 || (at & slot).saturating_add(length - 1) > slot {
                continue;
            }
            // SAFETY: There is room for all regions.
            unsafe {
                pieces.add(count).write(Piece {
                    at,
                    length,
                    room: 0,
                    writable: writable & 1,
                    base,
                    space: 0,
                });
            }
            count += 1;
            let area = (at >> ebpf::VIRTUAL_ADDRESS_BITS) as usize;
            if area < 4 && at as u32 == 0 {
                self.area_len[area] = length;
                self.area_store_len[area] = length & writable;
                self.area_base[area] = base.wrapping_sub(at);
            }
        }
        self.pieces_ptr = pieces;
        self.pieces_len = count as u64;
        // The machine code does not ask whether it may write to the stack.
        self.stack_limit = self.area_store_len[2].saturating_sub(7);
        self.stack_base = self.area_base[2];
        self.open = 1;
    }

    /// From now on the machine code has to ask before it uses any memory.
    fn close_windows(&mut self) {
        self.stack_limit = 0;
        self.near_limit = 0;
        self.near_store_limit = 0;
        self.open = 0;
    }

    /// The place and the error for the rule that the program broke.
    #[cold]
    #[inline(never)]
    fn fault(&self) -> (u64, Option<EbpfError>) {
        // `pc` is the place behind the instruction. A call to somewhere else has that place in its line.
        let (behind, error) = match self.fault_code {
            2 => (self.pc, EbpfError::CallDepthExceeded),
            3 => (self.pc, EbpfError::DivideByZero),
            4 => (self.pc, EbpfError::DivideOverflow),
            5 => (self.pc, EbpfError::ExecutionOverrun),
            6 => {
                let last = (self.call_off / FRAME) as usize - 1;
                // SAFETY: The machine code has written this line just before.
                let line = unsafe { &(*self.call_stack.as_ptr())[last] };
                (line[5], EbpfError::CallOutsideTextSegment)
            }
            7 => (self.pc, EbpfError::UnsupportedInstruction),
            other => panic!("Blood Client's JIT ended with the unknown fault {}", other),
        };
        (behind - 1, Some(error))
    }
}

/// The machine code asks for the system call at the place `exit_aux`.
unsafe extern "C" fn host_call<C: ContextObject>(context: *mut Context) -> u64 {
    // SAFETY: `run` has filled this in, and waits for the machine code.
    let (context, vm, program) = unsafe {
        let context = &mut *context;
        let vm = &mut *context.vm.cast::<EbpfVm<C>>();
        let program = &*context.program;
        (context, vm, program)
    };
    vm.due_insn_count = vm.previous_instruction_meter - context.units;
    vm.call_depth = context.call_off / FRAME;
    // SAFETY: `compile` took this from the registry of the same loader.
    let function = unsafe {
        transmute::<usize, BuiltinFunction<C>>(program.syscalls[context.exit_aux as usize])
    };
    function(
        vm.encrypted_host_address(),
        context.regs[1],
        context.regs[2],
        context.regs[3],
        context.regs[4],
        context.regs[5],
    );
    vm.due_insn_count = 0;
    context.units = vm.previous_instruction_meter;
    // The memory of the VM may be somewhere else now.
    context.close_windows();
    match &vm.program_result {
        ProgramResult::Ok(value) => {
            context.regs[0] = *value;
            0
        }
        ProgramResult::Err(_) => {
            context.pc -= 1;
            1
        }
    }
}

/// The instruction at `pc` wants to use the memory at `exit_aux`, and that is in none of the windows.
#[cold]
unsafe extern "C" fn host_memory<C: ContextObject>(context: *mut Context) -> u64 {
    // SAFETY: `run` has filled this in, and waits for the machine code.
    let (context, vm, program) = unsafe {
        let context = &mut *context;
        let vm = &mut *context.vm.cast::<EbpfVm<C>>();
        let program = &*context.program;
        (context, vm, program)
    };
    if context.open == 0 {
        // Nobody has looked since the last system call. The instruction is paid again when it comes again.
        context.open_windows(vm.memory().get_regions(), program.slot);
        context.units += 1;
        return 0;
    }
    vm.due_insn_count = vm.previous_instruction_meter - context.units;
    vm.call_depth = context.call_off / FRAME;
    let address = context.exit_aux;
    let word = program.words[context.pc as usize];
    let number = (word as i64 >> 32) as u64;
    let source = context.regs[(word >> 12) as usize & 15];
    let is_load = matches!(
        word as u8,
        ebpf::LD_B_REG | ebpf::LD_H_REG | ebpf::LD_W_REG | ebpf::LD_DW_REG
    );
    let done = match word as u8 {
        ebpf::LD_B_REG => load::<u8, C>(vm, address),
        ebpf::LD_H_REG => load::<u16, C>(vm, address),
        ebpf::LD_W_REG => load::<u32, C>(vm, address),
        ebpf::LD_DW_REG => load::<u64, C>(vm, address),
        ebpf::ST_B_IMM => store::<u8, C>(vm, number as u8, address),
        ebpf::ST_H_IMM => store::<u16, C>(vm, number as u16, address),
        ebpf::ST_W_IMM => store::<u32, C>(vm, number as u32, address),
        ebpf::ST_DW_IMM => store::<u64, C>(vm, number, address),
        ebpf::ST_B_REG => store::<u8, C>(vm, source as u8, address),
        ebpf::ST_H_REG => store::<u16, C>(vm, source as u16, address),
        ebpf::ST_W_REG => store::<u32, C>(vm, source as u32, address),
        ebpf::ST_DW_REG => store::<u64, C>(vm, source, address),
        other => panic!("{:#x} at {} reaches for no memory", other, context.pc),
    };
    context.units = vm.previous_instruction_meter - vm.due_insn_count;
    let Some(loaded) = done else {
        return 1;
    };
    if is_load {
        context.regs[(word >> 8) as usize & 15] = loaded;
    }
    context.pc += 1;
    // The access violation handler may have changed the regions.
    context.open_windows(vm.memory().get_regions(), program.slot);
    0
}

/// `translate_memory_access!` of interpreter.rs for a load. `None` if it ends the program: `vm` has the error then.
fn load<T: Pod + Into<u64>, C: ContextObject>(vm: &mut EbpfVm<C>, address: u64) -> Option<u64> {
    if let Some(value) = vm.memory().load_first_attempt::<T>(address) {
        return Some(value);
    }
    let encrypted_vm = vm.encrypted_host_address();
    vm.memory()
        .load_second_attempt::<T, C>(address, encrypted_vm);
    second_attempt(vm)
}

/// The same for a store.
fn store<T: Pod, C: ContextObject>(vm: &mut EbpfVm<C>, value: T, address: u64) -> Option<u64> {
    if vm.memory().store_first_attempt::<T>(value, address) {
        return Some(0);
    }
    let encrypted_vm = vm.encrypted_host_address();
    vm.memory()
        .store_second_attempt::<T, C>(value, address, encrypted_vm);
    second_attempt(vm)
}

fn second_attempt<C: ContextObject>(vm: &mut EbpfVm<C>) -> Option<u64> {
    vm.due_insn_count = 0;
    match &vm.program_result {
        ProgramResult::Ok(value) => Some(*value),
        ProgramResult::Err(_) => None,
    }
}

/// What the JIT did in this process, whichever it is.
struct Counts {
    /// Programs that `Executable::jit_compile` compiled.
    compiled: AtomicU64,
    /// Programs that it refused.
    refused: AtomicU64,
    /// Runs that `JitProgram::invoke` was asked for.
    runs: AtomicU64,
    /// Runs in which Blood Client's machine code did something.
    started: AtomicU64,
    /// Runs that ended there, or in a function that the machine code asked its host for.
    ended: AtomicU64,
    /// The threads that asked for runs. Rust gives every test a thread with the name of the test.
    tests: Mutex<BTreeSet<String>>,
}

/// Whether somebody wants to know. Nothing is counted otherwise, so that the counts cost no time in a benchmark.
static COUNTING: AtomicBool = AtomicBool::new(false);

static COUNTS: Counts = Counts {
    compiled: AtomicU64::new(0),
    refused: AtomicU64::new(0),
    runs: AtomicU64::new(0),
    started: AtomicU64::new(0),
    ended: AtomicU64::new(0),
    tests: Mutex::new(BTreeSet::new()),
};

/// Counts a program that was compiled or refused. The first one has the counts written down when the process ends,
/// at the end of the file in `SBPF_JIT_COUNTS`.
pub(crate) fn count<T>(compiled: Result<T, EbpfError>) -> Result<T, EbpfError> {
    static AT_EXIT: OnceLock<()> = OnceLock::new();
    AT_EXIT.get_or_init(|| {
        if std::env::var_os("SBPF_JIT_COUNTS").is_some() {
            COUNTING.store(true, Relaxed);
            unsafe { libc::atexit(write_counts) };
        }
    });
    let counter = if compiled.is_ok() {
        &COUNTS.compiled
    } else {
        &COUNTS.refused
    };
    counter.fetch_add(1, Relaxed);
    compiled
}

/// Counts a run of either JIT, if somebody wants to know.
#[inline(always)]
pub(crate) fn count_run() -> bool {
    let counting = COUNTING.load(Relaxed);
    if counting {
        count_run_of_thread();
    }
    counting
}

#[cold]
#[inline(never)]
fn count_run_of_thread() {
    thread_local! {
        static SEEN: Cell<bool> = const { Cell::new(false) };
    }
    COUNTS.runs.fetch_add(1, Relaxed);
    if !SEEN.replace(true) {
        let thread = std::thread::current();
        let name = thread.name().unwrap_or("a thread without a name");
        COUNTS.tests.lock().unwrap().insert(name.to_string());
    }
}

extern "C" fn write_counts() {
    let Some(path) = std::env::var_os("SBPF_JIT_COUNTS") else {
        return;
    };
    let mut lines = format!(
        "counts {} {} {} {} {}\n",
        COUNTS.compiled.load(Relaxed),
        COUNTS.refused.load(Relaxed),
        COUNTS.runs.load(Relaxed),
        COUNTS.started.load(Relaxed),
        COUNTS.ended.load(Relaxed),
    );
    if let Ok(tests) = COUNTS.tests.lock() {
        for test in tests.iter() {
            lines.push_str(&format!("test {}\n", test));
        }
    }
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = file.write_all(lines.as_bytes());
    }
}
