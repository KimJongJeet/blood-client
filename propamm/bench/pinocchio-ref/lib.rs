//! Honest 1:1 idiomatic Pinocchio (`no_std`, zero-copy) reference port of Blood Prop-AMM.
//!
//! Implements the exact same 96-byte packed `PropPool` state layout, 3 instructions
//! (`init_pool`, `update_quote`, `swap`), Q32.32 skewed quote pricing (zero division loops),
//! `Clock` freshness enforcement, vault pair commitment hash, and post-CPI vault solvency checks.
//!
//! Note: Unlike Blood's sealed `linear struct` witnesses (`SignerWitness`, `OwnerChecked`,
//! `OracleFreshWitness`, `VaultPairDisjoint`, `SolvencyObligation -> VaultBalanced`) and nominal
//! refined types (`SpreadBps`, `SkewBps`), Rust cannot enforce linear must-consume obligations
//! across control-flow paths at compile time; all invariants here are enforced via manual checks.
#![no_std]

use pinocchio::{
    account_info::AccountInfo,
    instruction::{Seed, Signer},
    program_error::ProgramError,
    pubkey::{find_program_address, Pubkey},
    sysvars::{clock::Clock, Sysvar},
    ProgramResult,
};
use pinocchio_token::instructions::Transfer;

const POOL_MAGIC: u32 = 0x504f_5250; // "PROP"
const POOL_VERSION: u8 = 1;
const POOL_LEN: usize = 96;
const MAX_SPREAD_BPS: u16 = 500;
const MAX_SKEW_BPS: u16 = 2_000;
const ONE_Q32: u64 = 1u64 << 32;
const BPS_Q32_UP: u64 = 429_497;
const SKEW_MUL_SAFE: u64 = 9_223_372_036_854_775;

const TOKEN_PROGRAM_ID: Pubkey = [
    0x06, 0xdd, 0xf6, 0xe1, 0xd7, 0x65, 0xa1, 0x93, 0xd9, 0xcb, 0xe1, 0x46, 0xce, 0xeb, 0x79, 0xac,
    0x1c, 0xb4, 0x85, 0xed, 0x5f, 0x5b, 0x37, 0x91, 0x3a, 0x8c, 0xf5, 0x85, 0x7e, 0xff, 0x00, 0xa9,
];

/// Exact 96-byte packed Prop-AMM pool account layout (1:1 with `propamm/state.blood`).
#[repr(C)]
#[derive(Clone, Copy)]
pub struct PropPool {
    pub magic: u32,
    pub version: u8,
    pub bump: u8,
    pub reserved: u16,
    pub authority: Pubkey,
    pub mid_price_q32: u64,
    pub bid_spread_bps: u16,
    pub ask_spread_bps: u16,
    pub skew_bps: u16,
    pub quote_flags: u16,
    pub valid_until_slot: u64,
    pub max_base_out: u64,
    pub vault_a_books: u64,
    pub vault_b_books: u64,
    pub vault_pair_hash: u64,
}

const _: () = assert!(core::mem::size_of::<PropPool>() == POOL_LEN);

#[repr(u32)]
enum Fault {
    BadInstruction = 1,
    BadAccountCount = 2,
    MissingSignature = 4,
    NotWritable = 5,
    BadOwner = 6,
    BadPool = 7,
    Unauthorized = 8,
    BadPrice = 9,
    BadSpread = 10,
    BadSkew = 11,
    BadFlags = 12,
    PoolPaused = 13,
    StaleOracle = 14,
    BadVault = 15,
    ExceedsMaxOut = 16,
    InsufficientLiquidity = 17,
    SlippageExceeded = 18,
    MathOverflow = 19,
    Insolvent = 20,
}

#[inline(always)]
fn err(f: Fault) -> ProgramError {
    ProgramError::Custom(f as u32)
}

pinocchio::entrypoint!(process_instruction);

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction_data: &[u8],
) -> ProgramResult {
    // Hot-path fast dispatch matching Blood's 2-account `update_quote_fast`.
    if accounts.len() == 2 && instruction_data.len() == 33 && instruction_data[0] == 1 {
        return update_quote(program_id, &accounts[0], &accounts[1], instruction_data);
    }
    match instruction_data.first().copied() {
        Some(0) => init_pool(program_id, accounts, instruction_data),
        Some(1) => {
            if accounts.len() != 2 || instruction_data.len() != 33 {
                return Err(err(Fault::BadInstruction));
            }
            update_quote(program_id, &accounts[0], &accounts[1], instruction_data)
        }
        Some(2) => swap(program_id, accounts, instruction_data),
        _ => Err(err(Fault::BadInstruction)),
    }
}

