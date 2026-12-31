//! Breaks programs, and holds Blood Client's loader against that of this crate. `loader.sh` puts this file into the crate as
//! an example. The other side, in Blood, is in that script.
//!
//!     break <batch> <seed> <count> <program>...   programs that are broken at some places
//!     turn <batch> <program>...                   programs with one bit turned over, or cut off, everywhere
//!     compare <batch> <ours> <numbers>            loads them with this crate, and compares with what ours made of them
//!
//! In a batch every program has its length in front of it, four bytes, and one byte that is 1 if it is being deployed.
use solana_sbpf::{
    declare_builtin_function,
    elf::Executable,
    program::{BuiltinProgram, SBPFVersion},
    test_utils::TestContextObject,
    verifier::RequisiteVerifier,
    vm::Config,
};
use std::{collections::BTreeMap, collections::BTreeSet, env, fs, process, sync::Arc};

declare_builtin_function!(
    Nothing,
    fn rust(
        _context: &mut TestContextObject,
        _a: u64,
        _b: u64,
        _c: u64,
        _d: u64,
        _e: u64,
    ) -> Result<u64, Box<dyn std::error::Error>> {
        Ok(0)
    }
);

/// The system calls that mainnet has.
const SYSTEM_CALLS: &str = "abort sol_panic_ sol_log_ sol_log_64_ sol_log_pubkey sol_log_compute_units_ sol_log_data \
    sol_create_program_address sol_try_find_program_address sol_sha256 sol_keccak256 sol_sha512 sol_secp256k1_recover \
    sol_curve_validate_point sol_curve_group_op sol_curve_multiscalar_mul sol_curve_decompress sol_curve_pairing_map \
    sol_get_clock_sysvar sol_get_epoch_schedule_sysvar sol_get_rent_sysvar sol_get_last_restart_slot \
    sol_get_epoch_rewards_sysvar sol_get_sysvar sol_get_epoch_stake sol_memcpy_ sol_memmove_ sol_memset_ sol_memcmp_ \
    sol_get_processed_sibling_instruction sol_get_stack_height sol_set_return_data sol_get_return_data \
    sol_invoke_signed_c sol_invoke_signed_rust sol_alloc_free_ sol_alt_bn128_group_op sol_alt_bn128_compression \
    sol_poseidon";

type Loader = Arc<BuiltinProgram<TestContextObject>>;

/// The loader with the settings of Agave, for a program that runs, or for one that is being deployed.
fn loader(deploys: bool) -> Loader {
    let mut loader = BuiltinProgram::<TestContextObject>::new_loader(Config {
        enabled_sbpf_versions: SBPFVersion::V0..=SBPFVersion::V3,
        reject_broken_elfs: deploys,
        ..Config::default()
    });
    for name in SYSTEM_CALLS.split_whitespace() {
        if !deploys || name != "sol_alloc_free_" {
            loader.register_definition::<Nothing>(name).unwrap();
        }
    }
    Arc::new(loader)
}

/// What came of a program, the number of the error first, and what to call it.
fn load(elf: &[u8], loader: &Loader) -> (Vec<u64>, String) {
    let hash = |bytes: &mut dyn Iterator<Item = u8>| {
        bytes.fold(0xcbf29ce484222325u64, |h, b| {
            (h ^ b as u64).wrapping_mul(0x100000001b3)
        })
    };
    let executable = match Executable::<TestContextObject>::load(elf, loader.clone()) {
        Ok(executable) => executable,
        Err(error) => {
            let name = format!("{error:?}");
            let number = error.discriminant() + 1;
            return (
                vec![number, 0, 0, 0, 0, 0],
                name.split('(').next().unwrap().into(),
            );
        }
    };
    let checked = executable.verify::<RequisiteVerifier>().is_ok();
    let (address, text) = executable.get_text_bytes();
    let functions: BTreeSet<u64> = executable
        .get_function_registry()
        .iter()
        .map(|(_, (_, place))| place as u64)
        .collect();
    let numbers = vec![
        (checked as u64) << 8,
        hash(&mut executable.get_ro_section().iter().copied()),
        text.len() as u64 / 8,
        address - (1 << 32),
        executable.get_entrypoint_instruction_offset() as u64,
        hash(&mut functions.iter().flat_map(|place| place.to_le_bytes())),
    ];
    let name = if checked {
        "loads, and passes the verifier"
    } else {
        "loads, but does not pass the verifier"
    };
    (numbers, name.into())
}

