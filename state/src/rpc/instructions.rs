//! Instructions of the best known programs in words, as Solana gives them with `jsonParsed`: the system
//! program, both token programs, associated token accounts and memos. An instruction that is not understood
//! here, or has too little data or too few accounts, is not half told: the caller gives its accounts and data.

use super::{encode_pubkey, token_amount_json};
use crate::types::{
    decode_base58_32, MEMO_V1_PROGRAM_ID, MEMO_V2_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID,
    SYSTEM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID,
};
use serde_json::{json, Map, Value};

const ASSOCIATED_TOKEN_PROGRAM_ID: [u8; 32] =
    decode_base58_32("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

/// Who may hand over what, in the order of their numbers in `SetAuthority`. The first four are those of both
/// token programs, the others belong to extensions.
const AUTHORITIES: [&str; 17] = [
    "mintTokens",
    "freezeAccount",
    "accountOwner",
    "closeAccount",
    "transferFeeConfig",
    "withheldWithdraw",
    "closeMint",
    "interestRate",
    "permanentDelegate",
    "confidentialTransferMint",
    "transferHookProgramId",
    "confidentialTransferFeeConfig",
    "metadataPointer",
    "groupPointer",
    "groupMemberPointer",
    "scaledUiAmount",
    "pause",
];

/// The data of an instruction, read from front to back.
struct Data<'a>(&'a [u8]);

impl Data<'_> {
    fn take<const N: usize>(&mut self) -> Option<[u8; N]> {
        let (head, rest) = self.0.split_first_chunk::<N>()?;
        self.0 = rest;
        Some(*head)
    }

    fn u8(&mut self) -> Option<u8> {
        self.take::<1>().map(|[byte]| byte)
    }

    fn u64(&mut self) -> Option<u64> {
        self.take().map(u64::from_le_bytes)
    }

    fn key(&mut self) -> Option<String> {
        self.take().map(|key| encode_pubkey(&key))
    }

    /// A key that may be left out.
    fn key_option(&mut self) -> Option<Option<String>> {
        match self.u8()? {
            0 => Some(None),
            1 => self.key().map(Some),
            _ => None,
        }
    }

    fn text(&mut self) -> Option<String> {
        let length = usize::try_from(self.u64()?).ok()?;
        let (text, rest) = self.0.split_at_checked(length)?;
        self.0 = rest;
        String::from_utf8(text.to_vec()).ok()
    }
}

/// The accounts of an instruction.
#[derive(Clone, Copy)]
struct Accounts<'a>(&'a [String]);

impl Accounts<'_> {
    fn at(&self, index: usize) -> Option<&str> {
        self.0.get(index).map(String::as_str)
    }

    /// Adds who has signed: the account at `index` alone, or as a multisig with its signers behind it.
    fn signed(&self, info: &mut Value, index: usize, alone: &str, multisig: &str) -> Option<()> {
        let owner = self.at(index)?;
        let signers = &self.0[index + 1..];
        if signers.is_empty() {
            info[alone] = json!(owner);
        } else {
            info[multisig] = json!(owner);
            info["signers"] = json!(signers);
        }
        Some(())
    }
}

/// The instruction in words with the name of its program: `{ "program", "parsed" }`.
pub(super) fn in_words(
    program: &[u8; 32],
    accounts: &[String],
    data: &[u8],
) -> Option<Map<String, Value>> {
    let (accounts, mut data) = (Accounts(accounts), Data(data));
    let (name, parsed) = match *program {
        SYSTEM_PROGRAM_ID => ("system", system(accounts, &mut data)?),
        SPL_TOKEN_PROGRAM_ID | TOKEN_2022_PROGRAM_ID => ("spl-token", token(accounts, &mut data)?),
        ASSOCIATED_TOKEN_PROGRAM_ID => {
            ("spl-associated-token-account", associated_token(accounts, &mut data)?)
        }
        MEMO_V1_PROGRAM_ID | MEMO_V2_PROGRAM_ID => {
            ("spl-memo", json!(std::str::from_utf8(data.0).ok()?))
        }
        _ => return None,
    };
    let mut out = Map::new();
    out.insert("program".to_string(), json!(name));
    out.insert("parsed".to_string(), parsed);
    Some(out)
}

