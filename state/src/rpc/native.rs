//! The accounts of Solana's own programs in words: sysvars, nonces, stakes, vote accounts, programs, address lookup
//! tables and what validators tell about themselves. The forms are those of Solana's own decoder, version 4.5.

use super::{read_compact_u16, STAKE_PROGRAM_ID};
use crate::db::{SYSVAR_CLOCK_ID, SYSVAR_EPOCH_SCHEDULE_ID, SYSVAR_STAKE_HISTORY_ID};
use crate::solana::{BPF_LOADER_UPGRADEABLE, SYSVAR_RENT_ID};
use crate::types::{decode_base58_32, encode_pubkey, ALT_PROGRAM_ID, SYSTEM_PROGRAM_ID, VOTE_PROGRAM_ID};
use base64::Engine;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;

type Key = [u8; 32];
/// What kind of account it is, and what it says. Some kinds say nothing more: `null`.
type Words = (&'static str, Value);

const SYSVAR_PROGRAM_ID: Key = decode_base58_32("Sysvar1111111111111111111111111111111111111");
const SYSVAR_EPOCH_REWARDS_ID: Key = decode_base58_32("SysvarEpochRewards1111111111111111111111111");
const SYSVAR_FEES_ID: Key = decode_base58_32("SysvarFees111111111111111111111111111111111");
const SYSVAR_LAST_RESTART_SLOT_ID: Key = decode_base58_32("SysvarLastRestartS1ot1111111111111111111111");
const SYSVAR_RECENT_BLOCKHASHES_ID: Key = decode_base58_32("SysvarRecentB1ockHashes11111111111111111111");
const SYSVAR_REWARDS_ID: Key = decode_base58_32("SysvarRewards111111111111111111111111111111");
const SYSVAR_SLOT_HASHES_ID: Key = decode_base58_32("SysvarS1otHashes111111111111111111111111111");
const SYSVAR_SLOT_HISTORY_ID: Key = decode_base58_32("SysvarS1otHistory11111111111111111111111111");
const CONFIG_PROGRAM_ID: Key = decode_base58_32("Config1111111111111111111111111111111111111");
/// The first key of a config account in which a validator tells its name.
const VALIDATOR_INFO_ID: Key = decode_base58_32("Va1idator1nfo111111111111111111111111111111");

/// So many slots are in the history of slots, a bit for each.
const SLOTS_IN_HISTORY: usize = 1024 * 1024;
/// In front of the code of a buffer, of the code of a program, and of the addresses of a table.
const BUFFER_HEAD: usize = 37;
const PROGRAM_DATA_HEAD: usize = 45;
const TABLE_HEAD: usize = 56;

/// The name of the program and what its account says. `None` if Solana's decoder cannot read it either: the caller
/// gets the bytes then.
pub(super) fn in_words(key: &Key, owner: &Key, data: &[u8]) -> Option<(&'static str, Value)> {
    if data.is_empty() {
        // Nearly always a wallet.
        return None;
    }
    let (program, words) = match *owner {
        SYSVAR_PROGRAM_ID => ("sysvar", sysvar(key, data)),
        SYSTEM_PROGRAM_ID => ("nonce", nonce(data)),
        STAKE_PROGRAM_ID => ("stake", stake(data)),
        VOTE_PROGRAM_ID => ("vote", VoteState::read(key, data).map(|state| ("vote", state.json()))),
        BPF_LOADER_UPGRADEABLE => ("bpf-upgradeable-loader", program(data)),
        ALT_PROGRAM_ID => ("address-lookup-table", lookup_table(data)),
        CONFIG_PROGRAM_ID => ("config", validator_info(data)),
        _ => return None,
    };
    let parsed = match words? {
        (kind, Value::Null) => json!({ "type": kind }),
        (kind, info) => json!({ "type": kind, "info": info }),
    };
    Some((program, parsed))
}

/// Reads from the beginning. Many accounts have zeros behind what they say.
fn read<T: DeserializeOwned>(data: &[u8]) -> Option<T> {
    bincode::deserialize(data).ok()
}

fn fee(lamports: u64) -> Value {
    json!({ "lamportsPerSignature": lamports.to_string() })
}

/// The slot, the time at which its epoch began, the epoch, the last epoch with a schedule, and the time.
type Clock = (u64, i64, u64, u64, i64);

/// The epoch and the time that the clock shows.
pub(super) fn epoch_and_time(clock: &[u8]) -> Option<(u64, i64)> {
    let (_, _, epoch, _, now): Clock = read(clock)?;
    Some((epoch, now))
}

fn sysvar(key: &Key, data: &[u8]) -> Option<Words> {
    Some(match *key {
        SYSVAR_CLOCK_ID => {
            let (slot, epoch_start, epoch, schedule_epoch, now): Clock = read(data)?;
            let info = json!({
                "slot": slot,
                "epoch": epoch,
                "epochStartTimestamp": epoch_start,
                "leaderScheduleEpoch": schedule_epoch,
                "unixTimestamp": now,
            });
            ("clock", info)
        }
        SYSVAR_EPOCH_SCHEDULE_ID => {
            let (slots, offset, warmup, first_epoch, first_slot): (u64, u64, bool, u64, u64) = read(data)?;
            let info = json!({
                "slotsPerEpoch": slots,
                "leaderScheduleSlotOffset": offset,
                "warmup": warmup,
                "firstNormalEpoch": first_epoch,
                "firstNormalSlot": first_slot,
            });
            ("epochSchedule", info)
        }
        SYSVAR_EPOCH_REWARDS_ID => {
            let (height, partitions, hash, points, rewards, distributed, active): (u64, u64, Key, u128, u64, u64, bool) =
                read(data)?;
            let info = json!({
                "distributionStartingBlockHeight": height,
                "numPartitions": partitions,
                "parentBlockhash": encode_pubkey(&hash),
                "totalPoints": points.to_string(),
                "totalRewards": rewards.to_string(),
                "distributedRewards": distributed.to_string(),
                "active": active,
            });
            ("epochRewards", info)
        }
        SYSVAR_FEES_ID => ("fees", json!({ "feeCalculator": fee(read(data)?) })),
        SYSVAR_LAST_RESTART_SLOT_ID => {
            let slot: u64 = read(data)?;
            ("lastRestartSlot", json!({ "lastRestartSlot": slot }))
        }
        SYSVAR_RECENT_BLOCKHASHES_ID => {
            let hashes: Vec<(Key, u64)> = read(data)?;
            let entry = |(hash, lamports): &(Key, u64)| {
                json!({ "blockhash": encode_pubkey(hash), "feeCalculator": fee(*lamports) })
            };
            ("recentBlockhashes", hashes.iter().map(entry).collect())
        }
        SYSVAR_RENT_ID => {
            // What stands behind the price has no meaning any more, but it has to be there.
            let (lamports, _): (u64, [u8; 9]) = read(data)?;
            ("rent", json!({ "lamportsPerByte": lamports.to_string() }))
        }
        SYSVAR_REWARDS_ID => {
            let (point_value, _): (f64, f64) = read(data)?;
            ("rewards", json!({ "validatorPointValue": point_value }))
        }
        SYSVAR_SLOT_HASHES_ID => {
            let hashes: Vec<(u64, Key)> = read(data)?;
            let entry = |(slot, hash): &(u64, Key)| json!({ "slot": slot, "hash": encode_pubkey(hash) });
            ("slotHashes", hashes.iter().map(entry).collect())
        }
        SYSVAR_SLOT_HISTORY_ID => {
            let (words, count, next_slot): (Option<Vec<u64>>, u64, u64) = read(data)?;
            let words = words?;
            if words.len() * 64 < SLOTS_IN_HISTORY || count < SLOTS_IN_HISTORY as u64 {
                return None;
            }
            let is_there = |place: usize| words[place / 64] >> (place % 64) & 1 == 1;
            let bits: String = (0..SLOTS_IN_HISTORY).map(|place| if is_there(place) { '1' } else { '0' }).collect();
            ("slotHistory", json!({ "nextSlot": next_slot, "bits": bits }))
        }
        SYSVAR_STAKE_HISTORY_ID => {
            let epochs: Vec<[u64; 4]> = read(data)?;
            let entry = |[epoch, effective, activating, deactivating]: &[u64; 4]| {
                let stake =
                    json!({ "effective": effective, "activating": activating, "deactivating": deactivating });
                json!({ "epoch": epoch, "stakeHistory": stake })
            };
            ("stakeHistory", epochs.iter().map(entry).collect())
        }
        _ => return None,
    })
}

/// One that was never set up cannot be told from any other account full of zeros, so it is not read.
fn nonce(data: &[u8]) -> Option<Words> {
    let (version, state, authority, blockhash, lamports): (u32, u32, Key, Key, u64) = read(data)?;
    if version > 1 || state != 1 {
        return None;
    }
    let info = json!({
        "authority": encode_pubkey(&authority),
        "blockhash": encode_pubkey(&blockhash),
        "feeCalculator": fee(lamports),
    });
    Some(("initialized", info))
}

#[derive(Deserialize)]
enum StakeState {
    Uninitialized,
    Initialized(StakeMeta),
    Delegated(StakeMeta, Delegation, u8),
    RewardsPool,
}

#[derive(Deserialize)]
pub(super) struct StakeMeta {
    reserve: u64,
    staker: Key,
    pub withdrawer: Key,
    /// Nobody but the custodian gets it before both this time and this epoch.
    pub lockup_time: i64,
    pub lockup_epoch: u64,
    custodian: Key,
}

#[derive(Deserialize)]
struct Delegation {
    voter: Key,
    lamports: u64,
    activation_epoch: u64,
    deactivation_epoch: u64,
    _reserved: u64,
    credits_observed: u64,
}

/// Who may take the lamports of a stake, and from when on. `None` if it is not set up.
pub(super) fn stake_meta(data: &[u8]) -> Option<StakeMeta> {
    match read(data)? {
        StakeState::Initialized(meta) | StakeState::Delegated(meta, ..) => Some(meta),
        StakeState::Uninitialized | StakeState::RewardsPool => None,
    }
}

fn stake(data: &[u8]) -> Option<Words> {
    let (kind, meta, delegation) = match read(data)? {
        StakeState::Uninitialized => return Some(("uninitialized", Value::Null)),
        StakeState::RewardsPool => return Some(("rewardsPool", Value::Null)),
        StakeState::Initialized(meta) => ("initialized", meta, None),
        StakeState::Delegated(meta, delegation, _) => ("delegated", meta, Some(delegation)),
    };
    let stake = delegation.map(|stake| {
        let delegation = json!({
            "voter": encode_pubkey(&stake.voter),
            "stake": stake.lamports.to_string(),
            "activationEpoch": stake.activation_epoch.to_string(),
            "deactivationEpoch": stake.deactivation_epoch.to_string(),
        });
        json!({ "delegation": delegation, "creditsObserved": stake.credits_observed })
    });
    let meta = json!({
        "rentExemptReserve": meta.reserve.to_string(),
        "authorized": {
            "staker": encode_pubkey(&meta.staker),
            "withdrawer": encode_pubkey(&meta.withdrawer),
        },
        "lockup": {
            "unixTimestamp": meta.lockup_time,
            "epoch": meta.lockup_epoch,
            "custodian": encode_pubkey(&meta.custodian),
        },
    });
    Some((kind, json!({ "meta": meta, "stake": stake })))
}

#[derive(Deserialize)]
enum LoaderState {
    Uninitialized,
    Buffer { authority: Option<Key> },
    Program { program_data: Key },
    ProgramData { slot: u64, authority: Option<Key> },
}

fn program(data: &[u8]) -> Option<Words> {
    let code = |head: usize| {
        let code = base64::engine::general_purpose::STANDARD.encode(data.get(head..)?);
        Some(json!([code, "base64"]))
    };
    let name = |authority: Option<Key>| authority.map(|key| encode_pubkey(&key));
    Some(match read(data)? {
        LoaderState::Uninitialized => ("uninitialized", Value::Null),
        LoaderState::Buffer { authority } => {
            ("buffer", json!({ "authority": name(authority), "data": code(BUFFER_HEAD)? }))
        }
        LoaderState::Program { program_data } => {
            ("program", json!({ "programData": encode_pubkey(&program_data) }))
        }
        LoaderState::ProgramData { slot, authority } => {
            let info = json!({ "slot": slot, "authority": name(authority), "data": code(PROGRAM_DATA_HEAD)? });
            ("programData", info)
        }
    })
}

#[derive(Deserialize)]
enum TableState {
    Uninitialized,
    Table { deactivation_slot: u64, last_extended_slot: u64, start_index: u8, authority: Option<Key>, _padding: u16 },
}

fn lookup_table(data: &[u8]) -> Option<Words> {
    let TableState::Table { deactivation_slot, last_extended_slot, start_index, authority, .. } = read(data)? else {
        return Some(("uninitialized", Value::Null));
    };
    let addresses = data.get(TABLE_HEAD..)?.chunks(32);
    let addresses: Option<Vec<String>> = addresses.map(|key| Some(encode_pubkey(key.try_into().ok()?))).collect();
    let mut info = json!({
        "deactivationSlot": deactivation_slot.to_string(),
        "lastExtendedSlot": last_extended_slot.to_string(),
        "lastExtendedSlotStartIndex": start_index,
        "addresses": addresses?,
    });
    if let Some(authority) = authority {
        info["authority"] = json!(encode_pubkey(&authority));
    }
    Some(("lookupTable", info))
}

/// The keys of a config account stand in front of its text, each with a byte that says whether it has to sign.
fn validator_info(data: &[u8]) -> Option<Words> {
    let (count, head) = read_compact_u16(data)?;
    let end = head + count * 33;
    let keys = data.get(head..end)?.chunks_exact(33).map(read::<(Key, bool)>).collect::<Option<Vec<_>>>()?;
    if keys.first()?.0 != VALIDATOR_INFO_ID {
        return None;
    }
    let text: String = read(&data[end..])?;
    let told: Value = serde_json::from_str(&text).ok()?;
    let key = |(key, signer): &(Key, bool)| json!({ "pubkey": encode_pubkey(key), "signer": signer });
    let keys: Vec<Value> = keys.iter().map(key).collect();
    Some(("validatorInfo", json!({ "keys": keys, "configData": told })))
}

/// A vote account in the form of the newest version. An older one says less: the rest is what Solana takes for it.
#[derive(Debug, PartialEq, Deserialize)]
pub(super) struct VoteState {
    pub node: Key,
    withdrawer: Key,
    /// Who gets the inflation rewards, and who the block fees.
    collectors: [Key; 2],
    /// Of the inflation rewards and of the block fees, in hundredths of a percent.
    pub commissions: [u16; 2],
    pending_rewards: u64,
    bls_key: Option<(Key, [u8; 16])>,
    /// Latency, slot and number of confirmations.
    pub votes: Vec<(u8, u64, u32)>,
    pub root: Option<u64>,
    /// From which epoch on who may vote.
    voters: BTreeMap<u64, Key>,
    /// Epoch, credits at its end and at its beginning.
    pub credits: Vec<(u64, u64, u64)>,
    /// The newest vote that told the time: its slot and the time.
    last_timestamp: (u64, i64),
}

#[derive(Deserialize)]
enum EveryVoteState {
    /// Older than all that can still vote.
    V0,
    V1(OldVoteState<(u64, u32)>),
    V3(OldVoteState<(u8, u64, u32)>),
    V4(VoteState),
}

#[derive(Deserialize)]
struct OldVoteState<Vote> {
    node: Key,
    withdrawer: Key,
    commission: u8,
    votes: Vec<Vote>,
    root: Option<u64>,
    voters: BTreeMap<u64, Key>,
    _prior_voters: ([(Key, u64, u64); 32], u64, bool),
    credits: Vec<(u64, u64, u64)>,
    last_timestamp: (u64, i64),
}

impl<Vote> OldVoteState<Vote> {
    fn renew(self, key: &Key, vote: impl Fn(Vote) -> (u8, u64, u32)) -> VoteState {
        VoteState {
            node: self.node,
            withdrawer: self.withdrawer,
            collectors: [*key, self.node],
            commissions: [u16::from(self.commission) * 100, 10_000],
            pending_rewards: 0,
            bls_key: None,
            votes: self.votes.into_iter().map(vote).collect(),
            root: self.root,
            voters: self.voters,
            credits: self.credits,
            last_timestamp: self.last_timestamp,
        }
    }
}

impl VoteState {
    pub(super) fn read(key: &Key, data: &[u8]) -> Option<Self> {
        match read(data)? {
            EveryVoteState::V0 => None,
            EveryVoteState::V1(old) => Some(old.renew(key, |(slot, count)| (0, slot, count))),
            EveryVoteState::V3(old) => Some(old.renew(key, |vote| vote)),
            EveryVoteState::V4(state) => Some(state),
        }
    }

    /// Of the inflation rewards, in percent. Solana rounds it up.
    pub(super) fn percent(&self) -> u8 {
        self.commissions[0].div_ceil(100).min(u8::MAX.into()) as u8
    }

    fn json(&self) -> Value {
        let vote = |(latency, slot, count): &(u8, u64, u32)| {
            json!({ "latency": latency, "slot": slot, "confirmationCount": count })
        };
        let voter = |(epoch, key): (&u64, &Key)| {
            json!({ "epoch": epoch, "authorizedVoter": encode_pubkey(key) })
        };
        let credits = |(epoch, end, beginning): &(u64, u64, u64)| {
            json!({ "epoch": epoch, "credits": end.to_string(), "previousCredits": beginning.to_string() })
        };
        let bls_key = self.bls_key.map(|(front, back)| bs58::encode([&front[..], &back[..]].concat()).into_string());
        json!({
            "nodePubkey": encode_pubkey(&self.node),
            "authorizedWithdrawer": encode_pubkey(&self.withdrawer),
            "commission": self.percent(),
            "votes": self.votes.iter().map(vote).collect::<Vec<_>>(),
            "rootSlot": self.root,
            "authorizedVoters": self.voters.iter().map(voter).collect::<Vec<_>>(),
            // The newest version has none any more.
            "priorVoters": [],
            "epochCredits": self.credits.iter().map(credits).collect::<Vec<_>>(),
            "lastTimestamp": { "slot": self.last_timestamp.0, "timestamp": self.last_timestamp.1 },
            "inflationRewardsCommissionBps": self.commissions[0],
            "inflationRewardsCollector": encode_pubkey(&self.collectors[0]),
            "blockRevenueCollector": encode_pubkey(&self.collectors[1]),
            "blockRevenueCommissionBps": self.commissions[1],
            "pendingDelegatorRewards": self.pending_rewards.to_string(),
            "blsPubkeyCompressed": bls_key,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::{encode_json_parsed_account_data, MintUnits};
    use super::*;
    use crate::types::{decode_pubkey, StoredAccount};
    use base64::engine::general_purpose::STANDARD;

    /// Accounts of the chain and some that are rare or broken, each with what Solana's own decoder (4.5.1) makes of
    /// it. `NATIVE_ACCOUNTS` names another file with such lines.
    #[test]
    fn accounts_say_what_solanas_own_decoder_says() {
        let lines = match std::env::var("NATIVE_ACCOUNTS") {
            Ok(path) => std::fs::read_to_string(path).unwrap(),
            Err(_) => include_str!("native_accounts.jsonl").to_string(),
        };
        for line in lines.lines() {
            let row: Value = serde_json::from_str(line).unwrap();
            let key = |name: &str| decode_pubkey(row[name].as_str().unwrap()).unwrap();
            let account = StoredAccount {
                slot: 1,
                lamports: 1,
                owner: key("owner"),
                executable: false,
                rent_epoch: u64::MAX,
                sure: true,
                stale: false,
                data: STANDARD.decode(row["data"].as_str().unwrap()).unwrap(),
            };
            let ours = encode_json_parsed_account_data(&key("key"), &account, None, &MintUnits::new());
            assert_eq!(ours, row["says"], "{} of {}", row["key"], row["owner"]);
        }
    }

    #[test]
    fn the_history_of_slots_is_a_line_of_bits() {
        let history = |words: usize, count: usize| {
            let mut data = vec![1];
            data.extend((words as u64).to_le_bytes());
            data.extend((0..words).flat_map(|word| if word == 1 { 6_u64 } else { 0 }.to_le_bytes()));
            data.extend((count as u64).to_le_bytes());
            data.extend(1_000_u64.to_le_bytes());
            in_words(&SYSVAR_SLOT_HISTORY_ID, &SYSVAR_PROGRAM_ID, &data)
        };
        let (program, parsed) = history(SLOTS_IN_HISTORY / 64, SLOTS_IN_HISTORY).unwrap();
        assert_eq!((program, &parsed["type"]), ("sysvar", &json!("slotHistory")));
        assert_eq!(parsed["info"]["nextSlot"], 1_000);
        let bits = parsed["info"]["bits"].as_str().unwrap();
        assert_eq!(bits.len(), SLOTS_IN_HISTORY);
        assert_eq!(bits.match_indices('1').map(|(place, _)| place).collect::<Vec<_>>(), [65, 66]);
        // One that is too short for its slots is not read.
        assert_eq!(history(SLOTS_IN_HISTORY / 64 - 1, SLOTS_IN_HISTORY), None);
        assert_eq!(history(SLOTS_IN_HISTORY / 64, SLOTS_IN_HISTORY - 1), None);
    }
}
