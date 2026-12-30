//! How an amount of a token is written for people: `uiAmount` and `uiAmountString`.
//!
//! For nearly every token that is the raw amount with a decimal point in it. But a mint of Token-2022 can say
//! that its amounts grow with interest, or that they are multiplied: tokenized shares do that, after a split by
//! ten. What such a mint says can change, and it depends on the time. So its amounts are right only if the mint
//! and the clock are read at the slot of the answer. The formulas are those of the token program.

use super::{format_ui_amount_string, parse_spl_mint_account};
use crate::db::{Picture, StateDb, SYSVAR_CLOCK_ID};
use crate::exact::ExactAccount;
use crate::types::{StoredAccount, TOKEN_2022_PROGRAM_ID, WRAPPED_SOL_MINT};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

type Key = [u8; 32];

const INTEREST_BEARING_CONFIG: u16 = 10;
const SCALED_UI_AMOUNT_CONFIG: u16 = 25;
/// The entries of a mint and of a token account follow the longer one of the two, and a byte that says which
/// of them it is.
const ENTRIES_START: usize = 166;

const ONE_IN_BASIS_POINTS: f64 = 10_000.0;
const SECONDS_PER_YEAR: f64 = 60.0 * 60.0 * 24.0 * 365.24;

/// The units of mints. One that is missing is unknown.
pub(crate) type MintUnits = HashMap<Key, Units>;

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Units {
    pub decimals: u8,
    factor: Factor,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Factor {
    One,
    Interest(f64),
    Multiplier(f64),
}

impl Units {
    pub(crate) fn plain(decimals: u8) -> Self {
        Self { decimals, factor: Factor::One }
    }

    pub(crate) fn is_plain(&self) -> bool {
        self.factor == Factor::One
    }

    /// The units of a mint when the clock shows `now`. `None` if this is no mint.
    fn of(mint: &StoredAccount, now: i64) -> Option<Self> {
        let decimals = decimals_of(mint)?;
        let factor = match timed_entry(mint) {
            None => Factor::One,
            Some((INTEREST_BEARING_CONFIG, value)) => Factor::Interest(interest(value, now)?),
            Some((_, value)) => {
                let from = i64::from_le_bytes(value.get(40..48)?.try_into().ok()?);
                let at = if now >= from { 48 } else { 32 };
                let bytes = value.get(at..at + 8)?.try_into().ok()?;
                Factor::Multiplier(f64::from_le_bytes(bytes))
            }
        };
        Some(Self { decimals, factor })
    }

    pub(crate) fn text(&self, amount: u64) -> String {
        let one = 10_f64.powi(self.decimals.into());
        let scaled = match self.factor {
            Factor::One => return format_ui_amount_string(amount, self.decimals),
            Factor::Interest(factor) => amount as f64 * (factor / one),
            Factor::Multiplier(factor) => (amount as f64 * factor).trunc() / one,
        };
        let text = format!("{scaled:.*}", usize::from(self.decimals));
        if self.decimals == 0 {
            return text;
        }
        text.trim_end_matches('0').trim_end_matches('.').to_string()
    }

    /// An amount as Solana's `UiTokenAmount`.
    pub(crate) fn json(&self, amount: u64) -> Value {
        let text = self.text(amount);
        let number = match self.factor {
            _ if amount == 0 => json!(0),
            Factor::One => json!(10_u64.checked_pow(self.decimals.into()).map(|one| amount as f64 / one as f64)),
            _ => json!(text.parse::<f64>().ok()),
        };
        json!({
            "amount": amount.to_string(),
            "decimals": self.decimals,
            "uiAmount": number,
            "uiAmountString": text,
        })
    }
}

/// What the interest has made of 1.
fn interest(config: &[u8], now: i64) -> Option<f64> {
    let time = |at: usize| Some(i64::from_le_bytes(config.get(at..at + 8)?.try_into().ok()?));
    let rate = |at: usize| Some(i16::from_le_bytes(config.get(at..at + 2)?.try_into().ok()?));
    let grown = |rate: i16, from: i64, to: i64| {
        let numerator = i128::from(rate) * i128::from(to.checked_sub(from)?);
        Some((numerator as f64 / SECONDS_PER_YEAR / ONE_IN_BASIS_POINTS).exp())
    };
    let (began, updated) = (time(32)?, time(42)?);
    Some(grown(rate(40)?, began, updated)? * grown(rate(50)?, updated, now)?)
}

pub(crate) fn decimals_of(mint: &StoredAccount) -> Option<u8> {
    let parsed = parse_spl_mint_account(&mint.owner, &mint.data)?;
    (mint.lamports > 0 && parsed.is_initialized).then_some(parsed.decimals)
}

/// The entries with the extensions of a mint or a token account of Token-2022: type and value. It ends where
/// one does not fit in.
pub(crate) fn entries(account: &StoredAccount) -> impl Iterator<Item = (u16, &[u8])> {
    let is_theirs = account.owner == TOKEN_2022_PROGRAM_ID;
    let mut rest = account.data.get(ENTRIES_START..).filter(|_| is_theirs).unwrap_or_default();
    std::iter::from_fn(move || {
        let kind = u16::from_le_bytes(rest.get(..2)?.try_into().ok()?);
        let length = usize::from(u16::from_le_bytes(rest.get(2..4)?.try_into().ok()?));
        let value = rest.get(4..4 + length).filter(|_| kind != 0)?;
        rest = &rest[4 + length..];
        Some((kind, value))
    })
}

/// The extension of a mint that makes its amounts depend on the time. The interest goes first.
fn timed_entry(mint: &StoredAccount) -> Option<(u16, &[u8])> {
    let find = |kind: u16, length: usize| {
        entries(mint).find(|(of, value)| *of == kind && value.len() == length)
    };
    find(INTEREST_BEARING_CONFIG, 52).or_else(|| find(SCALED_UI_AMOUNT_CONFIG, 56))
}

/// The time on the clock of the chain.
fn time_of(clock: &StoredAccount) -> Option<i64> {
    Some(i64::from_le_bytes(clock.data.get(32..40)?.try_into().ok()?))
}

/// The units of a mint, `None` if they depend on the time or if this is no mint.
pub(super) fn plain_of(mint: &StoredAccount) -> Option<Units> {
    decimals_of(mint).filter(|_| timed_entry(mint).is_none()).map(Units::plain)
}

/// The units of those mints that do not depend on the time, and which of `mints` do. A mint cannot change that,
/// and neither its decimals, so it does not matter how old the row is.
pub(super) fn plain_units(db: &StateDb, mints: &[Key]) -> anyhow::Result<(MintUnits, Vec<Key>)> {
    let mut timed = Vec::new();
    let mut units = MintUnits::with_capacity(mints.len());
    for (mint, row) in mints.iter().zip(db.multi_get_accounts_arc(mints)?) {
        let known = match &row {
            _ if *mint == WRAPPED_SOL_MINT => Some(Units::plain(9)),
            Some(row) => plain_of(row),
            None => None,
        };
        if let Some(known) = known {
            units.insert(*mint, known);
        } else if row.is_some_and(|row| timed_entry(&row).is_some()) {
            timed.push(*mint);
        }
    }
    Ok((units, timed))
}

/// The units of `mints` for a value of `slot`. Those that depend on the time are known only at the exact slot.
pub(crate) fn units_at(db: &StateDb, mints: &[Key], slot: u64) -> anyhow::Result<MintUnits> {
    let (mut units, timed) = plain_units(db, mints)?;
    if !timed.is_empty() {
        let read = db.read_exact(&[&timed[..], &[SYSVAR_CLOCK_ID]].concat())?;
        let is_right = |account: &ExactAccount| account.exact && account.slot >= slot;
        if read.exact_slot == slot && read.accounts.iter().all(is_right) {
            let rows: Vec<_> = read.accounts.into_iter().map(|account| account.row).collect();
            add_timed(&mut units, &timed, &rows);
        }
    }
    Ok(units)
}

/// The units of `mints` at the slot of a picture.
pub(super) fn units_in(picture: &Picture, mints: &[Key]) -> anyhow::Result<MintUnits> {
    let (mut units, timed) = plain_units(picture.db(), mints)?;
    if !timed.is_empty() {
        let mut rows = Vec::with_capacity(timed.len() + 1);
        for key in timed.iter().chain([&SYSVAR_CLOCK_ID]) {
            rows.push(picture.exact_account(key)?.map(Arc::new));
        }
        add_timed(&mut units, &timed, &rows);
    }
    Ok(units)
}

/// Adds the units of mints that depend on the time. `rows` are theirs, and after them the clock of the same slot.
pub(super) fn add_timed(units: &mut MintUnits, timed: &[Key], rows: &[Option<Arc<StoredAccount>>]) {
    let Some(now) = rows.last().and_then(|clock| time_of(clock.as_deref()?)) else {
        return;
    };
    for (mint, row) in timed.iter().zip(rows) {
        if let Some(found) = row.as_deref().and_then(|row| Units::of(row, now)) {
            units.insert(*mint, found);
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::super::tests::make_mint_data;
    use super::*;

    /// A mint of Token-2022 with these entries.
    pub(crate) fn mint_with(decimals: u8, supply: u64, entries: &[(u16, Vec<u8>)]) -> StoredAccount {
        let mut data = make_mint_data(decimals, supply, None);
        data.resize(165, 0);
        data.push(1);
        for (kind, value) in entries {
            data.extend_from_slice(&kind.to_le_bytes());
            data.extend_from_slice(&u16::try_from(value.len()).unwrap().to_le_bytes());
            data.extend_from_slice(value);
        }
        StoredAccount {
            slot: 1,
            lamports: 3_000_000,
            owner: TOKEN_2022_PROGRAM_ID,
            executable: false,
            rent_epoch: u64::MAX,
            sure: true,
            stale: false,
            data,
        }
    }

    /// Multiplied by `before` and, from the time `from` on, by `after`.
    pub(crate) fn multiplier(before: f64, from: i64, after: f64) -> (u16, Vec<u8>) {
        let value = [&[9; 32][..], &before.to_le_bytes(), &from.to_le_bytes(), &after.to_le_bytes()];
        (SCALED_UI_AMOUNT_CONFIG, value.concat())
    }

    /// The rates before and after `updated`, in hundredths of a percent.
    fn interest_of(before: i16, updated: i64, after: i16) -> (u16, Vec<u8>) {
        let value = [
            &[9; 32][..],
            &0_i64.to_le_bytes(),
            &before.to_le_bytes(),
            &updated.to_le_bytes(),
            &after.to_le_bytes(),
        ];
        (INTEREST_BEARING_CONFIG, value.concat())
    }

    fn text(entry: &(u16, Vec<u8>), decimals: u8, now: i64, amount: u64) -> String {
        // Something else stands before it.
        let mint = mint_with(decimals, 1, &[(18, vec![5; 64]), entry.clone()]);
        assert_eq!(plain_of(&mint), None);
        Units::of(&mint, now).unwrap().text(amount)
    }

    /// The numbers are those of the token program's own tests.
    #[test]
    fn multiplied_amounts_are_those_of_the_token_program() {
        let five = multiplier(5.0, 1, 0.0);
        assert_eq!(text(&five, 0, 0, 1), "5");
        assert_eq!(text(&five, 1, 0, 1), "0.5");
        assert_eq!(text(&five, 10, 0, 1), "0.0000000005");
        assert_eq!(text(&five, 10, 0, 10_000_000_000), "5");
        assert_eq!(text(&five, 0, 1, 7), "0");
        // Cut off, not rounded.
        assert_eq!(text(&multiplier(0.99, 1, 0.0), 2, 0, 101), "0.99");
        assert_eq!(text(&multiplier(1.0, 100, 10.0), 8, 99, 150_000_000), "1.5");
        assert_eq!(text(&multiplier(1.0, 100, 10.0), 8, 100, 150_000_000), "15");

        let endless = mint_with(0, 1, &[multiplier(f64::MAX, 1, 0.0)]);
        let json = Units::of(&endless, 0).unwrap().json(u64::MAX);
        assert_eq!((&json["uiAmount"], &json["uiAmountString"]), (&Value::Null, &json!("inf")));
    }

    #[test]
    fn amounts_with_interest_are_those_of_the_token_program() {
        const YEAR: i64 = 6 * 6 * 24 * 36_524;
        const ONE: u64 = 1_000_000_000_000_000_000;
        let five = interest_of(500, YEAR, 500);
        assert_eq!(text(&five, 18, YEAR, ONE), "1.051271096376024117");
        assert_eq!(text(&five, 19, YEAR, ONE), "0.1051271096376024117");
        assert_eq!(text(&five, 10, YEAR, 10_000_000_000), "1.0512710964");
        assert_eq!(text(&five, 0, YEAR * 2, u64::MAX), "20386805083448098816");
        assert_eq!(text(&interest_of(-500, YEAR, -500), 18, YEAR, ONE), "0.951229424500713905");
        assert_eq!(text(&interest_of(-500, YEAR, 500), 0, YEAR * 2, 1), "1");
    }

    #[test]
    fn entries_end_where_one_does_not_fit_in() {
        let whole = mint_with(6, 1, &[(7, Vec::new()), (3, vec![1; 32])]);
        let kinds = |account: &StoredAccount| entries(account).map(|(kind, _)| kind).collect::<Vec<_>>();
        assert_eq!(kinds(&whole), [7, 3]);
        for cut in 1..=32 {
            let mut short = whole.clone();
            short.data.truncate(whole.data.len() - cut);
            assert_eq!(kinds(&short), [7]);
        }
        // Room that is not used, and another program.
        let room = mint_with(6, 1, &[(7, Vec::new()), (0, Vec::new()), (3, vec![1; 32])]);
        assert_eq!(kinds(&room), [7]);
        assert!(kinds(&StoredAccount { owner: [1; 32], ..whole }).is_empty());
        assert_eq!(plain_of(&room), Some(Units::plain(6)));
    }
}