struct Dice(u64);

impl Dice {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e3779b97f4a7c15);
        let z = (self.0 ^ (self.0 >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        let z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
        z ^ (z >> 31)
    }

    fn below(&mut self, most: u64) -> u64 {
        self.next() % most.max(1)
    }

    fn one<T: Copy>(&mut self, of: &[T]) -> T {
        of[self.below(of.len() as u64) as usize]
    }
}

/// Reads a number of `size` bytes, 0 if it is not there.
fn get(elf: &[u8], at: u64, size: usize) -> u64 {
    let end = at.saturating_add(size as u64);
    if end > elf.len() as u64 {
        return 0;
    }
    let mut bytes = [0u8; 8];
    bytes[..size].copy_from_slice(&elf[at as usize..end as usize]);
    u64::from_le_bytes(bytes)
}

fn put(elf: &mut [u8], at: u64, size: usize, x: u64) {
    let end = at.saturating_add(size as u64);
    if end <= elf.len() as u64 {
        elf[at as usize..end as usize].copy_from_slice(&x.to_le_bytes()[..size]);
    }
}

/// A part of the file that the loader reads, and the length of one line of it.
#[derive(Clone, Copy)]
struct Part {
    kind: u64,
    at: u64,
    length: u64,
    line: u64,
    address: u64,
}

const HEAD: u64 = 100;
const SEGMENTS: u64 = 101;
const SECTIONS: u64 = 102;
const TEXT: u64 = 1;
const NAMES: u64 = 3;
const DYNAMIC: u64 = 6;
const PLACES: u64 = 9;
const SYMBOLS: u64 = 11;

fn parts(elf: &[u8]) -> Vec<Part> {
    let mut parts = vec![];
    let mut add = |kind, at: u64, length: u64, line, address| {
        if length > 0 && at.saturating_add(length) <= elf.len() as u64 {
            parts.push(Part {
                kind,
                at,
                length,
                line,
                address,
            });
        }
    };
    add(HEAD, 0, 64, 64, 0);
    add(SEGMENTS, get(elf, 32, 8), 56 * get(elf, 56, 2), 56, 0);
    let (sections, count) = (get(elf, 40, 8), get(elf, 60, 2));
    add(SECTIONS, sections, 64 * count, 64, 0);
    for i in 0..count {
        let line = sections.wrapping_add(64 * i);
        let field = |at: u64, size| get(elf, line.wrapping_add(at), size);
        let runs = field(8, 8) & 4 != 0;
        let (address, at, length) = (field(16, 8), field(24, 8), field(32, 8));
        match field(4, 4) {
            TEXT if runs => add(TEXT, at, length, 8, address),
            NAMES => add(NAMES, at, length, 1, address),
            kind @ (DYNAMIC | PLACES) => add(kind, at, length, 16, address),
            SYMBOLS => add(SYMBOLS, at, length, 24, address),
            _ => {}
        }
    }
    parts
}

/// A number that a loader may stumble over.
fn odd_number(dice: &mut Dice, elf: &[u8]) -> u64 {
    let length = elf.len() as u64;
    match dice.below(6) {
        0 => dice.below(12),
        1 => dice.one(&[16, 17, 18, 19, 24, 56, 63, 64, 65, 120, 247, 263]),
        2 => length.wrapping_add(dice.one(&[-16i64, -8, -4, -1, 0, 1, 4, 8, 16]) as u64),
        3 => (1u64 << 32).wrapping_add(dice.one(&[-8i64, -1, 0, 1, 8]) as u64),
        4 => dice.one(&[
            u64::MAX,
            u64::MAX - 3,
            u64::MAX - 7,
            i64::MAX as u64,
            1 << 63,
            1 << 33,
            u32::MAX as u64,
            1 << 31,
        ]),
        _ => {
            let at = dice.below(length);
            dice.one(&[at, at & !7, get(elf, at & !7, 8)])
        }
    }
}

