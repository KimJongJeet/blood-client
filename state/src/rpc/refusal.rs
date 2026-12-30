//! Why a call is not answered, in the numbers and words of Solana, and how parameters are read.

use super::exact::NotExact;
use super::{
    err_outcome, err_outcome_with_data, ok_outcome, param_arr_get, parse_commitment_from_value,
    validate_optional_config_arg, CommitmentLevel, DispatchOutcome, RpcEngine, RpcResponsePayload,
    ERR_ACCOUNT_STALE, ERR_INTERNAL_ERROR, ERR_INVALID_PARAMS,
};
use crate::db::StateDb;
use serde_json::{json, Map, Value};
use std::sync::Arc;

pub(super) const ERR_BLOCK_CLEANED_UP: i64 = -32001;
pub(super) const ERR_BLOCK_NOT_AVAILABLE: i64 = -32004;
pub(super) const ERR_SLOT_SKIPPED: i64 = -32007;
pub(super) const ERR_UNSUPPORTED_VERSION: i64 = -32015;
/// Solana's code for a node that has not come so far yet. Clients ask again a little later.
pub(super) const ERR_MIN_CONTEXT_SLOT: i64 = -32016;

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Refusal {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
}

impl Refusal {
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }

    pub fn params(message: impl Into<String>) -> Self {
        Self::new(ERR_INVALID_PARAMS, message)
    }

    pub fn with(mut self, data: Value) -> Self {
        self.data = Some(data);
        self
    }

    pub fn outcome(self, id: Value) -> DispatchOutcome {
        match self.data {
            Some(data) => {
                err_outcome_with_data(id, self.code, &self.message, data, "blood-state")
            }
            None => err_outcome(id, self.code, &self.message, "blood-state"),
        }
    }
}

impl From<NotExact> for Refusal {
    fn from(why: NotExact) -> Self {
        match why.data() {
            Some(data) => Self::new(ERR_ACCOUNT_STALE, why.message()).with(data),
            None => Self::new(ERR_INTERNAL_ERROR, why.message()),
        }
    }
}

impl From<anyhow::Error> for Refusal {
    fn from(err: anyhow::Error) -> Self {
        Self::new(ERR_INTERNAL_ERROR, format!("state db error: {err}"))
    }
}

pub(super) fn slot_param(params: &Value, index: usize, message: &str) -> Result<u64, Refusal> {
    param_arr_get(params, index)
        .and_then(Value::as_u64)
        .ok_or_else(|| Refusal::params(message))
}

/// The commitment in the config at `index` of the parameters.
pub(super) fn commitment_param(params: &Value, index: usize) -> Result<CommitmentLevel, Refusal> {
    validate_optional_config_arg(params, index).map_err(Refusal::params)?;
    parse_commitment_from_value(param_arr_get(params, index)).map_err(Refusal::params)
}

pub(super) fn no_params(params: &Value, method: &str) -> Result<(), Refusal> {
    match params {
        Value::Null => Ok(()),
        Value::Array(list) if list.is_empty() => Ok(()),
        _ => Err(Refusal::params(format!("{method} does not accept parameters"))),
    }
}

/// The option `name` of a config, which has to be one of the `known` words.
pub(super) fn word_param<'a>(
    config: Option<&'a Value>,
    name: &str,
    default: &'a str,
    known: &[&str],
) -> Result<&'a str, Refusal> {
    match config.and_then(|config| config.get(name)) {
        None | Some(Value::Null) => Ok(default),
        Some(Value::String(word)) if known.contains(&word.as_str()) => Ok(word),
        Some(Value::String(word)) => {
            let known = known.join(", ");
            Err(Refusal::params(format!("Unknown {name} {word}, expected one of {known}")))
        }
        Some(_) => Err(Refusal::params(format!("{name} must be a string"))),
    }
}

/// What stands beside the result, where only those who look for it see it.
pub(super) fn with_note(mut outcome: DispatchOutcome, note: Map<String, Value>) -> DispatchOutcome {
    if let RpcResponsePayload::Json(Value::Object(answer)) = &mut outcome.payload {
        if !note.is_empty() {
            answer.insert("blood".to_string(), Value::Object(note));
        }
    }
    outcome
}

impl RpcEngine {
    /// Answers from the database, on a thread that may block.
    pub(super) async fn answer_from_db(
        &self,
        id: Value,
        read: impl FnOnce(&StateDb) -> Result<Value, Refusal> + Send + 'static,
    ) -> DispatchOutcome {
        self.answer_from_db_with_note(id, |db| Ok((read(db)?, Map::new()))).await
    }

    /// The same, for an answer that may have a note beside it.
    pub(super) async fn answer_from_db_with_note(
        &self,
        id: Value,
        read: impl FnOnce(&StateDb) -> Result<(Value, Map<String, Value>), Refusal> + Send + 'static,
    ) -> DispatchOutcome {
        let db = Arc::clone(&self.db);
        match tokio::task::spawn_blocking(move || read(&db)).await {
            Ok(Ok((answer, note))) => with_note(ok_outcome(id, answer, "blood-state"), note),
            Ok(Err(refusal)) => refusal.outcome(id),
            Err(err) => {
                let message = format!("blocking task error: {err}");
                err_outcome(id, ERR_INTERNAL_ERROR, &message, "blood-state")
            }
        }
    }
}

/// What a slot without a block is told with, for data of the error.
pub(super) fn missing_slots(first: u64, last: u64) -> Value {
    json!({ "firstMissingSlot": first, "lastMissingSlot": last })
}
