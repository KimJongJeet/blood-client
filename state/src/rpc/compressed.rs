//! `getCompressedAccount`, `getCompressedAccountProof` and the third way to such a proof, `blood_getProof`.
//!
//! The answers have the names that Light's own clients know. Whoever asks for an account that our node does not know
//! hears from where to where it has read, and never `null`: that would say that there is no such account.

use super::refusal::Refusal;
use super::*;
use crate::proof::encode_hex;
use crate::zk::accounts::{Account, Answer, How, Progress, Proof, SPENT_SINCE};
use base64::engine::general_purpose::STANDARD;

type Key = [u8; 32];

/// What came of a second run.
pub(crate) enum Again {
    /// The answer of `simulateTransaction`, with the calls that were made from inside.
    Ran(Value),
    /// The engine cannot run this one.
    Refused,
    /// The engine is not there.
    Away,
}

impl RpcEngine {
    /// Runs a recorded transaction once more.
    pub(crate) async fn run_again(&self, raw: &[u8]) -> Again {
        let how = json!({ "encoding": "base64", "innerInstructions": true, "replaceRecentBlockhash": true });
        let run = self.rpc_simulate_transaction(Value::Null, &json!([STANDARD.encode(raw), how])).await;
        let mut answer = run.payload.into_value();
        if answer["error"]["message"] == ENGINE_AWAY {
            return Again::Away;
        }
        answer.get_mut("result").map_or(Again::Refused, |result| Again::Ran(result.take()))
    }

    pub(super) async fn rpc_get_compressed_account(
        &self,
        id: Value,
        params: &Value,
        is_proof: bool,
    ) -> DispatchOutcome {
        let (hash, address) = match parse_compressed_account_selector(params) {
            Ok(asked) => asked,
            Err(message) => return err_outcome(id, ERR_INVALID_PARAMS, message, "blood-state"),
        };
        let zk = self.zk_watcher();
        self.answer_from_db_with_note(id, move |db| {
            let asked = Asked { db, zk: &zk, hash, address };
            if is_proof {
                return Ok((asked.proof_json()?, Map::new()));
            }
            let read = asked.read()?;
            let value = |slot: u64, value: Value| {
                json!({ "context": { "apiVersion": RPC_API_VERSION, "slot": slot.max(read.to) }, "value": value })
            };
            match asked.look()? {
                Answer::Here(account) => Ok((value(account.by.slot, account.to_json()), Map::new())),
                Answer::Spent(by) => {
                    let by = by.map(|by| json!({ "slot": by.slot, "signature": encode_signature(&by.signature) }));
                    Ok((value(read.to, Value::Null), Map::from_iter([("spent".to_string(), json!(by))])))
                }
                Answer::Unread { at, leaf } => Err(asked.unread(&at, leaf, &read)),
                Answer::Unknown => Err(asked.unknown(&read)),
            }
        })
        .await
    }
}

/// A question for a compressed account.
pub(super) struct Asked<'a> {
    pub db: &'a StateDb,
    pub zk: &'a ZkWatcher,
    pub hash: Option<Key>,
    pub address: Option<Key>,
}