#[inline(always)]
fn read_u16_le(data: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([data[off], data[off + 1]])
}

#[inline(always)]
fn read_u64_le(data: &[u8], off: usize) -> u64 {
    u64::from_le_bytes([
        data[off],
        data[off + 1],
        data[off + 2],
        data[off + 3],
        data[off + 4],
        data[off + 5],
        data[off + 6],
        data[off + 7],
    ])
}

#[inline(always)]
fn hash_mix_key(mut h: u64, key: &Pubkey) -> u64 {
    const C: u64 = 0x9e37_79b9_7f4a_7c15;
    for chunk in 0..4 {
        let w = read_u64_le(key, chunk * 8);
        h = (h ^ w).wrapping_mul(C);
    }
    h
}

#[inline(always)]
fn hash_vault_pair(va: &Pubkey, vb: &Pubkey) -> u64 {
    let ha = hash_mix_key(0x9e37_79b9_7f4a_7c15, va);
    let hb = hash_mix_key(ha.rotate_left(17), vb);
    hb ^ (hb >> 31)
}

#[inline(always)]
fn token_amount(acct: &AccountInfo) -> Result<u64, ProgramError> {
    let data = acct.try_borrow_data()?;
    if data.len() != 165 {
        return Err(err(Fault::BadVault));
    }
    Ok(read_u64_le(&data, 64))
}

#[inline(always)]
fn update_quote(
    program_id: &Pubkey,
    pool_ai: &AccountInfo,
    authority_ai: &AccountInfo,
    ix: &[u8],
) -> ProgramResult {
    if !pool_ai.is_writable() {
        return Err(err(Fault::NotWritable));
    }
    if !authority_ai.is_signer() {
        return Err(err(Fault::MissingSignature));
    }
    if pool_ai.owner() != program_id {
        return Err(err(Fault::BadOwner));
    }
    let mut data = pool_ai.try_borrow_mut_data()?;
    if data.len() != POOL_LEN {
        return Err(err(Fault::BadPool));
    }
    // SAFETY: length checked == 96 and PropPool is repr(C) with 8-byte alignment in Solana input buffer.
    let pool = unsafe { &mut *(data.as_mut_ptr() as *mut PropPool) };
    if pool.magic != POOL_MAGIC {
        return Err(err(Fault::BadPool));
    }
    if &pool.authority != authority_ai.key() {
        return Err(err(Fault::Unauthorized));
    }

    let mid_price_q32 = read_u64_le(ix, 1);
    let bid_spread_bps = read_u16_le(ix, 9);
    let ask_spread_bps = read_u16_le(ix, 11);
    let skew_bps = read_u16_le(ix, 13);
    let quote_flags = read_u16_le(ix, 15);
    let valid_until_slot = read_u64_le(ix, 17);
    let max_base_out = read_u64_le(ix, 25);

    if mid_price_q32 < 2 {
        return Err(err(Fault::BadPrice));
    }
    if bid_spread_bps > MAX_SPREAD_BPS || ask_spread_bps > MAX_SPREAD_BPS {
        return Err(err(Fault::BadSpread));
    }
    if skew_bps > MAX_SKEW_BPS {
        return Err(err(Fault::BadSkew));
    }
    if quote_flags > 1 {
        return Err(err(Fault::BadFlags));
    }

    pool.mid_price_q32 = mid_price_q32;
    pool.bid_spread_bps = bid_spread_bps;
    pool.ask_spread_bps = ask_spread_bps;
    pool.skew_bps = skew_bps;
    pool.quote_flags = quote_flags;
    pool.valid_until_slot = valid_until_slot;
    pool.max_base_out = max_base_out;
    Ok(())
}

fn validate_vault(vault: &AccountInfo, expected_owner: &Pubkey) -> Result<(Pubkey, u64), ProgramError> {
    if vault.owner() != &TOKEN_PROGRAM_ID {
        return Err(err(Fault::BadVault));
    }
    let data = vault.try_borrow_data()?;
    if data.len() != 165 || data[108] != 1 {
        return Err(err(Fault::BadVault));
    }
    if &data[32..64] != expected_owner {
        return Err(err(Fault::BadVault));
    }
    if u32::from_le_bytes([data[72], data[73], data[74], data[75]]) != 0
        || u32::from_le_bytes([data[129], data[130], data[131], data[132]]) != 0
    {
        return Err(err(Fault::BadVault));
    }
    let mut mint = [0u8; 32];
    mint.copy_from_slice(&data[0..32]);
    Ok((mint, read_u64_le(&data, 64)))
}

