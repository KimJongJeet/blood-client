use serde::{Deserialize, Serialize};

/// Compile-time Base58 decoder for 32-byte Solana public keys.
pub const fn decode_base58_32(s: &str) -> [u8; 32] {
    const ALPHABET: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let bytes = s.as_bytes();
    let mut out = [0u8; 32];
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i];
        let mut digit = 0u32;
        let mut found = false;
        let mut k = 0;
        while k < 58 {
            if ALPHABET[k] == c {
                digit = k as u32;
                found = true;
                break;
            }
            k += 1;
        }
        assert!(found, "invalid base58 character in constant pubkey");
        let mut carry = digit;
        let mut j = 32;
        while j > 0 {
            j -= 1;
            let sum = (out[j] as u32) * 58 + carry;
            out[j] = (sum & 0xff) as u8;
            carry = sum >> 8;
        }
        assert!(carry == 0, "base58 pubkey overflowed 32 bytes");
        i += 1;
    }
    out
}

/// Token program tag for classic SPL Token (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`).
pub const TOKEN_PROGRAM_TAG_SPL: u8 = 0;
/// Token program tag for SPL Token-2022 (`TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`).
pub const TOKEN_PROGRAM_TAG_2022: u8 = 1;

pub const SPL_TOKEN_PROGRAM_ID: [u8; 32] =
    decode_base58_32("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const TOKEN_2022_PROGRAM_ID: [u8; 32] =
    decode_base58_32("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
pub const SYSTEM_PROGRAM_ID: [u8; 32] =
    decode_base58_32("11111111111111111111111111111111");
pub const COMPUTE_BUDGET_PROGRAM_ID: [u8; 32] =
    decode_base58_32("ComputeBudget111111111111111111111111111111");
pub const MEMO_V1_PROGRAM_ID: [u8; 32] =
    decode_base58_32("Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo");
pub const MEMO_V2_PROGRAM_ID: [u8; 32] =
    decode_base58_32("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
pub const ALT_PROGRAM_ID: [u8; 32] =
    decode_base58_32("AddressLookupTab1e1111111111111111111111111");
pub const VOTE_PROGRAM_ID: [u8; 32] =
    decode_base58_32("Vote111111111111111111111111111111111111111");
pub const WRAPPED_SOL_MINT: [u8; 32] =
    decode_base58_32("So11111111111111111111111111111111111111112");
pub const INCINERATOR_ID: [u8; 32] =
    decode_base58_32("1nc1nerator11111111111111111111111111111111");

/// Custom serde adapter for fixed `[u8; 64]` arrays so both `bincode` (64 raw bytes)
/// and `serde_json` (64-element array) serialize identically to `[u8; 32]`.
mod serde_sig64 {
    use serde::de::{Error, SeqAccess, Visitor};
    use serde::ser::SerializeTuple;
    use serde::{Deserializer, Serializer};
    use std::fmt;

    pub fn serialize<S>(bytes: &[u8; 64], serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut tup = serializer.serialize_tuple(64)?;
        for b in bytes {
            tup.serialize_element(b)?;
        }
        tup.end()
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<[u8; 64], D::Error>
    where
        D: Deserializer<'de>,
    {
        struct Sig64Visitor;

        impl<'de> Visitor<'de> for Sig64Visitor {
            type Value = [u8; 64];

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a 64-byte signature array")
            }

            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: SeqAccess<'de>,
            {
                let mut out = [0u8; 64];
                for (idx, slot) in out.iter_mut().enumerate() {
                    *slot = seq
                        .next_element()?
                        .ok_or_else(|| Error::invalid_length(idx, &self))?;
                }
                Ok(out)
            }

            fn visit_bytes<E>(self, v: &[u8]) -> Result<Self::Value, E>
            where
                E: Error,
            {
                if v.len() != 64 {
                    return Err(Error::invalid_length(v.len(), &self));
                }
                let mut out = [0u8; 64];
                out.copy_from_slice(v);
                Ok(out)
            }
        }

        deserializer.deserialize_tuple(64, Sig64Visitor)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredAccount {
    pub slot: u64,
    pub lamports: u64,
    pub owner: [u8; 32],
    pub executable: bool,
    pub rent_epoch: u64,
    pub sure: bool,
    pub stale: bool,
    pub data: Vec<u8>,
}

/// Alias for [`StoredAccount`] used by pre-state undo ring APIs.
pub type AccountRow = StoredAccount;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OwnerTokenEntry {
    pub token_account: [u8; 32],
    pub mint: [u8; 32],
    pub amount: u64,
    pub program: u8,
    pub slot: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredBlock {
    pub slot: u64,
    pub blockhash: String,
    pub parent_slot: u64,
    pub block_time: i64,
    pub tx_count: u32,
    pub signatures: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StoredTx {
    #[serde(with = "serde_sig64")]
    pub signature: [u8; 64],
    pub slot: u64,
    pub tx_index: u32,
    pub block_time: i64,
    pub fee: u64,
    pub err: Option<String>,
    pub signers: Vec<[u8; 32]>,
    pub writable: Vec<[u8; 32]>,
    pub programs: Vec<[u8; 32]>,
    pub raw: Vec<u8>,
    #[serde(default)]
    pub exec_verified: bool,
}

/// Legacy V1 layout of [`StoredTx`] (without trailing `exec_verified` flag) used for
/// strict exact-length backwards-compatible binary decoding of existing `CF_TXS` rows.
#[derive(Deserialize)]
struct StoredTxV1 {
    #[serde(with = "serde_sig64")]
    signature: [u8; 64],
    slot: u64,
    tx_index: u32,
    block_time: i64,
    fee: u64,
    err: Option<String>,
    signers: Vec<[u8; 32]>,
    writable: Vec<[u8; 32]>,
    programs: Vec<[u8; 32]>,
    raw: Vec<u8>,
}

impl From<StoredTxV1> for StoredTx {
    fn from(v1: StoredTxV1) -> Self {
        Self {
            signature: v1.signature,
            slot: v1.slot,
            tx_index: v1.tx_index,
            block_time: v1.block_time,
            fee: v1.fee,
            err: v1.err,
            signers: v1.signers,
            writable: v1.writable,
            programs: v1.programs,
            raw: v1.raw,
            exec_verified: false,
        }
    }
}

/// Decodes a bincode-serialized [`StoredTx`] from `CF_TXS`, supporting both current V2 rows
/// (with trailing `exec_verified: bool`) and legacy V1 rows (without trailing flag, decoding
/// cleanly with `exec_verified = false` only when the byte length matches V1 exactly).
pub fn decode_stored_tx(raw: &[u8]) -> Result<StoredTx, bincode::Error> {
    #[derive(Deserialize)]
    struct StoredTxV2Exact {
        #[serde(with = "serde_sig64")]
        signature: [u8; 64],
        slot: u64,
        tx_index: u32,
        block_time: i64,
        fee: u64,
        err: Option<String>,
        signers: Vec<[u8; 32]>,
        writable: Vec<[u8; 32]>,
        programs: Vec<[u8; 32]>,
        raw: Vec<u8>,
        exec_verified: bool,
    }

    match bincode::deserialize::<StoredTxV2Exact>(raw) {
        Ok(v2) => Ok(StoredTx {
            signature: v2.signature,
            slot: v2.slot,
            tx_index: v2.tx_index,
            block_time: v2.block_time,
            fee: v2.fee,
            err: v2.err,
            signers: v2.signers,
            writable: v2.writable,
            programs: v2.programs,
            raw: v2.raw,
            exec_verified: v2.exec_verified,
        }),
        Err(v2_err) => {
            if let Ok(v1) = bincode::deserialize::<StoredTxV1>(raw) {
                let expected_v1_len = bincode::serialized_size(&StoredTx {
                    signature: v1.signature,
                    slot: v1.slot,
                    tx_index: v1.tx_index,
                    block_time: v1.block_time,
                    fee: v1.fee,
                    err: v1.err.clone(),
                    signers: v1.signers.clone(),
                    writable: v1.writable.clone(),
                    programs: v1.programs.clone(),
                    raw: v1.raw.clone(),
                    exec_verified: false,
                })
                .ok()
                .and_then(|n| n.checked_sub(1));
                if expected_v1_len == Some(raw.len() as u64) {
                    return Ok(StoredTx::from(v1));
                }
            }
            Err(v2_err)
        }
    }
}

impl<'de> Deserialize<'de> for StoredTx {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        use serde::de::{self, MapAccess, SeqAccess, Visitor};
        use std::fmt;

        #[derive(Deserialize)]
        #[serde(field_identifier, rename_all = "snake_case")]
        enum Field {
            Signature,
            Slot,
            TxIndex,
            BlockTime,
            Fee,
            Err,
            Signers,
            Writable,
            Programs,
            Raw,
            ExecVerified,
        }

        struct Sig64Wrapper([u8; 64]);

        impl<'de> Deserialize<'de> for Sig64Wrapper {
            fn deserialize<D2>(d: D2) -> Result<Self, D2::Error>
            where
                D2: serde::Deserializer<'de>,
            {
                serde_sig64::deserialize(d).map(Sig64Wrapper)
            }
        }

        struct StoredTxVisitor;

        impl<'de> Visitor<'de> for StoredTxVisitor {
            type Value = StoredTx;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("struct StoredTx")
            }

            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: SeqAccess<'de>,
            {
                let signature = seq
                    .next_element::<Sig64Wrapper>()?
                    .ok_or_else(|| de::Error::invalid_length(0, &self))?
                    .0;
                let slot = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(1, &self))?;
                let tx_index = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(2, &self))?;
                let block_time = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(3, &self))?;
                let fee = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(4, &self))?;
                let err = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(5, &self))?;
                let signers = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(6, &self))?;
                let writable = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(7, &self))?;
                let programs = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(8, &self))?;
                let raw = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(9, &self))?;
                // Backwards compatibility for legacy 10-field bincode rows lacking trailing `exec_verified`.
                let exec_verified = match seq.next_element::<bool>() {
                    Ok(Some(v)) => v,
                    Ok(None) => false,
                    Err(e) => {
                        let msg = e.to_string().to_ascii_lowercase();
                        if msg.contains("unexpected end of file")
                            || msg.contains("failed to fill whole buffer")
                            || msg.contains("eof")
                        {
                            false
                        } else {
                            return Err(e);
                        }
                    }
                };
                Ok(StoredTx {
                    signature,
                    slot,
                    tx_index,
                    block_time,
                    fee,
                    err,
                    signers,
                    writable,
                    programs,
                    raw,
                    exec_verified,
                })
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                let mut signature = None;
                let mut slot = None;
                let mut tx_index = None;
                let mut block_time = None;
                let mut fee = None;
                let mut err = None;
                let mut signers = None;
                let mut writable = None;
                let mut programs = None;
                let mut raw = None;
                let mut exec_verified = None;

                while let Some(key) = map.next_key::<Field>()? {
                    match key {
                        Field::Signature => {
                            if signature.is_some() {
                                return Err(de::Error::duplicate_field("signature"));
                            }
                            signature = Some(map.next_value::<Sig64Wrapper>()?.0);
                        }
                        Field::Slot => {
                            if slot.is_some() {
                                return Err(de::Error::duplicate_field("slot"));
                            }
                            slot = Some(map.next_value()?);
                        }
                        Field::TxIndex => {
                            if tx_index.is_some() {
                                return Err(de::Error::duplicate_field("tx_index"));
                            }
                            tx_index = Some(map.next_value()?);
                        }
                        Field::BlockTime => {
                            if block_time.is_some() {
                                return Err(de::Error::duplicate_field("block_time"));
                            }
                            block_time = Some(map.next_value()?);
                        }
                        Field::Fee => {
                            if fee.is_some() {
                                return Err(de::Error::duplicate_field("fee"));
                            }
                            fee = Some(map.next_value()?);
                        }
                        Field::Err => {
                            if err.is_some() {
                                return Err(de::Error::duplicate_field("err"));
                            }
                            err = Some(map.next_value()?);
                        }
                        Field::Signers => {
                            if signers.is_some() {
                                return Err(de::Error::duplicate_field("signers"));
                            }
                            signers = Some(map.next_value()?);
                        }
                        Field::Writable => {
                            if writable.is_some() {
                                return Err(de::Error::duplicate_field("writable"));
                            }
                            writable = Some(map.next_value()?);
                        }
                        Field::Programs => {
                            if programs.is_some() {
                                return Err(de::Error::duplicate_field("programs"));
                            }
                            programs = Some(map.next_value()?);
                        }
                        Field::Raw => {
                            if raw.is_some() {
                                return Err(de::Error::duplicate_field("raw"));
                            }
                            raw = Some(map.next_value()?);
                        }
                        Field::ExecVerified => {
                            if exec_verified.is_some() {
                                return Err(de::Error::duplicate_field("exec_verified"));
                            }
                            exec_verified = Some(map.next_value()?);
                        }
                    }
                }

                Ok(StoredTx {
                    signature: signature.ok_or_else(|| de::Error::missing_field("signature"))?,
                    slot: slot.ok_or_else(|| de::Error::missing_field("slot"))?,
                    tx_index: tx_index.ok_or_else(|| de::Error::missing_field("tx_index"))?,
                    block_time: block_time.ok_or_else(|| de::Error::missing_field("block_time"))?,
                    fee: fee.ok_or_else(|| de::Error::missing_field("fee"))?,
                    err: err.ok_or_else(|| de::Error::missing_field("err"))?,
                    signers: signers.ok_or_else(|| de::Error::missing_field("signers"))?,
                    writable: writable.ok_or_else(|| de::Error::missing_field("writable"))?,
                    programs: programs.ok_or_else(|| de::Error::missing_field("programs"))?,
                    raw: raw.ok_or_else(|| de::Error::missing_field("raw"))?,
                    exec_verified: exec_verified.unwrap_or(false),
                })
            }
        }

        const FIELDS: &[&str] = &[
            "signature",
            "slot",
            "tx_index",
            "block_time",
            "fee",
            "err",
            "signers",
            "writable",
            "programs",
            "raw",
            "exec_verified",
        ];
        deserializer.deserialize_struct("StoredTx", FIELDS, StoredTxVisitor)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AddrSigEntry {
    #[serde(with = "serde_sig64")]
    pub signature: [u8; 64],
    pub slot: u64,
    pub tx_index: u32,
    pub block_time: i64,
    pub err: Option<String>,
    #[serde(default)]
    pub exec_verified: bool,
}