fn said(kind: &str, info: Value) -> Option<Value> {
    Some(json!({ "type": kind, "info": info }))
}

fn system(accounts: Accounts<'_>, data: &mut Data<'_>) -> Option<Value> {
    let at = |index| accounts.at(index);
    match u32::from_le_bytes(data.take()?) {
        0 => said(
            "createAccount",
            json!({
                "source": at(0)?,
                "newAccount": at(1)?,
                "lamports": data.u64()?,
                "space": data.u64()?,
                "owner": data.key()?,
            }),
        ),
        1 => said("assign", json!({ "account": at(0)?, "owner": data.key()? })),
        2 => said(
            "transfer",
            json!({ "source": at(0)?, "destination": at(1)?, "lamports": data.u64()? }),
        ),
        3 => said(
            "createAccountWithSeed",
            json!({
                "source": at(0)?,
                "newAccount": at(1)?,
                "base": data.key()?,
                "seed": data.text()?,
                "lamports": data.u64()?,
                "space": data.u64()?,
                "owner": data.key()?,
            }),
        ),
        4 => said(
            "advanceNonce",
            json!({
                "nonceAccount": at(0)?,
                "recentBlockhashesSysvar": at(1)?,
                "nonceAuthority": at(2)?,
            }),
        ),
        5 => said(
            "withdrawFromNonce",
            json!({
                "nonceAccount": at(0)?,
                "destination": at(1)?,
                "recentBlockhashesSysvar": at(2)?,
                "rentSysvar": at(3)?,
                "nonceAuthority": at(4)?,
                "lamports": data.u64()?,
            }),
        ),
        6 => said(
            "initializeNonce",
            json!({
                "nonceAccount": at(0)?,
                "recentBlockhashesSysvar": at(1)?,
                "rentSysvar": at(2)?,
                "nonceAuthority": data.key()?,
            }),
        ),
        7 => said(
            "authorizeNonce",
            json!({
                "nonceAccount": at(0)?,
                "nonceAuthority": at(1)?,
                "newAuthorized": data.key()?,
            }),
        ),
        8 => said("allocate", json!({ "account": at(0)?, "space": data.u64()? })),
        9 => said(
            "allocateWithSeed",
            json!({
                "account": at(0)?,
                "base": data.key()?,
                "seed": data.text()?,
                "space": data.u64()?,
                "owner": data.key()?,
            }),
        ),
        10 => said(
            "assignWithSeed",
            json!({
                "account": at(0)?,
                "base": data.key()?,
                "seed": data.text()?,
                "owner": data.key()?,
            }),
        ),
        11 => said(
            "transferWithSeed",
            json!({
                "source": at(0)?,
                "sourceBase": at(1)?,
                "destination": at(2)?,
                "lamports": data.u64()?,
                "sourceSeed": data.text()?,
                "sourceOwner": data.key()?,
            }),
        ),
        12 => said("upgradeNonce", json!({ "nonceAccount": at(0)? })),
        _ => None,
    }
}