/// Changes the places that have to be filled in, and the functions that they speak of.
fn relink(dice: &mut Dice, elf: &mut [u8], parts: &[Part]) {
    let last = |kind| parts.iter().rev().find(|part| part.kind == kind).copied();
    let (Some(symbols), Some(places), Some(text)) = (last(SYMBOLS), last(PLACES), last(TEXT))
    else {
        return;
    };
    let entry = parts
        .iter()
        .filter(|part| part.kind == NAMES)
        .find_map(|names| {
            let bytes = &elf[names.at as usize..][..names.length as usize];
            bytes.windows(11).position(|name| name == b"entrypoint\0")
        });
    let (symbol_count, place_count) = (symbols.length / 24, places.length / 16);
    let somewhere = |dice: &mut Dice| dice.below(text.length) & !7;

    if let (Some(name), true, 0) = (entry, symbol_count > 1 && place_count > 1, dice.below(3)) {
        // Two functions of the one name that counts, at two places. What stands around them may be wrong too.
        let symbol = dice.below(symbol_count - 1);
        let place = dice.below(place_count - 1);
        for (symbol, place) in [
            (symbol, place),
            (
                symbol + 1 + dice.below(symbol_count - symbol - 1),
                place + 1 + dice.below(place_count - place - 1),
            ),
        ] {
            let line = symbols.at + 24 * symbol;
            put(elf, line, 4, name as u64);
            put(elf, line + 4, 1, 0x12);
            let to = text.address.wrapping_add(dice.below(text.length));
            put(elf, line + 8, 8, to);
            put(elf, places.at + 16 * place, 8, text.at + somewhere(dice));
            put(elf, places.at + 16 * place + 8, 8, symbol << 32 | 10);
        }
        if dice.below(2) == 0 {
            let line = places.at + 16 * dice.below(place_count);
            put(elf, line + 8, 4, dice.below(20));
        }
        return;
    }
    for _ in 0..1 + dice.below(3) {
        let symbol = dice.below(symbol_count + 1);
        if symbol < symbol_count && dice.below(2) == 0 {
            let line = symbols.at + 24 * symbol;
            if let (Some(name), 0) = (entry, dice.below(2)) {
                put(elf, line, 4, name as u64);
            }
            put(elf, line + 4, 1, dice.one(&[2, 0x12, 0x10, 1]));
            let within = text.address.wrapping_add(dice.below(text.length));
            let odd = odd_number(dice, elf);
            let end = text.address.wrapping_add(text.length);
            let to = dice.one(&[within, within & !7, 0, end, odd]);
            put(elf, line + 8, 8, to);
        }
        let to = match dice.below(6) {
            0 => odd_number(dice, elf),
            1 => text.at + dice.below(text.length),
            _ => text.at + somewhere(dice),
        };
        let kind = dice.below(20);
        let kind = dice.one(&[1, 8, 8, 10, 10, 10, 0, kind]);
        let line = places.at + 16 * dice.below(place_count);
        put(elf, line, 8, to);
        put(elf, line + 8, 8, symbol << 32 | kind);
    }
}

/// Breaks one thing, by preference in the tables that the loader goes by.
fn hurt(dice: &mut Dice, elf: &mut Vec<u8>) {
    let parts = parts(elf);
    let length = elf.len() as u64;
    if parts.is_empty() {
        return;
    }
    let part = dice.one(&parts);
    let bit = |dice: &mut Dice, elf: &mut [u8], at: u64, length: u64| {
        elf[(at + dice.below(length)) as usize] ^= 1 << dice.below(8);
    };
    match dice.below(100) {
        0..=34 => {
            let size = dice.one(&[2, 4, 8, 8]);
            let at = part.at + dice.below(part.length / size) * size;
            let x = odd_number(dice, elf);
            put(elf, at, size as usize, x);
        }
        35..=54 => bit(dice, elf, part.at, part.length),
        55..=60 => bit(dice, elf, 0, length),
        61..=70 => {
            // One line over another, or each in the place of the other.
            let lines = part.length / part.line;
            let one = (part.at + dice.below(lines) * part.line) as usize;
            let other = (part.at + dice.below(lines) * part.line) as usize;
            let line = part.line as usize;
            let kept = elf[other..other + line].to_vec();
            elf.copy_within(one..one + line, other);
            if dice.below(2) == 0 {
                elf[one..one + line].copy_from_slice(&kept);
            }
        }
        71..=84 => relink(dice, elf, &parts),
        85..=88 => elf.truncate(dice.below(length + 1) as usize),
        89..=90 => elf.resize((length + dice.below(200)) as usize, dice.next() as u8),
        91..=93 => put(elf, 48, 4, dice.below(5)),
        _ => {
            // A call, to a place near by, far away, or to a name that never comes.
            let texts: Vec<Part> = parts.into_iter().filter(|part| part.kind == TEXT).collect();
            if texts.is_empty() {
                return;
            }
            let text = dice.one(&texts);
            let near = dice.below(text.length / 4) as i64 - text.length as i64 / 8;
            let any = dice.next() as i32 as i64;
            let to = dice.one(&[near, near, any, -1]) as i32 as u32 as u64;
            let at = text.at + (dice.below(text.length) & !7);
            put(elf, at, 8, 0x85 | to << 32);
        }
    }
}