/// Legacy V1 layout of [`AddrSigEntry`] (without trailing `exec_verified` flag) used for
/// strict exact-length backwards-compatible binary decoding of existing `CF_ADDR_SIGS` rows.
#[derive(Deserialize)]
struct AddrSigEntryV1 {
    #[serde(with = "serde_sig64")]
    signature: [u8; 64],
    slot: u64,
    tx_index: u32,
    block_time: i64,
    err: Option<String>,
}

impl From<AddrSigEntryV1> for AddrSigEntry {
    fn from(v1: AddrSigEntryV1) -> Self {
        Self {
            signature: v1.signature,
            slot: v1.slot,
            tx_index: v1.tx_index,
            block_time: v1.block_time,
            err: v1.err,
            exec_verified: false,
        }
    }
}

/// Decodes a bincode-serialized [`AddrSigEntry`] from `CF_ADDR_SIGS`, returning `(entry, is_legacy_v1)`.
///
/// Current V2 rows include a trailing `exec_verified: bool` byte (`is_legacy_v1 = false`).
/// Legacy V1 rows lacking the trailing byte decode cleanly with `exec_verified = false` and
/// `is_legacy_v1 = true` only when the byte length matches V1 exactly (rejecting invalid bool bytes).
pub fn decode_addr_sig_entry_with_legacy_flag(
    raw: &[u8],
) -> Result<(AddrSigEntry, bool), bincode::Error> {
    #[derive(Deserialize)]
    struct AddrSigEntryV2Exact {
        #[serde(with = "serde_sig64")]
        signature: [u8; 64],
        slot: u64,
        tx_index: u32,
        block_time: i64,
        err: Option<String>,
        exec_verified: bool,
    }

    match bincode::deserialize::<AddrSigEntryV2Exact>(raw) {
        Ok(v2) => Ok((
            AddrSigEntry {
                signature: v2.signature,
                slot: v2.slot,
                tx_index: v2.tx_index,
                block_time: v2.block_time,
                err: v2.err,
                exec_verified: v2.exec_verified,
            },
            false,
        )),
        Err(v2_err) => {
            if let Ok(v1) = bincode::deserialize::<AddrSigEntryV1>(raw) {
                let candidate = AddrSigEntry::from(v1);
                let expected_v1_len = bincode::serialized_size(&candidate)
                    .ok()
                    .and_then(|n| n.checked_sub(1));
                if expected_v1_len == Some(raw.len() as u64) {
                    return Ok((candidate, true));
                }
            }
            Err(v2_err)
        }
    }
}

