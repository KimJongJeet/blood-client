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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AddrSigEntry {
    #[serde(with = "serde_sig64")]
    pub signature: [u8; 64],
    pub slot: u64,
    pub tx_index: u32,
    pub block_time: i64,
    pub err: Option<String>,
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
        };
        let bin = bincode::serialize(&tx).expect("bincode serialize StoredTx");
        let tx_back: StoredTx = bincode::deserialize(&bin).expect("bincode deserialize StoredTx");
        assert_eq!(tx, tx_back);

        let js = serde_json::to_string(&tx).expect("json serialize StoredTx");
        let tx_js: StoredTx = serde_json::from_str(&js).expect("json deserialize StoredTx");
        assert_eq!(tx, tx_js);

        let entry = AddrSigEntry {
            signature: sig,
            slot: 310_000_000,
            tx_index: 42,
            block_time: 1_750_000_000,
            err: Some("Custom(1)".to_string()),
        };
        let entry_bin = bincode::serialize(&entry).expect("bincode serialize AddrSigEntry");
        let entry_back: AddrSigEntry =
            bincode::deserialize(&entry_bin).expect("bincode deserialize AddrSigEntry");
        assert_eq!(entry, entry_back);

        let progress = SnapshotProgress::default();
        assert_eq!(progress.status, "idle");
        assert_eq!(progress.snapshot_slot, 0);
        assert!(progress.peer.is_none());
        assert!(progress.last_error.is_none());
    }
}