fn push(batch: &mut Vec<u8>, elf: &[u8], deploys: bool) {
    batch.extend((elf.len() as u32).to_le_bytes());
    batch.push(deploys as u8);
    batch.extend(elf);
}

/// A program: a file as it is, or one of svm/fixtures, which has its length in front.
fn read_program(path: &str) -> Vec<u8> {
    let bytes = fs::read(path).unwrap_or_else(|error| panic!("{}: {}", path, error));
    if bytes.starts_with(b"\x7fELF") {
        return bytes;
    }
    let length = get(&bytes, 0, 4) as usize;
    bytes[4..4 + length].to_vec()
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    match args[0].as_str() {
        "break" => {
            let programs: Vec<Vec<u8>> = args[4..].iter().map(|path| read_program(path)).collect();
            let mut dice = Dice(args[2].parse().unwrap());
            let mut batch = vec![];
            for _ in 0..args[3].parse::<u64>().unwrap() {
                let mut elf = programs[dice.below(programs.len() as u64) as usize].clone();
                for _ in 0..dice.one(&[1, 1, 1, 2, 3, 4]) {
                    hurt(&mut dice, &mut elf);
                }
                let deploys = dice.one(&[false, false, true]);
                push(&mut batch, &elf, deploys);
            }
            fs::write(&args[1], batch).unwrap();
        }
        "turn" => {
            let mut batch = vec![];
            for path in &args[2..] {
                let elf = read_program(path);
                for deploys in [false, true] {
                    for bit in 0..8 * elf.len() {
                        let mut turned = elf.clone();
                        turned[bit / 8] ^= 1 << (bit % 8);
                        push(&mut batch, &turned, deploys);
                    }
                    (0..elf.len()).for_each(|length| push(&mut batch, &elf[..length], deploys));
                }
            }
            fs::write(&args[1], batch).unwrap();
        }
        "compare" => {
            let (batch, ours) = (fs::read(&args[1]).unwrap(), fs::read(&args[2]).unwrap());
            let mut ours = ours.as_chunks::<48>().0.iter();
            let loaders = [loader(false), loader(true)];
            let mut counts = BTreeMap::<String, u64>::new();
            // For how many programs in a row, whether they are being deployed, and what: the number of the error, 0 for a
            // program that runs, 255 for one whose text does not pass the verifier.
            let mut runs: Vec<(u16, u8, u8)> = vec![];
            let (mut at, mut number, mut different) = (0, 0, 0);
            while at < batch.len() {
                let end = at + 5 + get(&batch, at as u64, 4) as usize;
                let deploys = batch[at + 4];
                let (theirs, name) = load(&batch[at + 5..end], &loaders[deploys as usize]);
                let what = match theirs[0] {
                    0 => 255,
                    256 => 0,
                    number => number as u8,
                };
                match runs.last_mut() {
                    Some(run) if (run.1, run.2) == (deploys, what) && run.0 < u16::MAX => {
                        run.0 += 1
                    }
                    _ => runs.push((1, deploys, what)),
                }
                let ours: Option<Vec<u64>> = ours
                    .next()
                    .map(|line| (0..6).map(|i| get(line, 8 * i, 8)).collect());
                if ours.as_ref() != Some(&theirs) {
                    different += 1;
                    println!("0 DIFFERENT: program {number}, the crate says {name}, {theirs:x?}, ours {ours:x?}");
                }
                *counts.entry(name).or_default() += 1;
                (at, number) = (end, number + 1);
            }
            for (name, count) in counts {
                println!("{count} {name}");
            }
            let bytes = |run: &(u16, u8, u8)| [run.0 as u8, (run.0 >> 8) as u8, run.2];
            let numbers: Vec<u8> = runs.iter().flat_map(bytes).collect();
            fs::write(&args[3], numbers).unwrap();
            process::exit((different > 0 || ours.next().is_some()) as i32);
        }
        other => panic!("{}?", other),
    }
}
