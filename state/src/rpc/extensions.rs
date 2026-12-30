//! What a mint or a token account of Token-2022 says beyond the plain token program: who takes a fee, who may
//! move or freeze the tokens, what the token is called. In JSON it looks like in Solana's own RPC, because a
//! wallet that finds nothing here takes it for a token without any of that.

use super::units::entries;
use crate::types::{encode_pubkey, StoredAccount};
use base64::Engine as _;
use serde_json::{json, Map, Value};

#[derive(Clone, Copy)]
enum Field {
    Address,
    /// Nothing but zeros means that there is none.
    MaybeAddress,
    /// Something for the cryptography of hidden amounts, of so many bytes.
    Bytes(usize),
    MaybeBytes(usize),
    Flag,
    I16,
    I64,
    U64,
    Factor,
    State,
    Fee,
}

use Field::*;

/// The entries of an account in their order. One that nobody here can read is still said to be there.
pub(super) fn extensions(account: &StoredAccount) -> Vec<Value> {
    let read = entries(account).map(|(kind, value)| match kind {
        TOKEN_METADATA => metadata(value).map(|state| ("tokenMetadata", state)),
        _ => form_of(kind).and_then(|(name, fields)| Some((name, state(fields, value)?))),
    });
    let json = read.map(|extension| match extension {
        Some((name, Value::Null)) => json!({ "extension": name }),
        Some((name, state)) => json!({ "extension": name, "state": state }),
        None => json!({ "extension": "unparseableExtension" }),
    });
    json.collect()
}

const TOKEN_METADATA: u16 = 19;

