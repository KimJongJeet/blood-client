//! The validators, as the bank of the newest snapshot layer has them. Their stake is frozen for an epoch and stands
//! in that bank. What they vote for is in no block, the runtime writes it into the vote accounts by itself.

use super::exact::is_recent;
use super::refusal::{commitment_param, Refusal};
use super::{param_arr_get, DispatchOutcome, RpcEngine, ERR_ACCOUNT_STALE};
use crate::db::StateDb;
use crate::schedule::SolanaEpochSchedule;
use crate::types::{decode_pubkey, encode_pubkey};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;

/// Who has not voted for so many slots counts as delinquent, unless the caller says another number.
const DELINQUENT_SLOTS: u64 = 128;

/// So many epochs of credits are told, the newest ones.
const CREDITS_TOLD: usize = 5;

type Key = [u8; 32];
/// Latency, slot and number of confirmations.
type Vote = (u8, u64, u32);
/// Epoch, credits at its end and at its beginning.
type Credits = (u64, u64, u64);
/// From which epoch on who may vote.
type Voter = (u64, Key);

/// A vote account up to the credits, in every version that it can have. What nobody reads here has an underscore.
#[derive(Deserialize)]
enum VoteAccount {
    /// Older than all that can still vote.
    V0,
    V1 {
        node: Key,
        _withdrawer: Key,
        commission: u8,
        votes: Vec<(u64, u32)>,
        root: Option<u64>,
        _voters: Vec<Voter>,
        _prior_voters: ([(Key, u64, u64); 32], u64, bool),
        credits: Vec<Credits>,
    },
    V3 {
        node: Key,
        _withdrawer: Key,
        commission: u8,
        votes: Vec<Vote>,
        root: Option<u64>,
        _voters: Vec<Voter>,
        _prior_voters: ([(Key, u64, u64); 32], u64, bool),
        credits: Vec<Credits>,
    },
    V4 {
        node: Key,
        _withdrawer: Key,
        _collectors: [Key; 2],
        /// In hundredths of a percent: of the inflation rewards, and of the block fees.
        commissions: [u16; 2],
        _pending_rewards: u64,
        _bls_key: Option<(Key, [u8; 16])>,
        votes: Vec<Vote>,
        root: Option<u64>,
        _voters: Vec<Voter>,
        credits: Vec<Credits>,
    },
}

/// What a vote account says about its validator.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Validator {
    node: Key,
    commission: u8,
    last_vote: Option<u64>,
    root: Option<u64>,
    credits: Vec<Credits>,
}

impl Validator {
    fn read(data: &[u8]) -> Option<Self> {
        let (node, commission, last_vote, root, credits) = match bincode::deserialize(data).ok()? {
            VoteAccount::V0 => return None,
            VoteAccount::V1 { node, commission, votes, root, credits, .. } => {
                (node, commission, votes.last().map(|vote| vote.0), root, credits)
            }
            VoteAccount::V3 { node, commission, votes, root, credits, .. } => {
                (node, commission, votes.last().map(|vote| vote.1), root, credits)
            }
            VoteAccount::V4 { node, commissions, votes, root, credits, .. } => {
                let percent = (commissions[0] / 100).min(u8::MAX.into()) as u8;
                (node, percent, votes.last().map(|vote| vote.1), root, credits)
            }
        };
        Some(Self { node, commission, last_vote, root, credits })
    }
}

/// What the caller wants to know.
struct Wanted {
    vote_account: Option<Key>,
    delinquent_slots: u64,
}

