//! Honest 1:1 idiomatic Anchor (`#[account(zero_copy)]`) reference port of Blood Prop-AMM.
//!
//! Implements the exact same 96-byte packed state semantics (`authority`, `mid_price_q32`,
//! `bid_spread_bps`, `ask_spread_bps`, `skew_bps`, `valid_until_slot`, `max_base_out`,
//! `vault_a_books`, `vault_b_books`, `vault_pair_hash`), 3 instructions (`init_pool`,
//! `update_quote`, `swap`), Q32.32 skewed quote pricing (zero division loops), `Clock`
//! freshness check, and post-CPI vault solvency conservation check.
//!
//! Note: Anchor prefixes every account with an 8-byte discriminator (making on-chain account
//! size 104 bytes with an 8-byte discriminator vs Blood's inline 4-byte `"PROP"` header inside
//! 96 bytes) and enforces constraints via runtime macro checks rather than linear types.
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

declare_id!("PropAmm111111111111111111111111111111111111");

const POOL_MAGIC: u32 = 0x504f_5250; // "PROP"
const POOL_VERSION: u8 = 1;
const MAX_SPREAD_BPS: u16 = 500;
const MAX_SKEW_BPS: u16 = 2_000;
const ONE_Q32: u64 = 1u64 << 32;
const BPS_Q32_UP: u64 = 429_497;
const SKEW_MUL_SAFE: u64 = 9_223_372_036_854_775;

#[account(zero_copy)]
#[repr(C)]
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

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub struct QuoteParams {
    pub mid_price_q32: u64,
    pub bid_spread_bps: u16,
    pub ask_spread_bps: u16,
    pub skew_bps: u16,
    pub quote_flags: u16,
    pub valid_until_slot: u64,
    pub max_base_out: u64,
}

#[program]
pub mod propamm_anchor_ref {
    use super::*;

    pub fn init_pool(ctx: Context<InitPool>, params: QuoteParams) -> Result<()> {
        validate_quote_params(&params)?;
        require_keys_neq!(ctx.accounts.vault_a.key(), ctx.accounts.vault_b.key(), PropError::BadVault);
        require_keys_neq!(ctx.accounts.vault_a.mint, ctx.accounts.vault_b.mint, PropError::BadVault);
        require!(ctx.accounts.vault_a.delegate.is_none(), PropError::BadVault);
        require!(ctx.accounts.vault_a.close_authority.is_none(), PropError::BadVault);
        require!(ctx.accounts.vault_b.delegate.is_none(), PropError::BadVault);
        require!(ctx.accounts.vault_b.close_authority.is_none(), PropError::BadVault);

        let mut pool = ctx.accounts.pool.load_init()?;
        *pool = PropPool {
            magic: POOL_MAGIC,
            version: POOL_VERSION,
            bump: ctx.bumps.pda_authority,
            reserved: 0,
            authority: ctx.accounts.authority.key(),
            mid_price_q32: params.mid_price_q32,
            bid_spread_bps: params.bid_spread_bps,
            ask_spread_bps: params.ask_spread_bps,
            skew_bps: params.skew_bps,
            quote_flags: params.quote_flags,
            valid_until_slot: params.valid_until_slot,
            max_base_out: params.max_base_out,
            vault_a_books: ctx.accounts.vault_a.amount,
            vault_b_books: ctx.accounts.vault_b.amount,
            vault_pair_hash: hash_vault_pair(&ctx.accounts.vault_a.key(), &ctx.accounts.vault_b.key()),
        };
        Ok(())
    }

    pub fn update_quote(ctx: Context<UpdateQuote>, params: QuoteParams) -> Result<()> {
        validate_quote_params(&params)?;
        let mut pool = ctx.accounts.pool.load_mut()?;
        require_eq!(pool.magic, POOL_MAGIC, PropError::BadPool);
        require_keys_eq!(pool.authority, ctx.accounts.authority.key(), PropError::Unauthorized);

        pool.mid_price_q32 = params.mid_price_q32;
        pool.bid_spread_bps = params.bid_spread_bps;
        pool.ask_spread_bps = params.ask_spread_bps;
        pool.skew_bps = params.skew_bps;
        pool.quote_flags = params.quote_flags;
        pool.valid_until_slot = params.valid_until_slot;
        pool.max_base_out = params.max_base_out;
        Ok(())
    }