fn form_of(kind: u16) -> Option<(&'static str, &'static [(&'static str, Field)])> {
    Some(match kind {
        1 => (
            "transferFeeConfig",
            &[
                ("transferFeeConfigAuthority", MaybeAddress),
                ("withdrawWithheldAuthority", MaybeAddress),
                ("withheldAmount", U64),
                ("olderTransferFee", Fee),
                ("newerTransferFee", Fee),
            ],
        ),
        2 => ("transferFeeAmount", &[("withheldAmount", U64)]),
        3 => ("mintCloseAuthority", &[("closeAuthority", MaybeAddress)]),
        4 => (
            "confidentialTransferMint",
            &[
                ("authority", MaybeAddress),
                ("autoApproveNewAccounts", Flag),
                ("auditorElgamalPubkey", MaybeBytes(32)),
            ],
        ),
        5 => (
            "confidentialTransferAccount",
            &[
                ("approved", Flag),
                ("elgamalPubkey", Bytes(32)),
                ("pendingBalanceLo", Bytes(64)),
                ("pendingBalanceHi", Bytes(64)),
                ("availableBalance", Bytes(64)),
                ("decryptableAvailableBalance", Bytes(36)),
                ("allowConfidentialCredits", Flag),
                ("allowNonConfidentialCredits", Flag),
                ("pendingBalanceCreditCounter", U64),
                ("maximumPendingBalanceCreditCounter", U64),
                ("expectedPendingBalanceCreditCounter", U64),
                ("actualPendingBalanceCreditCounter", U64),
            ],
        ),
        6 => ("defaultAccountState", &[("accountState", State)]),
        7 => ("immutableOwner", &[]),
        8 => ("memoTransfer", &[("requireIncomingTransferMemos", Flag)]),
        9 => ("nonTransferable", &[]),
        10 => (
            "interestBearingConfig",
            &[
                ("rateAuthority", MaybeAddress),
                ("initializationTimestamp", I64),
                ("preUpdateAverageRate", I16),
                ("lastUpdateTimestamp", I64),
                ("currentRate", I16),
            ],
        ),
        11 => ("cpiGuard", &[("lockCpi", Flag)]),
        12 => ("permanentDelegate", &[("delegate", MaybeAddress)]),
        13 => ("nonTransferableAccount", &[]),
        14 => ("transferHook", &[("authority", MaybeAddress), ("programId", MaybeAddress)]),
        15 => ("transferHookAccount", &[("transferring", Flag)]),
        16 => (
            "confidentialTransferFeeConfig",
            &[
                ("authority", MaybeAddress),
                ("withdrawWithheldAuthorityElgamalPubkey", Bytes(32)),
                ("harvestToMintEnabled", Flag),
                ("withheldAmount", Bytes(64)),
            ],
        ),
        17 => ("confidentialTransferFeeAmount", &[("withheldAmount", Bytes(64))]),
        18 => ("metadataPointer", &[("authority", MaybeAddress), ("metadataAddress", MaybeAddress)]),
        20 => ("groupPointer", &[("authority", MaybeAddress), ("groupAddress", MaybeAddress)]),
        21 => (
            "tokenGroup",
            &[("updateAuthority", MaybeAddress), ("mint", Address), ("size", U64), ("maxSize", U64)],
        ),
        22 => ("groupMemberPointer", &[("authority", MaybeAddress), ("memberAddress", MaybeAddress)]),
        23 => ("tokenGroupMember", &[("mint", Address), ("group", Address), ("memberNumber", U64)]),
        24 => (
            "confidentialMintBurn",
            &[
                ("confidentialSupply", Bytes(64)),
                ("decryptableSupply", Bytes(36)),
                ("supplyElgamalPubkey", Bytes(32)),
                ("pendingBurn", Bytes(64)),
            ],
        ),
        25 => (
            "scaledUiAmountConfig",
            &[
                ("authority", MaybeAddress),
                ("multiplier", Factor),
                ("newMultiplierEffectiveTimestamp", I64),
                ("newMultiplier", Factor),
            ],
        ),
        26 => ("pausableConfig", &[("authority", MaybeAddress), ("paused", Flag)]),
        27 => ("pausableAccount", &[]),
        28 => ("permissionedBurnConfig", &[("authority", MaybeAddress)]),
        _ => return None,
    })
}

/// The fields of an entry, which have to fill it. `Null` for one that says all by being there.
fn state(fields: &[(&str, Field)], mut value: &[u8]) -> Option<Value> {
    if fields.is_empty() {
        return Some(Value::Null);
    }
    let mut state = Map::new();
    for (name, field) in fields {
        state.insert(name.to_string(), field.read(&mut value)?);
    }
    value.is_empty().then_some(Value::Object(state))
}

impl Field {
    fn read(self, from: &mut &[u8]) -> Option<Value> {
        let base64 = |bytes: &[u8]| json!(base64::engine::general_purpose::STANDARD.encode(bytes));
        let is_there = |bytes: &[u8]| bytes.iter().any(|byte| *byte != 0);
        Some(match self {
            Address => json!(encode_pubkey(&fixed(from)?)),
            MaybeAddress => json!(Some(fixed(from)?).filter(|key| is_there(key)).map(|key| encode_pubkey(&key))),
            Bytes(count) => base64(take(from, count)?),
            MaybeBytes(count) => Some(take(from, count)?).filter(|bytes| is_there(bytes)).map_or(Value::Null, base64),
            Flag => json!(is_there(take(from, 1)?)),
            I16 => json!(i16::from_le_bytes(fixed(from)?)),
            I64 => json!(i64::from_le_bytes(fixed(from)?)),
            U64 => json!(u64::from_le_bytes(fixed(from)?)),
            Factor => json!(f64::from_le_bytes(fixed(from)?).to_string()),
            State => json!(match fixed::<1>(from)? {
                [1] => "initialized",
                [2] => "frozen",
                _ => "uninitialized",
            }),
            Fee => json!({
                "epoch": u64::from_le_bytes(fixed(from)?),
                "maximumFee": u64::from_le_bytes(fixed(from)?),
                "transferFeeBasisPoints": u16::from_le_bytes(fixed(from)?),
            }),
        })
    }
}

/// The name and the picture of a token in its own mint.
fn metadata(mut value: &[u8]) -> Option<Value> {
    let from = &mut value;
    let (update_authority, mint) = (MaybeAddress.read(from)?, Address.read(from)?);
    let (name, symbol, uri) = (text(from)?, text(from)?, text(from)?);
    let more = (0..u32::from_le_bytes(fixed(from)?)).map(|_| Some([text(from)?, text(from)?]));
    let more = more.collect::<Option<Vec<_>>>()?;
    Some(json!({
        "updateAuthority": update_authority,
        "mint": mint,
        "name": name,
        "symbol": symbol,
        "uri": uri,
        "additionalMetadata": more,
    }))
}

fn take<'a>(from: &mut &'a [u8], count: usize) -> Option<&'a [u8]> {
    let (taken, rest) = from.split_at_checked(count)?;
    *from = rest;
    Some(taken)
}