fn token(accounts: Accounts<'_>, data: &mut Data<'_>) -> Option<Value> {
    let at = |index| accounts.at(index);
    // Who signs stands behind the other accounts: at which place, and what a single one and a multisig is called.
    let signed = |kind: &str, mut info: Value, index: usize, alone: &str, multisig: &str| {
        accounts.signed(&mut info, index, alone, multisig)?;
        said(kind, info)
    };
    match data.u8()? {
        kind @ (0 | 20) => {
            let mut info = json!({
                "mint": at(0)?,
                "decimals": data.u8()?,
                "mintAuthority": data.key()?,
            });
            if let Some(freeze) = data.key_option()? {
                info["freezeAuthority"] = json!(freeze);
            }
            if kind == 0 {
                info["rentSysvar"] = json!(at(1)?);
                said("initializeMint", info)
            } else {
                said("initializeMint2", info)
            }
        }
        1 => said(
            "initializeAccount",
            json!({ "account": at(0)?, "mint": at(1)?, "owner": at(2)?, "rentSysvar": at(3)? }),
        ),
        3 => signed(
            "transfer",
            json!({
                "source": at(0)?,
                "destination": at(1)?,
                "amount": data.u64()?.to_string(),
            }),
            2,
            "authority",
            "multisigAuthority",
        ),
        4 => signed(
            "approve",
            json!({ "source": at(0)?, "delegate": at(1)?, "amount": data.u64()?.to_string() }),
            2,
            "owner",
            "multisigOwner",
        ),
        5 => signed("revoke", json!({ "source": at(0)? }), 1, "owner", "multisigOwner"),
        6 => {
            let authority = *AUTHORITIES.get(usize::from(data.u8()?))?;
            let owned = match authority {
                "accountOwner" | "closeAccount" => "account",
                _ => "mint",
            };
            let info = json!({
                owned: at(0)?,
                "authorityType": authority,
                "newAuthority": data.key_option()?,
            });
            signed("setAuthority", info, 1, "authority", "multisigAuthority")
        }
        7 => signed(
            "mintTo",
            json!({ "mint": at(0)?, "account": at(1)?, "amount": data.u64()?.to_string() }),
            2,
            "mintAuthority",
            "multisigMintAuthority",
        ),
        8 => signed(
            "burn",
            json!({ "account": at(0)?, "mint": at(1)?, "amount": data.u64()?.to_string() }),
            2,
            "authority",
            "multisigAuthority",
        ),
        9 => signed(
            "closeAccount",
            json!({ "account": at(0)?, "destination": at(1)? }),
            2,
            "owner",
            "multisigOwner",
        ),
        kind @ (10 | 11) => signed(
            if kind == 10 { "freezeAccount" } else { "thawAccount" },
            json!({ "account": at(0)?, "mint": at(1)? }),
            2,
            "freezeAuthority",
            "multisigFreezeAuthority",
        ),
        12 => signed(
            "transferChecked",
            json!({
                "source": at(0)?,
                "mint": at(1)?,
                "destination": at(2)?,
                "tokenAmount": token_amount_json(data.u64()?, data.u8()?),
            }),
            3,
            "authority",
            "multisigAuthority",
        ),
        13 => signed(
            "approveChecked",
            json!({
                "source": at(0)?,
                "mint": at(1)?,
                "delegate": at(2)?,
                "tokenAmount": token_amount_json(data.u64()?, data.u8()?),
            }),
            3,
            "owner",
            "multisigOwner",
        ),
        14 => signed(
            "mintToChecked",
            json!({
                "mint": at(0)?,
                "account": at(1)?,
                "tokenAmount": token_amount_json(data.u64()?, data.u8()?),
            }),
            2,
            "mintAuthority",
            "multisigMintAuthority",
        ),
        15 => signed(
            "burnChecked",
            json!({
                "account": at(0)?,
                "mint": at(1)?,
                "tokenAmount": token_amount_json(data.u64()?, data.u8()?),
            }),
            2,
            "authority",
            "multisigAuthority",
        ),
        16 => said(
            "initializeAccount2",
            json!({
                "account": at(0)?,
                "mint": at(1)?,
                "owner": data.key()?,
                "rentSysvar": at(2)?,
            }),
        ),
        17 => said("syncNative", json!({ "account": at(0)? })),
        18 => said(
            "initializeAccount3",
            json!({ "account": at(0)?, "mint": at(1)?, "owner": data.key()? }),
        ),
        22 => said("initializeImmutableOwner", json!({ "account": at(0)? })),
        // The transfer fee extension of Token-2022, and in it the transfer.
        26 if data.u8()? == 1 => {
            let (amount, decimals, fee) = (data.u64()?, data.u8()?, data.u64()?);
            signed(
                "transferCheckedWithFee",
                json!({
                    "source": at(0)?,
                    "mint": at(1)?,
                    "destination": at(2)?,
                    "tokenAmount": token_amount_json(amount, decimals),
                    "feeAmount": token_amount_json(fee, decimals),
                }),
                3,
                "authority",
                "multisigAuthority",
            )
        }
        _ => None,
    }
}