fn init_pool(program_id: &Pubkey, accounts: &[AccountInfo], ix: &[u8]) -> ProgramResult {
    if accounts.len() != 5 {
        return Err(err(Fault::BadAccountCount));
    }
    if ix.len() != 33 {
        return Err(err(Fault::BadInstruction));
    }
    let [pool_ai, authority_ai, pda_ai, vault_a_ai, vault_b_ai] = accounts else {
        return Err(err(Fault::BadAccountCount));
    };
    if !pool_ai.is_signer() || !authority_ai.is_signer() {
        return Err(err(Fault::MissingSignature));
    }
    if !pool_ai.is_writable() {
        return Err(err(Fault::NotWritable));
    }
    if pool_ai.owner() != program_id {
        return Err(err(Fault::BadOwner));
    }
    if vault_a_ai.key() == vault_b_ai.key() {
        return Err(err(Fault::BadVault));
    }

    let (derived_pda, bump) = find_program_address(&[pool_ai.key()], program_id);
    if pda_ai.key() != &derived_pda {
        return Err(err(Fault::BadVault));
    }
    let (mint_a, bal_a) = validate_vault(vault_a_ai, &derived_pda)?;
    let (mint_b, bal_b) = validate_vault(vault_b_ai, &derived_pda)?;
    if mint_a == mint_b {
        return Err(err(Fault::BadVault));
    }

    let mid_price_q32 = read_u64_le(ix, 1);
    let bid_spread_bps = read_u16_le(ix, 9);
    let ask_spread_bps = read_u16_le(ix, 11);
    let skew_bps = read_u16_le(ix, 13);
    let quote_flags = read_u16_le(ix, 15);
    let valid_until_slot = read_u64_le(ix, 17);
    let max_base_out = read_u64_le(ix, 25);

    if mid_price_q32 < 2 {
        return Err(err(Fault::BadPrice));
    }
    if bid_spread_bps > MAX_SPREAD_BPS || ask_spread_bps > MAX_SPREAD_BPS {
        return Err(err(Fault::BadSpread));
    }
    if skew_bps > MAX_SKEW_BPS {
        return Err(err(Fault::BadSkew));
    }
    if quote_flags > 1 {
        return Err(err(Fault::BadFlags));
    }

    let mut data = pool_ai.try_borrow_mut_data()?;
    if data.len() != POOL_LEN {
        return Err(err(Fault::BadPool));
    }
    let pool = unsafe { &mut *(data.as_mut_ptr() as *mut PropPool) };
    if pool.magic != 0 {
        return Err(err(Fault::BadPool));
    }

    *pool = PropPool {
        magic: POOL_MAGIC,
        version: POOL_VERSION,
        bump,
        reserved: 0,
        authority: *authority_ai.key(),
        mid_price_q32,
        bid_spread_bps,
        ask_spread_bps,
        skew_bps,
        quote_flags,
        valid_until_slot,
        max_base_out,
        vault_a_books: bal_a,
        vault_b_books: bal_b,
        vault_pair_hash: hash_vault_pair(vault_a_ai.key(), vault_b_ai.key()),
    };
    Ok(())
}

#[inline(always)]
fn mul_q32(a: u64, b: u64, round_up: bool) -> Result<u64, ProgramError> {
    let prod = (a as u128) * (b as u128);
    let q = prod >> 32;
    if q > u64::MAX as u128 {
        return Err(err(Fault::MathOverflow));
    }
    let mut out = q as u64;
    if round_up && (prod & 0xffff_ffff) != 0 {
        out = out.checked_add(1).ok_or_else(|| err(Fault::MathOverflow))?;
    }
    Ok(out)
}

#[inline(always)]
fn compute_skew_bps(amount_in: u64, depth: u64, skew_bps: u64) -> u64 {
    if skew_bps == 0 {
        return 0;
    }
    if depth == 0 || amount_in >= depth {
        return skew_bps;
    }
    if amount_in > SKEW_MUL_SAFE {
        ((amount_in >> 12) * skew_bps) / (depth >> 12)
    } else {
        (amount_in * skew_bps) / depth
    }
}

