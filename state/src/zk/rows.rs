//! The rows of the compressed accounts, among the small ones of the database.

use super::{StateDb, CF_META};
use anyhow::{Context, Result};
use rocksdb::WriteBatch;
use serde::de::DeserializeOwned;
use serde::Serialize;

/// What a row is about. It stands in front of the key.
pub type Kind = &'static [u8; 4];

/// Rows that are written together, or not at all.
#[derive(Default)]
pub struct Rows(Vec<(Vec<u8>, Vec<u8>)>);

impl Rows {
    pub fn put(&mut self, kind: Kind, key: &[u8], value: &impl Serialize) -> Result<()> {
        let value = bincode::serialize(value).context("failed to encode a row of a compressed account")?;
        self.0.push(([&kind[..], key].concat(), value));
        Ok(())
    }
}

impl StateDb {
    pub fn compressed_row<T: DeserializeOwned>(&self, kind: Kind, key: &[u8]) -> Result<Option<T>> {
        let row = self.db.get_cf(&self.cf(CF_META)?, [&kind[..], key].concat())?;
        row.map(|row| bincode::deserialize(&row).context("failed to decode a row of a compressed account"))
            .transpose()
    }

    #[cfg(test)]
    pub fn compressed_rows<T: DeserializeOwned>(&self, kind: Kind) -> Vec<T> {
        let meta = self.cf(CF_META).unwrap();
        let rows = self.db.iterator_cf(&meta, rocksdb::IteratorMode::From(kind, rocksdb::Direction::Forward));
        let rows = rows.map(Result::unwrap).take_while(|(key, _)| key.starts_with(kind));
        rows.map(|(_, row)| bincode::deserialize(&row).unwrap()).collect()
    }

    pub fn write_compressed_rows(&self, rows: Rows) -> Result<()> {
        let meta = self.cf(CF_META)?;
        let mut batch = WriteBatch::default();
        for (key, value) in rows.0 {
            batch.put_cf(&meta, key, value);
        }
        Ok(self.db.write(batch)?)
    }
}