impl Wanted {
    fn read(params: &Value) -> Result<Self, Refusal> {
        commitment_param(params, 0)?;
        let option = |name| {
            param_arr_get(params, 0).and_then(|config| config.get(name)).filter(|value| !value.is_null())
        };
        let vote_account = option("votePubkey")
            .map(|key| key.as_str().and_then(decode_pubkey))
            .map(|key| key.ok_or_else(|| Refusal::params("votePubkey must be an address in base58")))
            .transpose()?;
        let delinquent_slots = option("delinquentSlotDistance")
            .map(|slots| slots.as_u64())
            .map(|slots| {
                let message = "delinquentSlotDistance must be a non-negative integer";
                slots.ok_or_else(|| Refusal::params(message))
            })
            .transpose()?
            .unwrap_or(DELINQUENT_SLOTS);
        match option("keepUnstakedDelinquents").map(Value::as_bool) {
            None | Some(Some(false)) => Ok(Self { vote_account, delinquent_slots }),
            Some(Some(true)) => {
                let message = "keepUnstakedDelinquents is not available on this node: it knows the validators with stake";
                Err(Refusal::params(message))
            }
            Some(None) => Err(Refusal::params("keepUnstakedDelinquents must be a boolean")),
        }
    }
}

fn vote_accounts(db: &StateDb, epochs: &SolanaEpochSchedule, wanted: &Wanted) -> Result<Value, Refusal> {
    let not_yet = |message: &str| {
        let data = json!({ "exactSlot": db.exact_slot(), "tip": db.indexed_slot() });
        Err(Refusal::new(ERR_ACCOUNT_STALE, message).with(data))
    };
    let slot = db.exact_slot();
    if !is_recent(slot, db.indexed_slot().max(slot)) {
        return not_yet("the vote accounts are not known at a recent slot");
    }
    // The stake that counts in an epoch is written down as the one that elects the leaders of the next epoch.
    let epoch = epochs.get_epoch(slot);
    let (Some(mut stakes), Some(electing)) =
        (db.get_epoch_vote_stakes(epoch + 1)?, db.get_epoch_vote_stakes(epoch)?)
    else {
        return not_yet("the stakes of this epoch are not known yet");
    };
    stakes.retain(|(key, _, stake)| *stake > 0 && wanted.vote_account.is_none_or(|wanted| wanted == *key));
    let electing: HashSet<Key> = electing.into_iter().map(|(key, _, _)| key).collect();

    let keys: Vec<Key> = stakes.iter().map(|(key, _, _)| *key).collect();
    let read = db.read_exact(&keys)?;
    let (mut current, mut delinquent, mut unknown) = (Vec::new(), Vec::new(), Vec::new());
    for ((key, _, stake), account) in stakes.into_iter().zip(read.accounts) {
        if !account.exact || account.slot < read.exact_slot {
            unknown.push(encode_pubkey(&key));
            continue;
        }
        // A closed vote account does not count any more.
        let Some(row) = account.row else { continue };
        let Some(validator) = Validator::read(&row.data) else {
            unknown.push(encode_pubkey(&key));
            continue;
        };
        let last_vote = validator.last_vote.unwrap_or(0);
        let credits = &validator.credits[validator.credits.len().saturating_sub(CREDITS_TOLD)..];
        let voted = last_vote > read.exact_slot.saturating_sub(wanted.delinquent_slots);
        let list = if voted { &mut current } else { &mut delinquent };
        list.push(json!({
            "votePubkey": encode_pubkey(&key),
            "nodePubkey": encode_pubkey(&validator.node),
            "activatedStake": stake,
            "epochVoteAccount": electing.contains(&key),
            "commission": validator.commission,
            "lastVote": last_vote,
            "epochCredits": credits,
            "rootSlot": validator.root.unwrap_or(0),
        }));
    }
    let mut answer = json!({ "current": current, "delinquent": delinquent });
    if !unknown.is_empty() {
        // Not a field of Solana. Without it these would look as if they were not there.
        answer["unknownVoteAccounts"] = json!(unknown);
    }
    Ok(answer)
}