fn swap(program_id: &Pubkey, accounts: &[AccountInfo], ix: &[u8]) -> ProgramResult {
    if accounts.len() != 8 {
        return Err(err(Fault::BadAccountCount));
    }
    if ix.len() != 18 {
        return Err(err(Fault::BadInstruction));
    }
    let [pool_ai, pda_ai, user_ai, user_in_ai, user_out_ai, vault_a_ai, vault_b_ai, token_ai] =
        accounts
    else {
        return Err(err(Fault::BadAccountCount));
    };

    let side = ix[1];
    if side > 1 {
        return Err(err(Fault::BadInstruction));
    }
    let amount_in = read_u64_le(ix, 2);
    let min_amount_out = read_u64_le(ix, 10);
    if amount_in == 0 {
        return Err(err(Fault::BadInstruction));
    }
    if !user_ai.is_signer() {
        return Err(err(Fault::MissingSignature));
    }
    if !pool_ai.is_writable()
        || !user_in_ai.is_writable()
        || !user_out_ai.is_writable()
        || !vault_a_ai.is_writable()
        || !vault_b_ai.is_writable()
    {
        return Err(err(Fault::NotWritable));
    }
    if pool_ai.owner() != program_id {
        return Err(err(Fault::BadOwner));
    }
    if token_ai.key() != &TOKEN_PROGRAM_ID || vault_a_ai.key() == vault_b_ai.key() {
        return Err(err(Fault::BadVault));
    }

    let slot = Clock::get()?.slot;
    let (bump, amount_out, new_a, new_b) = {
        let mut data = pool_ai.try_borrow_mut_data()?;
        if data.len() != POOL_LEN {
            return Err(err(Fault::BadPool));
        }
        let pool = unsafe { &mut *(data.as_mut_ptr() as *mut PropPool) };
        if pool.magic != POOL_MAGIC {
            return Err(err(Fault::BadPool));
        }
        if pool.quote_flags != 0 {
            return Err(err(Fault::PoolPaused));
        }
        if slot > pool.valid_until_slot {
            return Err(err(Fault::StaleOracle));
        }
        if hash_vault_pair(vault_a_ai.key(), vault_b_ai.key()) != pool.vault_pair_hash {
            return Err(err(Fault::BadVault));
        }
        if pool.mid_price_q32 < 2 {
            return Err(err(Fault::BadPrice));
        }
        let spread = if side == 0 { pool.bid_spread_bps } else { pool.ask_spread_bps };
        if spread > MAX_SPREAD_BPS {
            return Err(err(Fault::BadSpread));
        }
        if pool.skew_bps > MAX_SKEW_BPS {
            return Err(err(Fault::BadSkew));
        }

        let depth = if side == 0 { pool.vault_a_books } else { pool.vault_b_books };
        let total_bps = (spread as u64) + compute_skew_bps(amount_in, depth, pool.skew_bps as u64);
        let delta_q32 = total_bps * BPS_Q32_UP;

        let eff_rate_q32 = if side == 0 {
            mul_q32(pool.mid_price_q32, ONE_Q32 - delta_q32, false)?
        } else {
            let ask_q32 = mul_q32(pool.mid_price_q32, ONE_Q32 + delta_q32, true)?;
            if ask_q32 < 2 {
                return Err(err(Fault::MathOverflow));
            }
            1u64 + (0u64.wrapping_sub(ask_q32) / ask_q32)
        };

        let out = mul_q32(amount_in, eff_rate_q32, false)?;
        if out == 0 || out < min_amount_out {
            return Err(err(Fault::SlippageExceeded));
        }
        if side == 1 && out > pool.max_base_out {
            return Err(err(Fault::ExceedsMaxOut));
        }

        let (next_a, next_b) = if side == 0 {
            if out > pool.vault_b_books {
                return Err(err(Fault::InsufficientLiquidity));
            }
            (
                pool.vault_a_books.checked_add(amount_in).ok_or_else(|| err(Fault::MathOverflow))?,
                pool.vault_b_books - out,
            )
        } else {
            if out > pool.vault_a_books {
                return Err(err(Fault::InsufficientLiquidity));
            }
            (
                pool.vault_a_books - out,
                pool.vault_b_books.checked_add(amount_in).ok_or_else(|| err(Fault::MathOverflow))?,
            )
        };

        pool.vault_a_books = next_a;
        pool.vault_b_books = next_b;
        (pool.bump, out, next_a, next_b)
    };

    let (vault_in, vault_out) = if side == 0 {
        (vault_a_ai, vault_b_ai)
    } else {
        (vault_b_ai, vault_a_ai)
    };

    Transfer {
        from: user_in_ai,
        to: vault_in,
        authority: user_ai,
        amount: amount_in,
    }
    .invoke()?;

    let bump_slice = [bump];
    let seeds = [Seed::from(pool_ai.key().as_ref()), Seed::from(&bump_slice)];
    let signer = [Signer::from(&seeds)];
    Transfer {
        from: vault_out,
        to: user_out_ai,
        authority: pda_ai,
        amount: amount_out,
    }
    .invoke_signed(&signer)?;

    // Post-CPI solvency invariant check.
    if token_amount(vault_a_ai)? < new_a || token_amount(vault_b_ai)? < new_b {
        return Err(err(Fault::Insolvent));
    }
    Ok(())
}