fn fixed<const N: usize>(from: &mut &[u8]) -> Option<[u8; N]> {
    take(from, N)?.try_into().ok()
}

fn text(from: &mut &[u8]) -> Option<String> {
    let length = u32::from_le_bytes(fixed(from)?);
    String::from_utf8(take(from, length as usize)?.to_vec()).ok()
}

#[cfg(test)]
mod tests {
    use super::super::tests::make_token_account_data;
    use super::super::units::tests::{mint_with, multiplier};
    use super::super::units::{MintUnits, Units};
    use super::super::{encode_account_value, stream_token_accounts_response, AccountEncoding};
    use super::*;
    use crate::db::CachedOwnerToken;
    use crate::types::{SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID};
    use std::sync::Arc;

    const KEY: [u8; 32] = [3; 32];

    fn written(entry: (u16, Vec<u8>)) -> Value {
        // An entry without a value stands before it.
        let mut found = extensions(&mint_with(6, 1, &[(9, Vec::new()), entry]));
        assert_eq!((found.len(), &found[0]), (2, &json!({ "extension": "nonTransferable" })));
        found.remove(1)
    }

    #[test]
    fn the_powers_over_a_token_are_told() {
        let key = encode_pubkey(&KEY);
        let fee = |epoch: u64, most: u64, points: u16| {
            [&epoch.to_le_bytes()[..], &most.to_le_bytes(), &points.to_le_bytes()].concat()
        };
        let fees = [&KEY[..], &[0; 32], &7_u64.to_le_bytes(), &fee(1, 5, 100), &fee(2, 6, 250)].concat();
        assert_eq!(
            written((1, fees.clone())),
            json!({ "extension": "transferFeeConfig", "state": {
                "transferFeeConfigAuthority": key,
                "withdrawWithheldAuthority": null,
                "withheldAmount": 7,
                "olderTransferFee": { "epoch": 1, "maximumFee": 5, "transferFeeBasisPoints": 100 },
                "newerTransferFee": { "epoch": 2, "maximumFee": 6, "transferFeeBasisPoints": 250 },
            } })
        );
        assert_eq!(
            written((12, KEY.to_vec())),
            json!({ "extension": "permanentDelegate", "state": { "delegate": key } })
        );
        assert_eq!(
            written((14, [[0; 32], KEY].concat())),
            json!({ "extension": "transferHook", "state": { "authority": null, "programId": key } })
        );
        assert_eq!(
            written((6, vec![2])),
            json!({ "extension": "defaultAccountState", "state": { "accountState": "frozen" } })
        );
        assert_eq!(
            written((26, [&KEY[..], &[1]].concat())),
            json!({ "extension": "pausableConfig", "state": { "authority": key, "paused": true } })
        );
        assert_eq!(
            written(multiplier(1.0, 1_000, 2.5)),
            json!({ "extension": "scaledUiAmountConfig", "state": {
                "authority": encode_pubkey(&[9; 32]),
                "multiplier": "1",
                "newMultiplierEffectiveTimestamp": 1_000,
                "newMultiplier": "2.5",
            } })
        );
        // It is said that there is something, also if nobody can read it.
        for entry in [(1, fees[1..].to_vec()), (12, vec![1; 33]), (700, vec![1; 8]), (19, vec![1; 70])] {
            assert_eq!(written(entry), json!({ "extension": "unparseableExtension" }));
        }
    }