/// Decodes a bincode-serialized [`AddrSigEntry`] from `CF_ADDR_SIGS`, supporting both current V2
/// rows (with trailing `exec_verified: bool`) and legacy V1 rows (decoding with `exec_verified = false`).
#[allow(dead_code)]
pub fn decode_addr_sig_entry(raw: &[u8]) -> Result<AddrSigEntry, bincode::Error> {
    decode_addr_sig_entry_with_legacy_flag(raw).map(|(entry, _)| entry)
}

impl<'de> Deserialize<'de> for AddrSigEntry {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        use serde::de::{self, MapAccess, SeqAccess, Visitor};
        use std::fmt;

        #[derive(Deserialize)]
        #[serde(field_identifier, rename_all = "snake_case")]
        enum Field {
            Signature,
            Slot,
            TxIndex,
            BlockTime,
            Err,
            ExecVerified,
        }

        struct Sig64Wrapper([u8; 64]);

        impl<'de> Deserialize<'de> for Sig64Wrapper {
            fn deserialize<D2>(d: D2) -> Result<Self, D2::Error>
            where
                D2: serde::Deserializer<'de>,
            {
                serde_sig64::deserialize(d).map(Sig64Wrapper)
            }
        }

        struct AddrSigEntryVisitor;

        impl<'de> Visitor<'de> for AddrSigEntryVisitor {
            type Value = AddrSigEntry;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("struct AddrSigEntry")
            }

            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: SeqAccess<'de>,
            {
                let signature = seq
                    .next_element::<Sig64Wrapper>()?
                    .ok_or_else(|| de::Error::invalid_length(0, &self))?
                    .0;
                let slot = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(1, &self))?;
                let tx_index = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(2, &self))?;
                let block_time = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(3, &self))?;
                let err = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(4, &self))?;
                // Backwards compatibility for legacy 5-field bincode rows lacking trailing `exec_verified`.
                let exec_verified = match seq.next_element::<bool>() {
                    Ok(Some(v)) => v,
                    Ok(None) => false,
                    Err(e) => {
                        let msg = e.to_string().to_ascii_lowercase();
                        if msg.contains("unexpected end of file")
                            || msg.contains("failed to fill whole buffer")
                            || msg.contains("eof")
                        {
                            false
                        } else {
                            return Err(e);
                        }
                    }
                };
                Ok(AddrSigEntry {
                    signature,
                    slot,
                    tx_index,
                    block_time,
                    err,
                    exec_verified,
                })
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                let mut signature = None;
                let mut slot = None;
                let mut tx_index = None;
                let mut block_time = None;
                let mut err = None;
                let mut exec_verified = None;

                while let Some(key) = map.next_key::<Field>()? {
                    match key {
                        Field::Signature => {
                            if signature.is_some() {
                                return Err(de::Error::duplicate_field("signature"));
                            }
                            signature = Some(map.next_value::<Sig64Wrapper>()?.0);
                        }
                        Field::Slot => {
                            if slot.is_some() {
                                return Err(de::Error::duplicate_field("slot"));
                            }
                            slot = Some(map.next_value()?);
                        }
                        Field::TxIndex => {
                            if tx_index.is_some() {
                                return Err(de::Error::duplicate_field("tx_index"));
                            }
                            tx_index = Some(map.next_value()?);
                        }
                        Field::BlockTime => {
                            if block_time.is_some() {
                                return Err(de::Error::duplicate_field("block_time"));
                            }
                            block_time = Some(map.next_value()?);
                        }
                        Field::Err => {
                            if err.is_some() {
                                return Err(de::Error::duplicate_field("err"));
                            }
                            err = Some(map.next_value()?);
                        }
                        Field::ExecVerified => {
                            if exec_verified.is_some() {
                                return Err(de::Error::duplicate_field("exec_verified"));
                            }
                            exec_verified = Some(map.next_value()?);
                        }
                    }
                }

                Ok(AddrSigEntry {
                    signature: signature.ok_or_else(|| de::Error::missing_field("signature"))?,
                    slot: slot.ok_or_else(|| de::Error::missing_field("slot"))?,
                    tx_index: tx_index.ok_or_else(|| de::Error::missing_field("tx_index"))?,
                    block_time: block_time.ok_or_else(|| de::Error::missing_field("block_time"))?,
                    err: err.ok_or_else(|| de::Error::missing_field("err"))?,
                    exec_verified: exec_verified.unwrap_or(false),
                })
            }
        }

        const FIELDS: &[&str] = &[
            "signature",
            "slot",
            "tx_index",
            "block_time",
            "err",
            "exec_verified",
        ];
        deserializer.deserialize_struct("AddrSigEntry", FIELDS, AddrSigEntryVisitor)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotProgress {
    pub status: String,
    pub peer: Option<String>,
    pub snapshot_slot: u64,
    pub bytes_downloaded: u64,
    pub total_bytes: u64,
    pub accounts_loaded: u64,
    pub owner_tokens_loaded: u64,
    /// Why the full snapshot is not ready yet.
    pub reason: Option<String>,
    pub last_error: Option<String>,
}