    pub fn swap(ctx: Context<Swap>, side: u8, amount_in: u64, min_amount_out: u64) -> Result<()> {
        require!(side <= 1 && amount_in > 0, PropError::BadInstruction);
        require_keys_neq!(ctx.accounts.vault_a.key(), ctx.accounts.vault_b.key(), PropError::BadVault);

        let slot = Clock::get()?.slot;
        let (bump, amount_out, new_a, new_b) = {
            let mut pool = ctx.accounts.pool.load_mut()?;
            require_eq!(pool.magic, POOL_MAGIC, PropError::BadPool);
            require_eq!(pool.quote_flags, 0, PropError::PoolPaused);
            require!(slot <= pool.valid_until_slot, PropError::StaleOracle);
            require_eq!(
                hash_vault_pair(&ctx.accounts.vault_a.key(), &ctx.accounts.vault_b.key()),
                pool.vault_pair_hash,
                PropError::BadVault
            );
            require!(pool.mid_price_q32 >= 2, PropError::BadPrice);

            let spread = if side == 0 { pool.bid_spread_bps } else { pool.ask_spread_bps };
            require!(spread <= MAX_SPREAD_BPS, PropError::BadSpread);
            require!(pool.skew_bps <= MAX_SKEW_BPS, PropError::BadSkew);

            let depth = if side == 0 { pool.vault_a_books } else { pool.vault_b_books };
            let total_bps = (spread as u64) + compute_skew_bps(amount_in, depth, pool.skew_bps as u64);
            let delta_q32 = total_bps * BPS_Q32_UP;

            let eff_rate_q32 = if side == 0 {
                mul_q32(pool.mid_price_q32, ONE_Q32 - delta_q32, false)?
            } else {
                let ask_q32 = mul_q32(pool.mid_price_q32, ONE_Q32 + delta_q32, true)?;
                require!(ask_q32 >= 2, PropError::MathOverflow);
                1u64 + (0u64.wrapping_sub(ask_q32) / ask_q32)
            };

            let out = mul_q32(amount_in, eff_rate_q32, false)?;
            require!(out > 0 && out >= min_amount_out, PropError::SlippageExceeded);
            if side == 1 {
                require!(out <= pool.max_base_out, PropError::ExceedsMaxOut);
            }

            let (next_a, next_b) = if side == 0 {
                require!(out <= pool.vault_b_books, PropError::InsufficientLiquidity);
                (
                    pool.vault_a_books.checked_add(amount_in).ok_or(PropError::MathOverflow)?,
                    pool.vault_b_books - out,
                )
            } else {
                require!(out <= pool.vault_a_books, PropError::InsufficientLiquidity);
                (
                    pool.vault_a_books - out,
                    pool.vault_b_books.checked_add(amount_in).ok_or(PropError::MathOverflow)?,
                )
            };

            pool.vault_a_books = next_a;
            pool.vault_b_books = next_b;
            (pool.bump, out, next_a, next_b)
        };

        let (vault_in, vault_out) = if side == 0 {
            (ctx.accounts.vault_a.to_account_info(), ctx.accounts.vault_b.to_account_info())
        } else {
            (ctx.accounts.vault_b.to_account_info(), ctx.accounts.vault_a.to_account_info())
        };

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.user_in.to_account_info(),
                    to: vault_in,
                    authority: ctx.accounts.user.to_account_info(),
                },
            ),
            amount_in,
        )?;

        let pool_key = ctx.accounts.pool.key();
        let seeds: &[&[u8]] = &[pool_key.as_ref(), &[bump]];
        let signer_seeds = &[seeds];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: vault_out,
                    to: ctx.accounts.user_out.to_account_info(),
                    authority: ctx.accounts.pda_authority.to_account_info(),
                },
                signer_seeds,
            ),
            amount_out,
        )?;

        ctx.accounts.vault_a.reload()?;
        ctx.accounts.vault_b.reload()?;
        require!(
            ctx.accounts.vault_a.amount >= new_a && ctx.accounts.vault_b.amount >= new_b,
            PropError::Insolvent
        );
        Ok(())
    }
}