impl Asked<'_> {
    fn look(&self) -> Result<Answer, Refusal> {
        Ok(self.zk.ask(self.db, self.hash, self.address)?)
    }

    fn read(&self) -> Result<Progress, Refusal> {
        self.zk.read_slots(self.db)?.ok_or_else(|| Refusal::new(ERR_SERVER_ERROR, NOT_READ))
    }

    fn refusal(&self, message: String) -> Refusal {
        let refusal = Refusal::new(ERR_SERVER_ERROR, message);
        match self.zk.read_slots(self.db) {
            Ok(Some(read)) => refusal.with(json!({
                "sinceSlot": read.from, "upToSlot": read.to, "transactionsNotRead": read.unread,
            })),
            _ => refusal,
        }
    }

    fn unknown(&self, read: &Progress) -> Refusal {
        let unread = match read.unread {
            0 => String::new(),
            unread => format!(", and so may one of the {unread} transactions that our node could not read"),
        };
        self.refusal(format!(
            "Our node does not know this compressed account. It knows those that were made since slot {}, up to slot \
             {}. An older one may well exist{unread}.",
            read.from, read.to,
        ))
    }

    fn unread(&self, at: &Key, leaf: u32, read: &Progress) -> Refusal {
        self.refusal(format!(
            "This compressed account exists, as leaf {leaf} in {}. But our node knows what the accounts hold only from \
             the transactions of the slots {} to {}, and the one that made this account is not among them or could not \
             be read.",
            encode_pubkey(at),
            read.from,
            read.to,
        ))
    }

    fn prove(&self) -> Result<(Proof, Option<Box<Account>>), Refusal> {
        let (hash, at, leaf, account) = match self.look()? {
            Answer::Here(account) => (account.made.hash, account.made.at(), account.made.leaf, Some(account)),
            Answer::Unread { at, leaf } => (self.hash.unwrap_or_default(), at, leaf, None),
            Answer::Spent(Some(by)) => {
                return Err(self.refusal(format!(
                    "This compressed account was spent in slot {} by {}.",
                    by.slot,
                    encode_signature(&by.signature),
                )));
            }
            Answer::Spent(None) => {
                return Err(self.refusal(SPENT_SINCE.to_string()));
            }
            Answer::Unknown => return Err(self.unknown(&self.read()?)),
        };
        match self.zk.prove(self.db, &hash, &at, leaf)? {
            Ok(proof) => Ok((proof, account)),
            Err(why) => Err(self.refusal(why)),
        }
    }

    /// The answer of `getCompressedAccountProof`.
    fn proof_json(&self) -> Result<Value, Refusal> {
        let (proof, _) = self.prove()?;
        let mut value = json!({
            "hash": encode_pubkey(&proof.hash),
            "leafIndex": proof.leaf,
            "merkleTree": encode_pubkey(&proof.tree),
        });
        let more = match &proof.how {
            How::Way { nodes, root, seq } => json!({
                "proof": nodes.iter().map(encode_pubkey).collect::<Vec<_>>(),
                "root": encode_pubkey(root),
                "rootSeq": seq,
            }),
            // Light takes the place in the queue as proof. There is no way to a root yet, and no root to name.
            How::InQueue { queue, at } => json!({
                "proof": [],
                "root": null,
                "rootSeq": null,
                "proveByIndex": true,
                "queue": encode_pubkey(queue),
                "queueOffset": at,
            }),
        };
        if let (Value::Object(value), Value::Object(more)) = (&mut value, more) {
            value.extend(more);
        }
        Ok(json!({ "context": { "apiVersion": RPC_API_VERSION, "slot": proof.slot }, "value": value }))
    }

    /// The answer of `blood_getProof`: everything that is needed to compute the root of the tree from what the account
    /// holds. What nobody can compute stands under `unverified`.
    pub fn bundle(&self) -> Result<Value, Refusal> {
        let (proof, account) = self.prove()?;
        let Some(account) = account else {
            return Err(self.unread(&proof.tree, proof.leaf, &self.read()?));
        };
        let (nodes, root, seq) = match &proof.how {
            How::Way { nodes, root, seq } => (nodes, root, seq),
            How::InQueue { queue, at } => {
                return Err(self.refusal(format!(
                    "This account waits in the queue {}, at byte {at}. There is no way from it to a root until its \
                     tree takes it in.",
                    encode_pubkey(queue),
                )));
            }
        };
        let contents = &account.made.contents;
        Ok(json!({
            "proofVersion": 1,
            "tier": "L1_POSEIDON_MERKLE_PROOF",
            "kind": "compressed_account",
            "compressedAccount": {
                "hash": encode_pubkey(&proof.hash),
                "tree": encode_pubkey(&proof.tree),
                "leafIndex": proof.leaf,
                "owner": encode_pubkey(&contents.owner),
                "lamports": contents.lamports.to_string(),
                "address": contents.address.map(|address| encode_pubkey(&address)),
                "data": contents.data.as_ref().map(|data| json!({
                    "discriminatorHex": encode_hex(&data.discriminator),
                    "dataHash": encode_pubkey(&data.hash),
                    "data": STANDARD.encode(&data.bytes),
                })),
            },
            "poseidonProof": {
                "siblings32B": nodes.iter().map(encode_pubkey).collect::<Vec<_>>(),
                "onchainRoot": encode_pubkey(root),
            },
            "unverified": {
                "slot": proof.slot,
                "rootSeq": seq,
                "seq": account.made.seq,
                "slotCreated": account.by.slot,
                "signature": encode_signature(&account.by.signature),
            },
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::super::chain::tests::call;
    use super::super::exact::tests::snapshot;
    use super::super::tests::build_engine;
    use super::*;
    use crate::db::effects::tests::{effect, put_effects};
    use crate::db::effects::{Call, TOLD_WITHIN};
    use crate::proof::sha256;
    use crate::types::{StoredBlock, StoredTx};
    use crate::zk::accounts::tests::keep_older_nodes;
    use crate::zk::accounts::ACCOUNT;
    use crate::zk::reader::Reader;
    use crate::zk::sample::{self, key, transaction, Sample};
    use crate::zk::{climb, Tree};
    use axum::routing::post;
    use axum::Router;
    use std::collections::BTreeMap;
    use std::time::Duration;

    /// An engine that says to every one of these transactions what ours said, and refuses all others.
    async fn engine(samples: &[&Sample]) -> String {
        let answer = |sample: &&Sample| {
            let mut run = sample.run["value"].clone();
            run["slot"] = sample.run["context"]["slot"].clone();
            run["sure"] = json!(true);
            (sample.tx.raw.clone(), run)
        };
        let answers: Vec<(Vec<u8>, Value)> = samples.iter().map(answer).collect();
        let run = move |body: Bytes| async move {
            let answer = answers.iter().find(|(raw, _)| raw[..] == body[..]).map(|(_, run)| run.clone());
            axum::Json(answer.unwrap_or(json!({ "sure": false, "doubt": true, "missing": [] })))
        };
        let router = Router::new().route("/market/rpc/simulate", post(run));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await });
        url
    }

    /// Records the transactions in their blocks and an empty one in slot `newest`, and what Light had then.
    fn record(db: &StateDb, samples: &[&Sample], newest: u64) {
        // Without the tables nobody sees that a transaction names Light.
        db.put_accounts_batch(&sample::tables()).unwrap();
        record_blocks(db, samples, newest);
        snapshot(db, newest, &[sample::tree(), sample::queue()]);
    }

    fn record_blocks(db: &StateDb, samples: &[&Sample], newest: u64) {
        let mut blocks: BTreeMap<u64, Vec<StoredTx>> = BTreeMap::from([(newest, Vec::new())]);
        for sample in samples {
            blocks.entry(sample.tx.slot).or_default().push(sample.tx.clone());
        }
        let mut parent_slot = samples[0].tx.slot - 1;
        for (slot, txs) in blocks {
            let block = StoredBlock {
                slot,
                blockhash: encode_pubkey(&sha256(&slot.to_le_bytes())),
                parent_slot,
                block_time: 1_798_000_000,
                tx_count: txs.len() as u32,
                signatures: txs.iter().map(|tx| encode_signature(&tx.signature)).collect(),
            };
            db.put_block_and_txs(&block, &txs).unwrap();
            parent_slot = slot;
        }
    }

    const TRANSFERRED: &str = "3qmnvrTu6Wd4RvP22fgvG2JEg6VA9YoNYvxYmDvY1BNB";
    const CREATED: &str = "3qngVHVPyieAkdd6nqZJDDpuJdmw1CKogrbt4A7gUxjR";
    /// Of a transaction that is not among the samples.
    const UNREAD: &str = "2YkkD9Ci9cXrB4QL9zswB5FJjbow8TCMBmXF5YZ3Q2es";

    /// The tests of `packages/verify` have the same answers, and a small tree as `getAccountInfo` tells it.
    fn check_fixture(proof: &Value, waiting: &Value) {
        let mut grown = sample::Grown::new();
        (0..6).for_each(|leaf| grown.put(leaf, [leaf as u8 + 1; 32]));
        let tree = grown.account(9, 4);
        let served = json!({
            "proof": proof,
            "waiting": waiting,
            "tree": { "owner": encode_pubkey(&tree.owner), "data": STANDARD.encode(&tree.data) },
            "root": encode_pubkey(&grown.root),
        });
        let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../packages/verify/fixtures/compressed-accounts.json");
        if std::env::var_os("UPDATE_PROOF_FIXTURE").is_some() {
            std::fs::write(file, serde_json::to_string_pretty(&served).unwrap() + "\n").unwrap();
        }
        let kept: Value = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
        assert_eq!(served, kept, "write the file anew and run the tests of packages/verify");
    }

    #[tokio::test]
    async fn accounts_out_of_older_blocks_are_read_and_told() {
        let (transfer, creation, look) = (transaction("transfer"), transaction("creation"), transaction("look"));
        let all = [&transfer, &look, &creation];
        let (rpc, db, _dir) = build_engine(engine(&all).await, "");
        let (rpc, zk) = (Arc::new(rpc), Arc::new(ZkWatcher::new()));
        rpc.attach_zk(Arc::clone(&zk));
        let by_hash = |hash: &str| json!([{ "hash": hash }]);
        let answer = call(&rpc, "getCompressedAccount", by_hash(TRANSFERRED)).await;
        assert_eq!(answer["error"]["message"], NOT_READ);

        // So far behind the newest block nobody tells any more what they did in their own.
        record(&db, &all, 487_874_100);
        keep_older_nodes(&db);
        let mut reader = Reader::new(Arc::clone(&db), Arc::clone(&rpc), Arc::clone(&zk));
        assert!(reader.round().await.unwrap());
        assert!(!reader.round().await.unwrap(), "everything is read");

        let answer = call(&rpc, "getCompressedAccount", by_hash(TRANSFERRED)).await;
        let value = &answer["result"]["value"];
        assert_eq!(answer["result"]["context"]["slot"], 487_874_100u64);
        assert_eq!((value["hash"].as_str(), value["leafIndex"].as_u64()), (Some(TRANSFERRED), Some(60_124_244)));
        assert_eq!(value["owner"], "cTokenmWW8bLPjZEBAUgYy3zKxQZW6VKi7bqNFEVv3m");
        assert_eq!(value["tree"], "smt1NamzXdq4AMqS2fS2F1i5KTYPZRhoHgWx38d8WsT");
        assert_eq!(value["slotCreated"], 487_868_620u64);
        assert_eq!(value["signature"], encode_signature(&transfer.tx.signature));
        // Light's clients put the parameters into an object.
        assert_eq!(call(&rpc, "getCompressedAccount", json!({ "hash": TRANSFERRED })).await, answer);

        let answer = call(&rpc, "getCompressedAccountProof", by_hash(TRANSFERRED)).await;
        let value = &answer["result"]["value"];
        assert_eq!(value["root"], "HQLkbwwPRpxa4PEQPKof15awKyVEaNCssCPTnBUaGPF");
        assert_eq!((value["rootSeq"].as_u64(), value["leafIndex"].as_u64()), (Some(60_405_200), Some(60_124_244)));
        assert_eq!(value["proof"].as_array().unwrap().len(), 26);
        // The bundle for our own package has the same way, and what the account holds.
        let asked = json!([{ "type": "compressedAccount", "hash": TRANSFERRED }]);
        let bundle = call(&rpc, "blood_getProof", asked).await["result"].take();
        assert_eq!(bundle["kind"], "compressed_account");
        assert_eq!(bundle["poseidonProof"]["siblings32B"], value["proof"]);
        assert_eq!(bundle["poseidonProof"]["onchainRoot"], value["root"]);

        // The account with an address waits in a queue. Light takes its place there as proof.
        let address = "14QcGm3yqXFPTd6zvEBSdWFeckxArwfwY6gBgRknxEa1";
        let answer = call(&rpc, "getCompressedAccount", json!([{ "address": address }])).await;
        let value = &answer["result"]["value"];
        assert_eq!((value["hash"].as_str(), value["address"].as_str()), (Some(CREATED), Some(address)));
        check_fixture(&bundle, value);
        let answer = call(&rpc, "getCompressedAccountProof", by_hash(CREATED)).await;
        let value = &answer["result"]["value"];
        assert_eq!((value["proveByIndex"].as_bool(), &value["proof"], &value["root"]), (Some(true), &json!([]), &Value::Null));
        let place = value["queueOffset"].as_u64().unwrap() as usize;
        assert_eq!(sample::queue().1.data[place..place + 32], key(CREATED));
        let asked = json!([{ "type": "compressedAccount", "address": address }]);
        let why = call(&rpc, "blood_getProof", asked).await["error"].take();
        assert!(why["message"].as_str().unwrap().contains("waits in the queue"), "{why}");
        assert_eq!(why["data"]["upToSlot"], 487_874_100u64);

        // Of one that our node has not read it knows the way, but not what it holds.
        let unread = json!([{ "type": "compressedAccount", "hash": UNREAD }]);
        assert!(call(&rpc, "getCompressedAccountProof", by_hash(UNREAD)).await["result"]["value"]["proof"].is_array());
        let why = call(&rpc, "blood_getProof", unread).await["error"].take();
        assert!(why["message"].as_str().unwrap().contains("exists, as leaf 60124247 in smt1"), "{why}");

        // One that is spent is told with `null`, as everywhere, and by whom beside it.
        let spent = "mUm6LhH8XxPkZc5CzSygjkM722GcJYYuHjCzD6nUpg9";
        let answer = call(&rpc, "getCompressedAccount", by_hash(spent)).await;
        assert_eq!(answer["result"]["value"], Value::Null);
        assert_eq!(answer["blood"]["spent"]["slot"], 487_868_620u64);
        let why = call(&rpc, "getCompressedAccountProof", by_hash(spent)).await["error"].take();
        assert!(why["message"].as_str().unwrap().contains("was spent in slot 487868620"), "{why}");

        // One that our node has not read, but whose hash stands in the tree, and one that it knows nothing of.
        for (hash, says) in [(UNREAD, "exists, as leaf 60124247 in smt1"), (address, "An older one may well exist")] {
            let why = call(&rpc, "getCompressedAccount", by_hash(hash)).await["error"].take();
            assert!(why["message"].as_str().unwrap().contains(says), "{why}");
            assert_eq!(why["data"], json!({
                "sinceSlot": 487_868_620u64, "upToSlot": 487_874_100u64, "transactionsNotRead": 0
            }));
        }
        let status = zk.status_json(&db);
        assert_eq!(status["compressedAccounts"]["transactionsRead"], 3);
        assert_eq!(status["compressedAccounts"]["newest"].as_array().unwrap().len(), 3);
    }

    /// The bytes with every `old` in them replaced.
    fn replaced(bytes: &[u8], changes: &[(&[u8], &[u8])]) -> Vec<u8> {
        let mut out = bytes.to_vec();
        for (old, new) in changes {
            let places: Vec<usize> = (0..=out.len() - old.len()).filter(|at| out[*at..].starts_with(old)).collect();
            assert!(!places.is_empty());
            places.iter().for_each(|at| out[*at..at + new.len()].copy_from_slice(new));
        }
        out
    }

    #[tokio::test]
    async fn what_the_engine_told_of_the_block_needs_no_second_run() {
        let creation = transaction("creation");
        // No engine at all.
        let (rpc, db, _dir) = build_engine(String::new(), "");
        let (rpc, zk) = (Arc::new(rpc), Arc::new(ZkWatcher::new()));
        rpc.attach_zk(Arc::clone(&zk));
        record(&db, &[&creation], 487_873_600);
        let mut reader = Reader::new(Arc::clone(&db), Arc::clone(&rpc), Arc::clone(&zk));
        // It may still tell what the transaction did in its block.
        assert!(!reader.round().await.unwrap());
        assert!(zk.read_slots(&db).unwrap().is_none_or(|read| read.from > creation.tx.slot));

        // The calls as they were in the block: another slot in the account, so other hashes, and another place.
        let (changes, ran_in) = creation.changes();
        let old = changes.made[0].contents.data.clone().unwrap();
        let contents = crate::zk::calls::as_in_slot(changes.made[0].contents.clone(), ran_in, creation.tx.slot);
        let new = contents.data.unwrap();
        let leaf = (&961_457u32.to_le_bytes()[..], &961_456u32.to_le_bytes()[..]);
        let run = creation.run["value"]["innerInstructions"][0]["instructions"].as_array().unwrap();
        let place = |text: &Value| {
            let key = key(text.as_str().unwrap());
            creation.parsed.all_keys.iter().position(|one| *one == key).unwrap() as u8
        };
        let calls: Vec<(u8, Vec<u8>, Vec<u8>)> = run
            .iter()
            .map(|call| {
                let data = bs58::decode(call["data"].as_str().unwrap()).into_vec().unwrap();
                let data = match call["programId"].as_str().unwrap() {
                    "SySTEM1eSU2p4BGQfQpimFEWWSC1XDFeun3Nqzz3rT7" => {
                        replaced(&data, &[(&old.bytes, &new.bytes), (&old.hash, &new.hash)])
                    }
                    "compr6CUsB5m2jS4Y3831ztGSTnDpnKJTKS95d64XVq" => {
                        replaced(&data, &[(&changes.made[0].hash, &key(CREATED)), leaf])
                    }
                    _ => data,
                };
                (place(&call["programId"]), call["accounts"].as_array().unwrap().iter().map(place).collect(), data)
            })
            .collect();
        let mut told = effect(&[], &[]);
        let inner = calls.iter();
        let inner = inner.map(|(program, accounts, data)| Call { outer: 1, height: 2, program: *program, accounts, data });
        told.calls = Some(inner.collect());
        put_effects(&db, creation.tx.slot, &[told], &[true]);
        assert!(reader.round().await.unwrap());
        let answer = call_rpc(&rpc, CREATED).await;
        assert_eq!(answer["result"]["value"]["leafIndex"], 961_456);
        assert_eq!(zk.read_slots(&db).unwrap().unwrap().read, 1);
    }

    async fn call_rpc(rpc: &RpcEngine, hash: &str) -> Value {
        call(rpc, "getCompressedAccount", json!([{ "hash": hash }])).await
    }

    #[tokio::test]
    async fn a_transaction_that_the_engine_refuses_counts_as_not_read_in_the_end() {
        let (transfer, creation) = (transaction("transfer"), transaction("creation"));
        // The engine knows only one of them.
        let (rpc, db, _dir) = build_engine(engine(&[&creation]).await, "");
        let (rpc, zk) = (Arc::new(rpc), Arc::new(ZkWatcher::new()));
        rpc.attach_zk(Arc::clone(&zk));
        record(&db, &[&transfer, &creation], 487_874_100);
        let mut reader = Reader::new(Arc::clone(&db), Arc::clone(&rpc), Arc::clone(&zk));
        for goes_on in [true, false] {
            assert_eq!(reader.round().await.unwrap(), goes_on);
            let read = zk.read_slots(&db).unwrap().unwrap();
            assert_eq!((read.from, read.to, read.read, read.unread), (487_868_621, 487_874_100, 1, 0));
        }
        reader.patience = Duration::ZERO;
        assert!(reader.round().await.unwrap());
        let read = zk.read_slots(&db).unwrap().unwrap();
        assert_eq!((read.from, read.to, read.read, read.unread), (487_868_620, 487_874_100, 1, 1));
        // The leaf tells that there is such an account.
        let why = call_rpc(&rpc, TRANSFERRED).await["error"].take();
        assert!(why["message"].as_str().unwrap().contains("exists, as leaf 60124244"), "{why}");
        assert_eq!(why["data"]["transactionsNotRead"], 1);
        let why = call_rpc(&rpc, "14QcGm3yqXFPTd6zvEBSdWFeckxArwfwY6gBgRknxEa1").await["error"].take();
        assert!(why["message"].as_str().unwrap().contains("one of the 1 transactions that our node could not"), "{why}");

        // An engine that is not there at all says nothing against a transaction.
        let (rpc, db, _dir) = build_engine("http://127.0.0.1:9".to_string(), "");
        let zk = Arc::new(ZkWatcher::new());
        record(&db, &[&transfer, &creation], 487_874_100);
        let mut reader = Reader::new(Arc::clone(&db), Arc::new(rpc), Arc::clone(&zk));
        reader.patience = Duration::ZERO;
        assert!(!reader.round().await.unwrap());
        assert!(zk.read_slots(&db).unwrap().is_none_or(|read| read.unread == 0 && read.from > creation.tx.slot));
    }

    /// `LIGHT_OF_OUR_NODE` is a file with all transactions of Light that our node has recorded, a second run of each, and
    /// the accounts of its trees and queues as they stood after that.
    #[tokio::test]
    #[ignore = "needs transactions and trees of our node"]
    async fn the_accounts_of_our_node_lead_to_the_roots_of_their_trees() {
        let all = sample::OfOurNode::read(&std::env::var("LIGHT_OF_OUR_NODE").unwrap());
        let samples: Vec<&Sample> = all.transactions.iter().collect();
        let (rpc, db, _dir) = build_engine(engine(&samples).await, "");
        let (rpc, zk) = (Arc::new(rpc), Arc::new(ZkWatcher::new()));
        rpc.attach_zk(Arc::clone(&zk));
        // So late that nobody tells any more what they did in their blocks.
        let newest = all.trees.iter().map(|(_, row)| row.slot).max().unwrap() + TOLD_WITHIN;
        db.put_accounts_batch(&all.tables).unwrap();
        record_blocks(&db, &samples, newest);
        snapshot(&db, newest, &all.trees);
        let began = std::time::Instant::now();
        let mut reader = Reader::new(Arc::clone(&db), Arc::clone(&rpc), Arc::clone(&zk));
        while reader.round().await.unwrap() {}
        let mut status = zk.status_json(&db)["compressedAccounts"].take();
        status["newest"].take();
        println!("read in {:?}: {status}", began.elapsed());

        // Each account through the answers that everybody gets, against the accounts of the trees themselves.
        let (mut ways, mut places, mut spent, mut open) = (0, 0, [0; 2], BTreeMap::<String, u32>::new());
        for account in db.compressed_rows::<Account>(ACCOUNT) {
            let made = &account.made;
            let hash = encode_pubkey(&made.hash);
            let answer = call_rpc(&rpc, &hash).await;
            if answer["result"]["value"].is_null() {
                spent[usize::from(answer["blood"]["spent"].is_null())] += 1;
                continue;
            }
            assert_eq!(answer["result"]["value"], account.to_json());
            let proof = call(&rpc, "getCompressedAccountProof", json!([{ "hash": hash }])).await;
            let value = &proof["result"]["value"];
            let (_, row) = all.trees.iter().find(|(tree, _)| *tree == made.at()).unwrap();
            if value["proveByIndex"] == true {
                let at = value["queueOffset"].as_u64().unwrap() as usize;
                assert_eq!(row.data[at..at + 32], made.hash);
                places += 1;
            } else if let Some(nodes) = value["proof"].as_array() {
                let nodes: Vec<Key> = nodes.iter().map(|node| key(node.as_str().unwrap())).collect();
                let root = climb(&made.hash, made.leaf, &nodes).unwrap();
                assert_eq!(root, Tree::of(&row.owner, &row.data).unwrap().root);
                assert_eq!(value["root"], encode_pubkey(&root));
                ways += 1;
            } else {
                *open.entry(proof["error"]["message"].as_str().unwrap().to_string()).or_default() += 1;
            }
        }
        println!("{ways} ways to the root on the chain, {places} places in a queue");
        println!("{} spent by a transaction that we know, {} by another one; not proven: {open:#?}", spent[0], spent[1]);
        assert!(ways > 0 && places > 0);
    }
}