impl Default for SnapshotProgress {
    fn default() -> Self {
        Self {
            status: "idle".to_string(),
            peer: None,
            snapshot_slot: 0,
            bytes_downloaded: 0,
            total_bytes: 0,
            accounts_loaded: 0,
            owner_tokens_loaded: 0,
            reason: None,
            last_error: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StateStats {
    pub ready: bool,
    pub snapshot_ready: bool,
    pub snapshot_slot: u64,
    pub indexed_slot: u64,
    pub accounts_count: u64,
    pub owner_tokens_count: u64,
    pub blocks_count: u64,
    pub txs_count: u64,
    pub sigs_count: u64,
    pub disk_bytes: u64,
    pub snapshot: SnapshotProgress,
}

/// Parses SPL Token or Token-2022 account metadata from raw account owner + data.
///
/// Returns `Some((mint, token_owner, amount, program_tag))` where `program_tag` is
/// `0` for SPL Token and `1` for Token-2022, only for valid `>= 165`-byte initialized
/// (`data[108] != 0`) token accounts (rejecting uninitialized accounts, Token-2022 mints
/// with extensions, and multisig accounts).
pub fn parse_token_account_meta(
    owner: &[u8; 32],
    data: &[u8],
) -> Option<([u8; 32], [u8; 32], u64, u8)> {
    let program_tag = if *owner == SPL_TOKEN_PROGRAM_ID {
        TOKEN_PROGRAM_TAG_SPL
    } else if *owner == TOKEN_2022_PROGRAM_ID {
        TOKEN_PROGRAM_TAG_2022
    } else {
        return None;
    };

    if data.len() < 165 {
        return None;
    }

    // AccountState byte: 0 = Uninitialized, 1 = Initialized, 2 = Frozen.
    let state = data[108];
    if state == 0 || state > 2 {
        return None;
    }

    // Reject Token-2022 Mint accounts with TLV extensions (AccountType::Mint == 1 at byte 165).
    if program_tag == TOKEN_PROGRAM_TAG_2022 && data.len() > 165 && data[165] == 1 {
        return None;
    }

    // Validate SPL COption tags (must be 0 or 1) to prevent misclassifying 355-byte Multisigs.
    let delegate_opt = u32::from_le_bytes(data[72..76].try_into().ok()?);
    let is_native_opt = u32::from_le_bytes(data[109..113].try_into().ok()?);
    let close_auth_opt = u32::from_le_bytes(data[129..133].try_into().ok()?);
    if delegate_opt > 1 || is_native_opt > 1 || close_auth_opt > 1 {
        return None;
    }

    let mut mint = [0u8; 32];
    mint.copy_from_slice(&data[0..32]);

    let mut token_owner = [0u8; 32];
    token_owner.copy_from_slice(&data[32..64]);

    let amount = u64::from_le_bytes(data[64..72].try_into().ok()?);

    Some((mint, token_owner, amount, program_tag))
}

/// Decodes a Base58 string into a 32-byte pubkey.
pub fn decode_pubkey(s: &str) -> Option<[u8; 32]> {
    let mut out = [0u8; 32];
    let len = bs58::decode(s).onto(&mut out).ok()?;
    if len == 32 {
        Some(out)
    } else {
        None
    }
}

/// Encodes a 32-byte pubkey into canonical Base58.
pub fn encode_pubkey(key: &[u8; 32]) -> String {
    bs58::encode(key).into_string()
}

/// Decodes a Base58 string into a 64-byte signature.
pub fn decode_signature(s: &str) -> Option<[u8; 64]> {
    let mut out = [0u8; 64];
    let len = bs58::decode(s).onto(&mut out).ok()?;
    if len == 64 {
        Some(out)
    } else {
        None
    }
}

/// Encodes a 64-byte signature into canonical Base58.
pub fn encode_signature(sig: &[u8; 64]) -> String {
    bs58::encode(sig).into_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn program_id_constants_match_bs58() {
        let cases: &[([u8; 32], &str)] = &[
            (SPL_TOKEN_PROGRAM_ID, "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
            (TOKEN_2022_PROGRAM_ID, "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"),
            (SYSTEM_PROGRAM_ID, "11111111111111111111111111111111"),
            (COMPUTE_BUDGET_PROGRAM_ID, "ComputeBudget111111111111111111111111111111"),
            (MEMO_V1_PROGRAM_ID, "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo"),
            (MEMO_V2_PROGRAM_ID, "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"),
            (ALT_PROGRAM_ID, "AddressLookupTab1e1111111111111111111111111"),
            (VOTE_PROGRAM_ID, "Vote111111111111111111111111111111111111111"),
            (WRAPPED_SOL_MINT, "So11111111111111111111111111111111111111112"),
            (INCINERATOR_ID, "1nc1nerator11111111111111111111111111111111"),
        ];

        for (actual, expected_b58) in cases {
            let decoded = bs58::decode(expected_b58).into_vec().expect("valid bs58");
            assert_eq!(decoded.len(), 32);
            assert_eq!(actual.as_slice(), decoded.as_slice(), "mismatch for {expected_b58}");
            assert_eq!(encode_pubkey(actual), *expected_b58);
            assert_eq!(decode_pubkey(expected_b58), Some(*actual));
        }
    }

    #[test]
    fn parse_token_account_meta_handles_spl_and_token_2022() {
        let mint = [0x11u8; 32];
        let wallet = [0x22u8; 32];
        let amount: u64 = 123_456_789;

        let mut data = vec![0u8; 165];
        data[0..32].copy_from_slice(&mint);
        data[32..64].copy_from_slice(&wallet);
        data[64..72].copy_from_slice(&amount.to_le_bytes());
        data[108] = 1; // Initialized

        assert_eq!(
            parse_token_account_meta(&SPL_TOKEN_PROGRAM_ID, &data),
            Some((mint, wallet, amount, 0))
        );

        // Frozen state (2) is also an initialized token account.
        data[108] = 2;
        assert_eq!(
            parse_token_account_meta(&SPL_TOKEN_PROGRAM_ID, &data),
            Some((mint, wallet, amount, 0))
        );

        // Uninitialized (0) must be rejected.
        data[108] = 0;
        assert_eq!(parse_token_account_meta(&SPL_TOKEN_PROGRAM_ID, &data), None);

        // Token-2022 with TLV AccountType::Account (2) succeeds.
        let mut t22 = vec![0u8; 170];
        t22[0..32].copy_from_slice(&mint);
        t22[32..64].copy_from_slice(&wallet);
        t22[64..72].copy_from_slice(&amount.to_le_bytes());
        t22[108] = 1;
        t22[165] = 2; // AccountType::Account
        assert_eq!(
            parse_token_account_meta(&TOKEN_2022_PROGRAM_ID, &t22),
            Some((mint, wallet, amount, 1))
        );

        // Token-2022 with AccountType::Mint (1) must be rejected.
        t22[165] = 1;
        assert_eq!(parse_token_account_meta(&TOKEN_2022_PROGRAM_ID, &t22), None);

        // Non-token owner rejected.
        assert_eq!(parse_token_account_meta(&SYSTEM_PROGRAM_ID, &data), None);

        // Too-short data rejected (e.g. 82-byte mint).
        let short = vec![1u8; 82];
        assert_eq!(parse_token_account_meta(&SPL_TOKEN_PROGRAM_ID, &short), None);
    }

    #[test]
    fn structs_roundtrip_bincode_and_json() {
        let mut sig = [0u8; 64];
        for (i, b) in sig.iter_mut().enumerate() {
            *b = (i as u8).wrapping_mul(3).wrapping_add(1);
        }

        let tx = StoredTx {
            signature: sig,
            slot: 310_000_000,
            tx_index: 42,
            block_time: 1_750_000_000,
            fee: 5_000,
            err: None,
            signers: vec![[1u8; 32]],
            writable: vec![[1u8; 32], [2u8; 32]],
            programs: vec![SYSTEM_PROGRAM_ID],
            raw: vec![1, 2, 3, 4],
            exec_verified: true,
        };
        let bin = bincode::serialize(&tx).expect("bincode serialize StoredTx");
        let tx_back: StoredTx = bincode::deserialize(&bin).expect("bincode deserialize StoredTx");
        assert_eq!(tx, tx_back);
        assert_eq!(decode_stored_tx(&bin).expect("decode_stored_tx v2"), tx);

        // Legacy V1 binary row (exact prefix without trailing `exec_verified` byte) must decode cleanly with `exec_verified = false`.
        let legacy_bin = &bin[..bin.len() - 1];
        let legacy_direct: StoredTx =
            bincode::deserialize(legacy_bin).expect("bincode deserialize legacy StoredTx");
        assert!(!legacy_direct.exec_verified);
        assert_eq!(legacy_direct.signature, tx.signature);
        assert_eq!(legacy_direct.slot, tx.slot);
        assert_eq!(legacy_direct.raw, tx.raw);
        let legacy_helper = decode_stored_tx(legacy_bin).expect("decode_stored_tx legacy v1");
        assert_eq!(legacy_helper, legacy_direct);

        // Corrupted trailing bool byte (e.g. 2) must be rejected cleanly.
        let mut corrupt_bin = bin.clone();
        *corrupt_bin.last_mut().unwrap() = 2;
        assert!(decode_stored_tx(&corrupt_bin).is_err());
        assert!(bincode::deserialize::<StoredTx>(&corrupt_bin).is_err());

        let js = serde_json::to_string(&tx).expect("json serialize StoredTx");
        let tx_js: StoredTx = serde_json::from_str(&js).expect("json deserialize StoredTx");
        assert_eq!(tx, tx_js);

        // Legacy JSON missing `exec_verified` must default to `false`.
        let mut js_val: serde_json::Value = serde_json::from_str(&js).unwrap();
        js_val.as_object_mut().unwrap().remove("exec_verified");
        let legacy_js: StoredTx = serde_json::from_value(js_val).expect("legacy json StoredTx");
        assert!(!legacy_js.exec_verified);
        assert_eq!(legacy_js.signature, tx.signature);

        let entry = AddrSigEntry {
            signature: sig,
            slot: 310_000_000,
            tx_index: 42,
            block_time: 1_750_000_000,
            err: Some("Custom(1)".to_string()),
            exec_verified: true,
        };
        let entry_bin = bincode::serialize(&entry).expect("bincode serialize AddrSigEntry");
        let entry_back: AddrSigEntry =
            bincode::deserialize(&entry_bin).expect("bincode deserialize AddrSigEntry");
        assert_eq!(entry, entry_back);
        let (v2_decoded, is_legacy_v2) =
            decode_addr_sig_entry_with_legacy_flag(&entry_bin).expect("decode V2 AddrSigEntry");
        assert_eq!(v2_decoded, entry);
        assert!(!is_legacy_v2);

        // Legacy V1 AddrSigEntry (exact prefix without trailing `exec_verified` byte) must decode with `exec_verified = false`.
        let legacy_entry_bin = &entry_bin[..entry_bin.len() - 1];
        let legacy_entry_direct: AddrSigEntry =
            bincode::deserialize(legacy_entry_bin).expect("bincode deserialize legacy AddrSigEntry");
        assert!(!legacy_entry_direct.exec_verified);
        assert_eq!(legacy_entry_direct.signature, entry.signature);
        assert_eq!(legacy_entry_direct.slot, entry.slot);
        assert_eq!(legacy_entry_direct.err, entry.err);
        let (legacy_entry_helper, is_legacy_v1) =
            decode_addr_sig_entry_with_legacy_flag(legacy_entry_bin)
                .expect("decode V1 AddrSigEntry");
        assert!(is_legacy_v1);
        assert_eq!(legacy_entry_helper, legacy_entry_direct);
        assert_eq!(
            decode_addr_sig_entry(legacy_entry_bin).expect("decode_addr_sig_entry V1"),
            legacy_entry_direct
        );

        // Corrupted trailing bool byte (e.g. 2) must be rejected cleanly.
        let mut corrupt_entry_bin = entry_bin.clone();
        *corrupt_entry_bin.last_mut().unwrap() = 2;
        assert!(decode_addr_sig_entry(&corrupt_entry_bin).is_err());
        assert!(bincode::deserialize::<AddrSigEntry>(&corrupt_entry_bin).is_err());

        // Legacy JSON missing `exec_verified` must default to `false`.
        let entry_js = serde_json::to_string(&entry).expect("json serialize AddrSigEntry");
        let entry_js_back: AddrSigEntry =
            serde_json::from_str(&entry_js).expect("json deserialize AddrSigEntry");
        assert_eq!(entry_js_back, entry);
        let mut entry_js_val: serde_json::Value = serde_json::from_str(&entry_js).unwrap();
        entry_js_val.as_object_mut().unwrap().remove("exec_verified");
        let legacy_entry_js: AddrSigEntry =
            serde_json::from_value(entry_js_val).expect("legacy json AddrSigEntry");
        assert!(!legacy_entry_js.exec_verified);
        assert_eq!(legacy_entry_js.signature, entry.signature);

        let progress = SnapshotProgress::default();
        assert_eq!(progress.status, "idle");
        assert_eq!(progress.snapshot_slot, 0);
        assert!(progress.peer.is_none());
        assert!(progress.last_error.is_none());
    }
}