#[derive(Accounts)]
pub struct InitPool<'info> {
    #[account(zero, signer)]
    pub pool: AccountLoader<'info, PropPool>,
    pub authority: Signer<'info>,
    /// CHECK: PDA derived from `[pool.key()]`
    #[account(seeds = [pool.key().as_ref()], bump)]
    pub pda_authority: UncheckedAccount<'info>,
    #[account(token::authority = pda_authority)]
    pub vault_a: Account<'info, TokenAccount>,
    #[account(token::authority = pda_authority)]
    pub vault_b: Account<'info, TokenAccount>,
}

#[derive(Accounts)]
pub struct UpdateQuote<'info> {
    #[account(mut)]
    pub pool: AccountLoader<'info, PropPool>,
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct Swap<'info> {
    #[account(mut)]
    pub pool: AccountLoader<'info, PropPool>,
    /// CHECK: PDA authority validated by SPL Token transfer CPI signature
    pub pda_authority: UncheckedAccount<'info>,
    pub user: Signer<'info>,
    #[account(mut)]
    pub user_in: Account<'info, TokenAccount>,
    #[account(mut)]
    pub user_out: Account<'info, TokenAccount>,
    #[account(mut)]
    pub vault_a: Account<'info, TokenAccount>,
    #[account(mut)]
    pub vault_b: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[error_code]
pub enum PropError {
    BadInstruction,
    BadPool,
    Unauthorized,
    BadPrice,
    BadSpread,
    BadSkew,
    BadFlags,
    PoolPaused,
    StaleOracle,
    BadVault,
    ExceedsMaxOut,
    InsufficientLiquidity,
    SlippageExceeded,
    MathOverflow,
    Insolvent,
}

fn validate_quote_params(params: &QuoteParams) -> Result<()> {
    require!(params.mid_price_q32 >= 2, PropError::BadPrice);
    require!(
        params.bid_spread_bps <= MAX_SPREAD_BPS && params.ask_spread_bps <= MAX_SPREAD_BPS,
        PropError::BadSpread
    );
    require!(params.skew_bps <= MAX_SKEW_BPS, PropError::BadSkew);
    require!(params.quote_flags <= 1, PropError::BadFlags);
    Ok(())
}

fn hash_mix_key(mut h: u64, key: &Pubkey) -> u64 {
    const C: u64 = 0x9e37_79b9_7f4a_7c15;
    let bytes = key.as_ref();
    for chunk in 0..4 {
        let off = chunk * 8;
        let w = u64::from_le_bytes([
            bytes[off],
            bytes[off + 1],
            bytes[off + 2],
            bytes[off + 3],
            bytes[off + 4],
            bytes[off + 5],
            bytes[off + 6],
            bytes[off + 7],
        ]);
        h = (h ^ w).wrapping_mul(C);
    }
    h
}

fn hash_vault_pair(va: &Pubkey, vb: &Pubkey) -> u64 {
    let ha = hash_mix_key(0x9e37_79b9_7f4a_7c15, va);
    let hb = hash_mix_key(ha.rotate_left(17), vb);
    hb ^ (hb >> 31)
}

fn mul_q32(a: u64, b: u64, round_up: bool) -> Result<u64> {
    let prod = (a as u128) * (b as u128);
    let q = prod >> 32;
    require!(q <= u64::MAX as u128, PropError::MathOverflow);
    let mut out = q as u64;
    if round_up && (prod & 0xffff_ffff) != 0 {
        out = out.checked_add(1).ok_or(PropError::MathOverflow)?;
    }
    Ok(out)
}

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