impl RpcEngine {
    pub(super) async fn rpc_get_vote_accounts(&self, id: Value, params: &Value) -> DispatchOutcome {
        let epochs = self.schedule.epoch_schedule();
        match Wanted::read(params) {
            Ok(wanted) => self.answer_from_db(id, move |db| vote_accounts(db, &epochs, &wanted)).await,
            Err(refusal) => refusal.outcome(id),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::exact::tests::{block, snapshot};
    use super::super::exact::MAX_EXACT_LAG_SLOTS;
    use super::super::tests::{build_engine, read_response_json};
    use super::super::ERR_INVALID_PARAMS;
    use super::*;
    use crate::types::{StoredAccount, VOTE_PROGRAM_ID};
    use axum::body::Bytes;
    use axum::http::HeaderMap;

    const EPOCH: u64 = 1_129;
    const X: u64 = EPOCH * 432_000 + 1_000;
    const CREDITS: [Credits; 6] =
        [(1, 10, 0), (2, 20, 10), (3, 30, 20), (4, 40, 30), (5, 50, 40), (6, 60, 50)];

    /// The bytes of a vote account of version 1, 3 or 4.
    fn data(version: u8, node: Key, percent: u8, last_vote: u64) -> Vec<u8> {
        let number = |out: &mut Vec<u8>, n: u64| out.extend(n.to_le_bytes());
        let mut out = vec![version.max(2) - 1, 0, 0, 0];
        out.extend(node);
        out.extend([9; 32]);
        if version == 4 {
            out.extend([8; 64]);
            out.extend((u16::from(percent) * 100).to_le_bytes());
            out.extend(10_000u16.to_le_bytes());
            number(&mut out, 77);
            out.push(1);
            out.extend([7; 48]);
        } else {
            out.push(percent);
        }
        number(&mut out, 2);
        for slot in [last_vote - 1, last_vote] {
            if version > 1 {
                out.push(1);
            }
            number(&mut out, slot);
            out.extend(1u32.to_le_bytes());
        }
        out.push(1);
        number(&mut out, last_vote - 2);
        number(&mut out, 1);
        number(&mut out, EPOCH);
        out.extend([6; 32]);
        if version < 4 {
            out.extend([0; 32 * 48 + 8 + 1]);
        }
        number(&mut out, CREDITS.len() as u64);
        for (epoch, end, beginning) in CREDITS {
            [epoch, end, beginning].into_iter().for_each(|n| number(&mut out, n));
        }
        out.resize(3_762, 0);
        out
    }

    fn vote_account(data: Vec<u8>) -> StoredAccount {
        StoredAccount {
            slot: X,
            lamports: 27_000_000,
            owner: VOTE_PROGRAM_ID,
            executable: false,
            rent_epoch: u64::MAX,
            sure: true,
            stale: false,
            data,
        }
    }

    async fn ask(engine: &RpcEngine, params: Value) -> Value {
        let call = json!({ "jsonrpc": "2.0", "id": 1, "method": "getVoteAccounts", "params": params });
        let answer = engine.handle_post(&HeaderMap::new(), Bytes::from(call.to_string())).await;
        read_response_json(answer).await.2
    }

    #[test]
    fn every_version_of_a_vote_account_is_read() {
        for version in [1, 3, 4] {
            let validator = Validator::read(&data(version, [5; 32], 7, 900)).unwrap();
            let expected = Validator {
                node: [5; 32],
                commission: 7,
                last_vote: Some(900),
                root: Some(898),
                credits: CREDITS.to_vec(),
            };
            assert_eq!(validator, expected, "version {version}");
        }
        // One that was never set up, one that is cut off, and one from the future.
        assert_eq!(Validator::read(&[0; 3_762]), None);
        assert_eq!(Validator::read(&data(4, [5; 32], 7, 900)[..300]), None);
        assert_eq!(Validator::read(&[4; 3_762]), None);
    }

    #[tokio::test]
    async fn the_validators_with_their_votes_of_the_newest_layer() {
        let (engine, db, _dir) = build_engine(String::new(), "");
        let (awake, asleep, closed, unread, new) = ([1; 32], [2; 32], [3; 32], [4; 32], [5; 32]);
        let accounts = [
            (awake, vote_account(data(4, [11; 32], 7, X - 1))),
            (asleep, vote_account(data(3, [12; 32], 100, X - DELINQUENT_SLOTS))),
            (unread, vote_account(vec![9; 40])),
            (new, vote_account(data(4, [15; 32], 0, X - 127))),
        ];
        assert_eq!(ask(&engine, json!([])).await["error"]["code"], ERR_ACCOUNT_STALE);
        snapshot(&db, X, &accounts);
        block(&db, X + 1, X, &[]);

        // Without the stakes of both epochs nothing is told. The one that elects the leaders is another one.
        let old = [awake, asleep, closed, unread].map(|key| (key, [0; 32], 1));
        db.put_epoch_vote_stakes(EPOCH, &old).unwrap();
        let answer = ask(&engine, json!([])).await;
        assert_eq!(answer["error"]["code"], ERR_ACCOUNT_STALE);
        assert_eq!(answer["error"]["data"], json!({ "exactSlot": X, "tip": X + 1 }));
        let stakes = [(awake, 700), (asleep, 300), (closed, 200), (unread, 100), (new, 50), ([6; 32], 0)];
        db.put_epoch_vote_stakes(EPOCH + 1, &stakes.map(|(key, stake)| (key, [0; 32], stake))).unwrap();

        let first = json!({
            "votePubkey": encode_pubkey(&awake),
            "nodePubkey": encode_pubkey(&[11; 32]),
            "activatedStake": 700,
            "epochVoteAccount": true,
            "commission": 7,
            "lastVote": X - 1,
            "epochCredits": &CREDITS[1..],
            "rootSlot": X - 3,
        });
        let all = ask(&engine, json!([{ "commitment": "confirmed" }])).await["result"].clone();
        let keys = |list: &Value| -> Vec<Value> {
            list.as_array().unwrap().iter().map(|one| one["votePubkey"].clone()).collect()
        };
        assert_eq!(all["current"][0], first);
        assert_eq!(keys(&all["current"]), [encode_pubkey(&awake), encode_pubkey(&new)]);
        assert_eq!(all["current"][1]["epochVoteAccount"], false);
        assert_eq!(keys(&all["delinquent"]), [encode_pubkey(&asleep)]);
        assert_eq!(all["unknownVoteAccounts"], json!([encode_pubkey(&unread)]));

        let one = json!([{ "votePubkey": encode_pubkey(&awake), "keepUnstakedDelinquents": false }]);
        let expected = json!({ "current": [first], "delinquent": [] });
        assert_eq!(ask(&engine, one).await["result"], expected);
        let closer = ask(&engine, json!([{ "delinquentSlotDistance": 127 }])).await["result"].clone();
        assert_eq!(keys(&closer["delinquent"]), [encode_pubkey(&asleep), encode_pubkey(&new)]);

        block(&db, X + 1 + MAX_EXACT_LAG_SLOTS, X + 1, &[]);
        assert_eq!(ask(&engine, json!([])).await["error"]["code"], ERR_ACCOUNT_STALE);
    }

    #[tokio::test]
    async fn wrong_questions_about_validators_are_refused() {
        let (engine, _db, _dir) = build_engine(String::new(), "");
        for config in [
            json!({ "votePubkey": "not-an-address" }),
            json!({ "votePubkey": 5 }),
            json!({ "delinquentSlotDistance": -1 }),
            json!({ "keepUnstakedDelinquents": "yes" }),
            json!({ "keepUnstakedDelinquents": true }),
            json!({ "commitment": "soon" }),
            json!("confirmed"),
        ] {
            let answer = ask(&engine, json!([config])).await;
            assert_eq!(answer["error"]["code"], ERR_INVALID_PARAMS, "{answer}");
        }
    }
}
