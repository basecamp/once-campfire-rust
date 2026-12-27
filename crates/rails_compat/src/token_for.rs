//! `ActiveRecord::TokenFor` (`generates_token_for(purpose, expires_in:) { ... }`): a signed token
//! holding a record's id and the block's value, which stops being valid when that value changes.
//!
//! The verifier is `Rails.application.message_verifier("active_record/token_for")`, an app
//! verifier with the defaults. The purpose is `[model name, purpose, expires_in].join("\n")`.
use jiff::{SignedDuration, Timestamp};
use serde_json::{Value, json};

use crate::Secrets;
use crate::message_verifier::{Digest, Encoding, MessageVerifier, Serializer};

const SALT: &str = "active_record/token_for";

/// A `generates_token_for` declaration.
#[derive(Debug, Clone, Copy)]
pub struct TokenDefinition {
    pub model_name: &'static str,
    pub purpose: &'static str,
    pub expires_in: SignedDuration,
}

impl TokenDefinition {
    /// `record.generate_token_for(purpose)`, given what the block returns for the record.
    pub fn generate(&self, secrets: &Secrets, id: i64, embedded: &Value, now: Timestamp) -> String {
        verifier(secrets).generate(&json!([id, embedded]), Some(&self.full_purpose()), Some(now + self.expires_in))
    }

    /// The first half of `find_by_token_for`: the id to look up and the value to compare with
    /// what the block returns for that record now, or `None` for a token that can't be read.
    pub fn verify(&self, secrets: &Secrets, token: &str, now: Timestamp) -> Option<(i64, Value)> {
        match verifier(secrets).verify(token, Some(&self.full_purpose()), now).ok()? {
            Value::Array(payload) => match payload.as_slice() {
                [id, embedded] => Some((id.as_i64()?, embedded.clone())),
                _ => None,
            },
            _ => None,
        }
    }

    fn full_purpose(&self) -> String {
        format!("{}\n{}\n{}", self.model_name, self.purpose, self.expires_in.as_secs())
    }
}

fn verifier(secrets: &Secrets) -> MessageVerifier {
    let secret = secrets.key_generator.generate_key(SALT, 64);
    MessageVerifier::new(secret, Digest::Sha1, Encoding::Strict, Serializer::JsonWithFallback { allow_marshal: true })
}

#[cfg(test)]
mod tests {
    use super::*;

    const TRANSFER: TokenDefinition =
        TokenDefinition { model_name: "User", purpose: "transfer", expires_in: SignedDuration::from_hours(4) };

    /// From Rails, with `SECRET_KEY_BASE` from `parity/.env.reference`, at 2026-01-01T00:00:00Z.
    const VECTORS: [(i64, Option<&str>, &str); 2] = [
        (
            7,
            Some("mnopqrstuv"),
            "eyJfcmFpbHMiOnsiZGF0YSI6WzcsIm1ub3BxcnN0dXYiXSwiZXhwIjoiMjAyNi0wMS0wMVQwNDowMDowMC4wMDBaIiwicHVyIjoiVXNlclxudHJhbnNmZXJcbjE0NDAwIn19--2fb42fb6833ad4bf33b55e0345144ed1d7fed703",
        ),
        (
            8,
            None,
            "eyJfcmFpbHMiOnsiZGF0YSI6WzgsbnVsbF0sImV4cCI6IjIwMjYtMDEtMDFUMDQ6MDA6MDAuMDAwWiIsInB1ciI6IlVzZXJcbnRyYW5zZmVyXG4xNDQwMCJ9fQ==--825d918ea4977c67d1f00531aa3d86d5e500f316",
        ),
    ];

    fn secrets() -> Secrets {
        let env = include_str!("../../../parity/.env.reference");
        Secrets::new(env.lines().find_map(|line| line.strip_prefix("SECRET_KEY_BASE=")).unwrap())
    }

    #[test]
    fn generates_and_reads_what_rails_does() {
        let now: Timestamp = "2026-01-01T00:00:00Z".parse().unwrap();
        for (id, embedded, token) in VECTORS {
            let embedded = json!(embedded);
            assert_eq!(TRANSFER.generate(&secrets(), id, &embedded, now), token);
            assert_eq!(TRANSFER.verify(&secrets(), token, now), Some((id, embedded)));
        }
    }

    #[test]
    fn refuses_expired_tokens_and_other_purposes() {
        let now: Timestamp = "2026-01-01T00:00:00Z".parse().unwrap();
        let token = VECTORS[0].2;
        assert_eq!(TRANSFER.verify(&secrets(), token, now + SignedDuration::from_hours(5)), None);
        assert_eq!(TokenDefinition { purpose: "other", ..TRANSFER }.verify(&secrets(), token, now), None);
        assert_eq!(TRANSFER.verify(&secrets(), "bogus", now), None);
    }
}