fn associated_token(accounts: Accounts<'_>, data: &mut Data<'_>) -> Option<Value> {
    let at = |index| accounts.at(index);
    // The first version of the program had no data at all.
    let kind = if data.0.is_empty() { 0 } else { data.u8()? };
    match kind {
        0 | 1 => said(
            if kind == 0 { "create" } else { "createIdempotent" },
            json!({
                "source": at(0)?,
                "account": at(1)?,
                "wallet": at(2)?,
                "mint": at(3)?,
                "systemProgram": at(4)?,
                "tokenProgram": at(5)?,
            }),
        ),
        2 => said(
            "recoverNested",
            json!({
                "nestedSource": at(0)?,
                "nestedMint": at(1)?,
                "destination": at(2)?,
                "nestedOwner": at(3)?,
                "ownerMint": at(4)?,
                "wallet": at(5)?,
                "tokenProgram": at(6)?,
            }),
        ),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: [u8; 32] = [9; 32];

    fn names(count: usize) -> Vec<String> {
        (0..count).map(|n| format!("account {n}")).collect()
    }

    fn told(program: &[u8; 32], accounts: usize, data: &[&[u8]]) -> Option<(String, Value)> {
        let words = in_words(program, &names(accounts), &data.concat())?;
        let kind = words["parsed"]["type"].as_str().unwrap().to_string();
        Some((kind, words["parsed"]["info"].clone()))
    }

    #[test]
    fn the_system_program_is_told_as_solana_does() {
        let (seven, eight) = (&7u64.to_le_bytes(), &8u64.to_le_bytes());
        let seed: &[u8] = &[&4u64.to_le_bytes()[..], b"seed"].concat();
        let key = encode_pubkey(&KEY);
        for (number, accounts, data, kind, info) in [
            (
                0u32,
                2,
                vec![&seven[..], eight, &KEY],
                "createAccount",
                json!({
                    "source": "account 0", "newAccount": "account 1",
                    "lamports": 7, "space": 8, "owner": key,
                }),
            ),
            (1, 1, vec![&KEY[..]], "assign", json!({ "account": "account 0", "owner": key })),
            (
                2,
                2,
                vec![&seven[..]],
                "transfer",
                json!({ "source": "account 0", "destination": "account 1", "lamports": 7 }),
            ),
            (
                3,
                2,
                vec![&KEY[..], seed, seven, eight, &KEY],
                "createAccountWithSeed",
                json!({
                    "source": "account 0", "newAccount": "account 1", "base": key,
                    "seed": "seed", "lamports": 7, "space": 8, "owner": key,
                }),
            ),
            (8, 1, vec![&eight[..]], "allocate", json!({ "account": "account 0", "space": 8 })),
            (
                11,
                3,
                vec![&seven[..], seed, &KEY],
                "transferWithSeed",
                json!({
                    "source": "account 0", "sourceBase": "account 1", "destination": "account 2",
                    "lamports": 7, "sourceSeed": "seed", "sourceOwner": key,
                }),
            ),
        ] {
            let number = number.to_le_bytes();
            let data = [&[&number[..]], data.as_slice()].concat();
            assert_eq!(
                told(&SYSTEM_PROGRAM_ID, accounts, &data),
                Some((kind.to_string(), info)),
            );
            // Half of an instruction is none.
            assert_eq!(told(&SYSTEM_PROGRAM_ID, accounts - 1, &data), None, "{kind}");
            let short = data.concat();
            let short = &short[..short.len() - 1];
            assert_eq!(told(&SYSTEM_PROGRAM_ID, accounts, &[short]), None, "{kind}");
        }
        assert_eq!(told(&SYSTEM_PROGRAM_ID, 9, &[&99u32.to_le_bytes()]), None);
        // A seed that claims to be longer than the instruction is no reason to stumble.
        let endless = [&3u32.to_le_bytes()[..], &KEY, &u64::MAX.to_le_bytes()];
        assert_eq!(told(&SYSTEM_PROGRAM_ID, 9, &endless), None);
    }

    #[test]
    fn token_instructions_are_told_with_who_has_signed() {
        let amount = &1_500_000u64.to_le_bytes();
        let ui_amount = json!({
            "amount": "1500000", "decimals": 6, "uiAmount": 1.5, "uiAmountString": "1.5",
        });
        for program in [SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID] {
            let alone = told(&program, 3, &[&[3], amount]);
            let info = json!({
                "source": "account 0", "destination": "account 1", "amount": "1500000",
                "authority": "account 2",
            });
            assert_eq!(alone, Some(("transfer".to_string(), info)));
            let multisig = told(&program, 5, &[&[3], amount]);
            let info = json!({
                "source": "account 0", "destination": "account 1", "amount": "1500000",
                "multisigAuthority": "account 2", "signers": ["account 3", "account 4"],
            });
            assert_eq!(multisig, Some(("transfer".to_string(), info)));
            let burnt = told(&program, 3, &[&[15], amount, &[6]]);
            let info = json!({
                "account": "account 0", "mint": "account 1", "tokenAmount": ui_amount,
                "authority": "account 2",
            });
            assert_eq!(burnt, Some(("burnChecked".to_string(), info)));
            let given_up = told(&program, 2, &[&[6, 0, 0]]);
            let info = json!({
                "mint": "account 0", "authorityType": "mintTokens", "newAuthority": null,
                "authority": "account 1",
            });
            assert_eq!(given_up, Some(("setAuthority".to_string(), info)));
            let given_on = told(&program, 2, &[&[6, 2, 1], &KEY]);
            let info = json!({
                "account": "account 0", "authorityType": "accountOwner",
                "newAuthority": encode_pubkey(&KEY), "authority": "account 1",
            });
            assert_eq!(given_on, Some(("setAuthority".to_string(), info)));
            let mint = told(&program, 1, &[&[20, 6], &KEY, &[0]]);
            let info = json!({
                "mint": "account 0", "decimals": 6, "mintAuthority": encode_pubkey(&KEY),
            });
            assert_eq!(mint, Some(("initializeMint2".to_string(), info)));
            // Who signs is missing, the data is too short, the number is not known.
            assert_eq!(told(&program, 2, &[&[3], amount]), None);
            assert_eq!(told(&program, 3, &[&[3], &amount[..7]]), None);
            assert_eq!(told(&program, 9, &[&[250]]), None);
            assert_eq!(told(&program, 9, &[]), None);
        }
        let with_fee = told(&TOKEN_2022_PROGRAM_ID, 4, &[&[26, 1], amount, &[6], amount]);
        let info = json!({
            "source": "account 0", "mint": "account 1", "destination": "account 2",
            "tokenAmount": ui_amount, "feeAmount": ui_amount, "authority": "account 3",
        });
        assert_eq!(with_fee, Some(("transferCheckedWithFee".to_string(), info)));
    }

    #[test]
    fn a_memo_is_its_text_and_what_nobody_knows_is_not_told() {
        let memo = in_words(&MEMO_V2_PROGRAM_ID, &[], "hello".as_bytes()).unwrap();
        assert_eq!(Value::Object(memo), json!({ "program": "spl-memo", "parsed": "hello" }));
        assert!(in_words(&MEMO_V2_PROGRAM_ID, &[], &[0xff, 0xfe]).is_none());
        assert!(in_words(&KEY, &names(3), &[1, 2, 3]).is_none());
        for data in [&[][..], &[0], &[1]] {
            let (kind, info) = told(&ASSOCIATED_TOKEN_PROGRAM_ID, 6, &[data]).unwrap();
            assert_eq!(kind, if data == [1] { "createIdempotent" } else { "create" });
            assert_eq!(info["wallet"], "account 2");
        }
    }
}
