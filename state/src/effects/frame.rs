//! A block as the engine tells it. `svm/results.blood` describes the bytes.

use super::{Call, Effect, Key, Purse};
use anyhow::{bail, ensure, Result};

const MARK: &[u8; 4] = b"BRES";
/// So many bytes stand in front of the block, see [`Head`].
const AHEAD: usize = 16;
/// Stands for a sum that the engine does not know.
pub(super) const NO_SUM: u64 = u64::MAX;
const FAILED: u8 = 2;
const HAS_LOG: u8 = 1;
const HAS_CALLS: u8 = 2;

/// Where the indexes of the balances point. Those of the calls are always in the order of Solana: the keys of the
/// transaction itself, then all that it may write out of its lookup tables, then all the others out of them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Order {
    /// Table after table, of each one first what may be written and then the rest.
    Tables,
    Solana,
}

pub(super) struct Frame<'a> {
    pub slot: u64,
    pub blockhash: Key,
    pub order: Order,
    /// Behind the signature of each.
    pub txs: Vec<([u8; 64], Effect<'a>)>,
}

/// Where a block stands, and what the engine says of itself in front of it.
pub(super) struct Head {
    pub slot: u64,
    /// From this block on it was wrong, or it had to begin anew there and has not gone over it once more yet. 0 if all
    /// is well.
    pub wrong_from: u64,
}

impl Head {
    pub(super) fn read(raw: &[u8]) -> Result<Self> {
        let mut raw = Raw(raw);
        // Up to here a second run has come to the same. We find that out on our own.
        raw.u64()?;
        let wrong_from = raw.u64()?;
        ensure!(raw.take(MARK.len())? == MARK, "this is no block of the engine");
        raw.u8()?;
        Ok(Self { slot: raw.u64()?, wrong_from })
    }
}

impl<'a> Frame<'a> {
    pub(super) fn read(raw: &'a [u8]) -> Result<Self> {
        let Head { slot, .. } = Head::read(raw)?;
        let mut raw = Raw(&raw[AHEAD + MARK.len()..]);
        let order = match raw.u8()? {
            1 => Order::Tables,
            2 => Order::Solana,
            version => bail!("a block of the engine in version {version}"),
        };
        raw.take(16)?;
        let blockhash = raw.key()?;
        // The time, which the block itself has as well.
        raw.u64()?;
        let count = raw.u32()?;
        let mut txs = Vec::with_capacity(count.min(10_000) as usize);
        for _ in 0..count {
            txs.push((raw.take(64)?.try_into()?, raw.effect()?));
        }
        ensure!(raw.0.is_empty(), "{} bytes behind the block of slot {slot}", raw.0.len());
        Ok(Self { slot, blockhash, order, txs })
    }
}

struct Raw<'a>(&'a [u8]);

impl<'a> Raw<'a> {
    fn take(&mut self, length: usize) -> Result<&'a [u8]> {
        ensure!(length <= self.0.len(), "a block of the engine is cut off");
        let (taken, rest) = self.0.split_at(length);
        self.0 = rest;
        Ok(taken)
    }

    fn u8(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }

    fn u16(&mut self) -> Result<usize> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into()?).into())
    }

    fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into()?))
    }

    fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into()?))
    }

    fn key(&mut self) -> Result<Key> {
        Ok(self.take(32)?.try_into()?)
    }

    fn text(&mut self) -> Result<&'a [u8]> {
        let length = self.u16()?;
        self.take(length)
    }

    fn effect(&mut self) -> Result<Effect<'a>> {
        let (status, written) = (self.u8()?, self.u8()?);
        let err = std::str::from_utf8(self.text()?)?;
        ensure!((status == FAILED) == !err.is_empty(), "a transaction that failed without an error, or the other way");
        let (units, fee) = (self.u64()?, self.u64()?);
        let before = (0..self.u8()?).map(|_| self.u64()).collect::<Result<Vec<_>>>()?;
        let after = (0..self.u8()?).map(|_| Ok((self.u8()?, self.u64()?))).collect::<Result<Vec<_>>>()?;
        let purses = (0..self.u8()?).map(|_| self.purse()).collect::<Result<Vec<_>>>()?;
        let calls = (0..self.u16()?).map(|_| self.call()).collect::<Result<Vec<_>>>()?;
        let returned = match self.u16()? {
            0 => None,
            length => Some((self.key()?, self.take(length)?)),
        };
        let log = (0..self.u16()?).map(|_| self.text()).collect::<Result<Vec<_>>>()?;
        Ok(Effect {
            place: 0,
            err: (status == FAILED).then_some(err),
            units,
            fee,
            before,
            after,
            purses,
            calls: (written & HAS_CALLS != 0).then_some(calls),
            returned,
            log: (written & HAS_LOG != 0).then_some(log),
        })
    }

    fn purse(&mut self) -> Result<Purse> {
        Ok(Purse {
            account: self.u8()?,
            flags: self.u8()?,
            decimals: self.u8()?,
            mint: self.key()?,
            owner: self.key()?,
            before: self.u64()?,
            after: self.u64()?,
        })
    }

    fn call(&mut self) -> Result<Call<'a>> {
        let (outer, height, program) = (self.u8()?, self.u8()?, self.u8()?);
        let accounts = self.u8()?;
        Ok(Call { outer, height, program, accounts: self.take(accounts.into())?, data: self.text()? })
    }
}