    #[test]
    fn a_token_tells_its_name() {
        let text = |text: &str| [&(text.len() as u32).to_le_bytes()[..], text.as_bytes()].concat();
        let start = [&KEY[..], &[4; 32], &text("Blood"), &text("BLOOD"), &text("https://bloodclient.app/m.json")].concat();
        let more = [&1_u32.to_le_bytes()[..], &text("color"), &text("red")].concat();
        for (more, told) in [(more, json!([["color", "red"]])), (0_u32.to_le_bytes().to_vec(), json!([]))] {
            assert_eq!(
                written((19, [&start[..], &more].concat())),
                json!({ "extension": "tokenMetadata", "state": {
                    "updateAuthority": encode_pubkey(&KEY),
                    "mint": encode_pubkey(&[4; 32]),
                    "name": "Blood",
                    "symbol": "BLOOD",
                    "uri": "https://bloodclient.app/m.json",
                    "additionalMetadata": told,
                } })
            );
        }
    }

    /// The lists of an owner have a writer of their own, because they are asked for so often.
    #[test]
    fn both_writers_of_token_accounts_say_the_same() {
        let (mint, owner) = ([5; 32], [6; 32]);
        let set = |data: &mut Vec<u8>, at: usize, bytes: &[u8]| data[at..at + bytes.len()].copy_from_slice(bytes);
        for amount in [0, 1, 1_500_000, 1_234_567_890_123_456_789, u64::MAX] {
            let plain = make_token_account_data(mint, owner, amount);
            let mut wrapped = plain.clone();
            set(&mut wrapped, 109, &[1, 0, 0, 0]);
            set(&mut wrapped, 113, &2_039_280_u64.to_le_bytes());
            let mut lent = plain.clone();
            set(&mut lent, 72, &[&[1, 0, 0, 0][..], &KEY].concat());
            set(&mut lent, 121, &77_u64.to_le_bytes());
            set(&mut lent, 129, &[&[1, 0, 0, 0][..], &KEY].concat());
            set(&mut lent, 108, &[2]);
            let more = [&plain[..], &[2], &[7, 0, 0, 0], &[2, 0, 8, 0], &5_u64.to_le_bytes()].concat();

            let of_2022 = [(TOKEN_2022_PROGRAM_ID, more), (TOKEN_2022_PROGRAM_ID, plain.clone())];
            let of_token = [plain, wrapped, lent].map(|data| (SPL_TOKEN_PROGRAM_ID, data));
            for (owner_program, data) in of_token.into_iter().chain(of_2022) {
                let account = StoredAccount { owner: owner_program, data, ..mint_with(0, 0, &[]) };
                for decimals in [0, 6, 9, 19, 20, 255] {
                    let units = MintUnits::from([(mint, Units::plain(decimals))]);
                    let one = encode_account_value(&[7; 32], &account, AccountEncoding::JsonParsed, None, &units).unwrap();
                    let list = [(CachedOwnerToken::from_parts([7; 32], mint, 0), Arc::new(account.clone()))];
                    let bytes = stream_token_accounts_response(
                        &json!(1),
                        9,
                        &encode_pubkey(&owner),
                        &owner,
                        &list,
                        AccountEncoding::JsonParsed,
                        None,
                        &units,
                    );
                    let list: Value = serde_json::from_slice(&bytes.unwrap()).unwrap();
                    let number = |json: &Value| json.pointer("/data/parsed/info/tokenAmount/uiAmount").cloned();
                    let (mut one, mut other) = (one, list["result"]["value"][0]["account"].clone());
                    let (a, b) = (number(&one).unwrap(), number(&other).unwrap());
                    assert_eq!((a.is_null(), a.as_f64()), (decimals >= 20 && amount > 0, b.as_f64()));
                    for json in [&mut one, &mut other] {
                        for name in ["tokenAmount", "rentExemptReserve", "delegatedAmount"] {
                            if let Some(found) = json.pointer_mut(&format!("/data/parsed/info/{name}/uiAmount")) {
                                *found = json!(found.as_f64());
                            }
                        }
                    }
                    assert_eq!(one, other, "{amount} with {decimals} decimals");
                }
            }
        }
    }
}
