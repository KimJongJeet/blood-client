//! Blood Client's sBPF JIT in the place of the JIT of this crate.
//!
//! `SBPF_JIT_BACKEND=blood` makes `Executable::jit_compile` and `JitProgram::invoke` use the three functions that
//! `libblood_svm.so` exports for this (`BLOOD_SVM_LIB` has its path). With `agave`, or without the variable, the JIT
//! of this crate does the work as ever.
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
    memory_region::MemoryRegion,
    program::{JitProgram, SBPFVersion},
    vm::{ContextObject, EbpfVm},
};
use std::{
    cell::Cell,
    collections::BTreeSet,
    ffi::{c_char, c_void, CStr, CString},
    io::Write,
    mem::{size_of, transmute, zeroed},
    sync::{
        atomic::{AtomicU64, Ordering::Relaxed},
        Mutex, OnceLock,
    },
};

/// `JitSpec` in `svm/jit_host.blood`.
#[repr(C)]
struct Spec {
    version: u64,
    entry: u64,
    text_at: u64,
    frame: u64,
    rodata_area: u64,
    deepest: u64,
}

/// `JitImage` in `svm/jit_host.blood`.
#[repr(C)]
#[derive(Default)]
struct Image {
    base: u64,
    map_len: u64,
    code_len: u64,
    table: u64,
    text_len: u64,
    text_at: u64,
    frame: u64,
    rodata_area: u64,
    ctx_size: u64,
}

/// `JitCtx` in `svm/jit_exec.blood`.
#[repr(C)]
struct Context {
    regs: [u64; 16],
    pc: u64,
    units: u64,
    call_depth: u64,
    entry_addr: u64,
    pc_table_ptr: u64,
    text_len: u64,
    text_at: u64,
    frame_size: u64,
    stack_ptr: u64,
    stack_len: u64,
    heap_ptr: u64,
    heap_len: u64,
    input_ptr: u64,
    input_len: u64,
    rodata_ptr: u64,
    rodata_len: u64,
    rodata_area: u64,
    near_at: u64,
    near_len: u64,
    near_base: u64,
    near_writable: u64,
    exit_kind: u64,
    fault_code: u64,
    exit_aux: u64,
    exit_aux2: u64,
    call_stack: [[u64; 8]; 64],
}

// What `blood_jit_compile` says.
const READY: i32 = 1;
const REFUSED: i32 = 2;

// What `blood_jit_run` says.
const DONE: i32 = 1;
const SYSCALL: i32 = 3;
const NO_UNITS: i32 = 4;
const MEMORY: i32 = 5;
const FAULT: i32 = 6;

type CompileFn = unsafe extern "C" fn(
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
type RunFn = unsafe extern "C" fn(
    image: *const Image,
    words: *const u64,
    words_len: usize,
    context: *mut Context,
) -> i32;
type FreeFn = unsafe extern "C" fn(image: *const Image) -> i32;
type ThreadEnterFn = unsafe extern "C" fn() -> i32;
type ThreadLeaveFn = unsafe extern "C" fn();
type LastTrapFn = unsafe extern "C" fn() -> *const c_char;

/// The functions of `libblood_svm.so`.
struct Library {
    compile: CompileFn,
    run: RunFn,
    free: FreeFn,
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
                compile: transmute::<*mut c_void, CompileFn>(symbol("blood_jit_compile")),
                run: transmute::<*mut c_void, RunFn>(symbol("blood_jit_run")),
                free: transmute::<*mut c_void, FreeFn>(symbol("blood_jit_free")),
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

/// A program that Blood Client's JIT compiled.
pub(crate) struct Program {
    library: &'static Library,
    image: Image,
    /// The text as the JIT reads it. It compiles the last instructions before the units run out from this.
    words: Vec<u64>,
}

impl Drop for Program {
    fn drop(&mut self) {
        let _ = THREAD.try_with(|_| ());
        // SAFETY: Nothing runs the machine code any more, `self` was the last one to hold it.
        let left = unsafe { (self.library.free)(&self.image) };
        debug_assert_eq!(left, 0);
    }
}

/// Compiles with Blood Client's JIT if `SBPF_JIT_BACKEND` asks for it.
pub(crate) fn compile<C: ContextObject>(
    executable: &Executable<C>,
) -> Option<Result<JitProgram, EbpfError>> {
    let library = library()?;
    Some(Program::new(library, executable).and_then(JitProgram::from_blood))
}

impl Program {
    fn new<C: ContextObject>(
        library: &'static Library,
        executable: &Executable<C>,
    ) -> Result<Self, EbpfError> {
        let config = executable.get_config();
        let sbpf_version = executable.get_sbpf_version();
        let (text_at, text) = executable.get_text_bytes();
        let mut functions: Vec<u64> = executable
            .get_function_registry()
            .iter()
            .map(|(number, (_name, place))| {
                (u64::from(number) << 32) | (place as u64).min(u64::from(u32::MAX))
            })
            .collect();
        functions.sort_unstable();
        let syscalls: Vec<u32> = executable
            .get_loader()
            .get_function_registry()
            .keys()
            .collect();
        let spec = Spec {
            version: match sbpf_version {
                SBPFVersion::V0 => 0,
                SBPFVersion::V1 => 1,
                SBPFVersion::V2 => 2,
                // At this commit version 4 has the instructions of version 3 (`SBPFVersion` in program.rs).
                SBPFVersion::V3 | SBPFVersion::V4 => 3,
                SBPFVersion::Reserved => return Err(EbpfError::UnsupportedInstruction),
            },
            entry: executable.get_entrypoint_instruction_offset() as u64,
            text_at,
            frame: if sbpf_version.manual_stack_frame_bump() {
                0
            } else {
                config.stack_frame_size as u64
            },
            rodata_area: if sbpf_version.enable_lower_rodata_vaddr() {
                ebpf::MM_RODATA_START >> ebpf::VIRTUAL_ADDRESS_BITS
            } else {
                ebpf::MM_BYTECODE_START >> ebpf::VIRTUAL_ADDRESS_BITS
            },
            deepest: config.max_call_depth as u64,
        };
        let mut words = vec![0; text.len() / ebpf::INSN_SIZE + 1];
        let mut image = Image::default();
        THREAD.with(|_| ());
        // SAFETY: All pointers are of live memory of that length, and the library keeps none of them.
        let said = unsafe {
            (library.compile)(
                text.as_ptr(),
                text.len(),
                functions.as_ptr(),
                functions.len(),
                syscalls.as_ptr(),
                syscalls.len(),
                &spec,
                words.as_mut_ptr(),
                words.len(),
                &mut image,
            )
        };
        match said {
            READY => {
                assert_eq!(image.ctx_size as usize, size_of::<Context>());
                Ok(Self {
                    library,
                    image,
                    words,
                })
            }
            REFUSED => Err(EbpfError::UnsupportedInstruction),
            other => library.trapped("compile", other),
        }
    }

    /// The length of the machine code in bytes.
    pub(crate) fn machine_code_length(&self) -> usize {
        self.image.code_len as usize
    }

    /// What `Interpreter::step` does until the program ends, done by the machine code.
    pub(crate) fn run<C: ContextObject>(&self, vm: &mut EbpfVm<C>, registers: [u64; 12]) {
        count_run();
        THREAD.with(|_| ());
        // SAFETY: Zeros are a value of every field.
        let mut context: Context = unsafe { zeroed() };
        context.regs[..11].copy_from_slice(&registers[..11]);
        context.pc = registers[11];
        // The region of the input that the program reached for last.
        let mut near = None;
        let mut started = false;
        // The place of the instruction that ends the run, and with which error, if `vm` does not have it already.
        let (pc, error) = loop {
            context.units = vm
                .previous_instruction_meter
                .saturating_sub(vm.due_insn_count);
            context.call_depth = vm.call_depth;
            self.open_windows(&mut context, vm.memory().get_regions(), near);
            // SAFETY: The windows are parts of regions of the VM's memory mapping, which nobody else uses while the
            // program runs.
            let kind = unsafe {
                (self.library.run)(
                    &self.image,
                    self.words.as_ptr(),
                    self.words.len(),
                    &mut context,
                )
            };
            if !started && kind != 0 {
                started = true;
                COUNTS.started.fetch_add(1, Relaxed);
            }
            vm.due_insn_count = vm.previous_instruction_meter - context.units;
            vm.call_depth = context.call_depth;
            match kind {
                DONE => {
                    vm.program_result = ProgramResult::Ok(context.regs[0]);
                    break (context.pc - 1, None);
                }
                NO_UNITS => break (context.pc, Some(EbpfError::ExceededMaxInstructions)),
                SYSCALL => {
                    let number = context.exit_aux as u32;
                    let Some((_name, (function, _codegen))) =
                        vm.loader.get_function_registry().lookup_by_key(number)
                    else {
                        panic!("the program called {:#x}, which is not registered", number);
                    };
                    vm.registers[0..6].copy_from_slice(&context.regs[0..6]);
                    vm.invoke_function(function);
                    vm.due_insn_count = 0;
                    match &vm.program_result {
                        ProgramResult::Ok(value) => context.regs[0] = *value,
                        ProgramResult::Err(_) => break (context.pc - 1, None),
                    }
                }
                MEMORY => {
                    let address = context.exit_aux;
                    let word = self.words[context.pc as usize];
                    let value = context.exit_aux2;
                    let done = match word as u8 {
                        ebpf::LD_B_REG => load::<u8, C>(vm, address),
                        ebpf::LD_H_REG => load::<u16, C>(vm, address),
                        ebpf::LD_W_REG => load::<u32, C>(vm, address),
                        ebpf::LD_DW_REG => load::<u64, C>(vm, address),
                        ebpf::ST_B_IMM | ebpf::ST_B_REG => store::<u8, C>(vm, value as u8, address),
                        ebpf::ST_H_IMM | ebpf::ST_H_REG => {
                            store::<u16, C>(vm, value as u16, address)
                        }
                        ebpf::ST_W_IMM | ebpf::ST_W_REG => {
                            store::<u32, C>(vm, value as u32, address)
                        }
                        ebpf::ST_DW_IMM | ebpf::ST_DW_REG => store::<u64, C>(vm, value, address),
                        other => panic!("{:#x} at {} reaches for no memory", other, context.pc),
                    };
                    let Some(loaded) = done else {
                        break (context.pc, None);
                    };
                    if matches!(
                        word as u8,
                        ebpf::LD_B_REG | ebpf::LD_H_REG | ebpf::LD_W_REG | ebpf::LD_DW_REG
                    ) {
                        context.regs[(word >> 8) as usize & 15] = loaded;
                    }
                    context.pc += 1;
                    near = vm
                        .memory()
                        .find_region(address)
                        .map(|(index, _region)| index);
                }
                FAULT => {
                    // The place behind the instruction. A call to somewhere else has that place in its frame.
                    let (pc, error) = match context.fault_code {
                        2 => (context.pc - 1, EbpfError::CallDepthExceeded),
                        3 => (context.pc - 1, EbpfError::DivideByZero),
                        4 => (context.pc - 1, EbpfError::DivideOverflow),
                        5 => (context.pc - 1, EbpfError::ExecutionOverrun),
                        6 => (
                            context.call_stack[context.call_depth as usize - 1][5] - 1,
                            EbpfError::CallOutsideTextSegment,
                        ),
                        7 => (context.pc - 1, EbpfError::UnsupportedInstruction),
                        other => {
                            panic!("Blood Client's JIT ended with the unknown fault {}", other)
                        }
                    };
                    break (pc, Some(error));
                }
                other => self.library.trapped("run", other),
            }
        };
        vm.registers[11] = pc;
        if let Some(error) = error {
            vm.program_result = ProgramResult::Err(error);
        }
        COUNTS.ended.fetch_add(1, Relaxed);
    }

    /// Shows the machine code the memory that it may use without asking: whole regions, each for the addresses it
    /// has in the mapping. Everything else is a `MEMORY` stop.
    fn open_windows(&self, context: &mut Context, regions: &[MemoryRegion], near: Option<usize>) {
        context.stack_len = 0;
        context.heap_len = 0;
        context.rodata_len = 0;
        context.near_len = 0;
        context.near_writable = 0;
        for (index, region) in regions.iter().enumerate() {
            let at = region.vm_addr_range().start;
            let host = region.host_buffer();
            let (pointer, length) = (host.ptr().cast::<u8>() as u64, host.len() as u64);
            if at == ebpf::MM_STACK_START {
                // The machine code does not ask whether it may write to the stack or the heap.
                if host.is_mutable() {
                    (context.stack_ptr, context.stack_len) = (pointer, length);
                }
            } else if at == ebpf::MM_HEAP_START {
                if host.is_mutable() {
                    (context.heap_ptr, context.heap_len) = (pointer, length);
                }
            } else if at == self.image.rodata_area << ebpf::VIRTUAL_ADDRESS_BITS {
                (context.rodata_ptr, context.rodata_len) = (pointer, length);
            }
            if at >> ebpf::VIRTUAL_ADDRESS_BITS
                == ebpf::MM_INPUT_START >> ebpf::VIRTUAL_ADDRESS_BITS
                && (near == Some(index) || context.near_len == 0)
            {
                (context.input_ptr, context.input_len) = (pointer, length);
                context.near_at = at - ebpf::MM_INPUT_START;
                context.near_len = length;
                context.near_writable = u64::from(host.is_mutable());
            }
        }
    }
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

/// Counts a run of either JIT.
pub(crate) fn count_run() {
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
