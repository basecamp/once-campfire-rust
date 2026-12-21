//! `Users::PushSubscriptionsController` (reference/app/controllers/users/push_subscriptions_controller.rb):
//! the signed-in user's Web Push subscriptions.

pub mod test_notifications;

use std::collections::HashMap;
use std::sync::Mutex;

use campfire_db::{CachedStatements, Connection, PushSubscription};
use campfire_kit::{Ctx, Error, ParamMap, Result, StatusCode, format, permit_keys};
use campfire_views::users;
use ruby_compat::integer_cast;
use rusqlite::OptionalExtension;
use rusqlite::types::Value;

use crate::app::AppCtx;
use crate::concerns::{self, Before};
use crate::controllers::presenters;
use crate::controllers::presenters::page::framed_page;
use crate::integrations::net::{Network, guard};

pub async fn index(c: &mut Ctx) -> Result {
    concerns::before_actions(c, Before::default()).await?;
    c.respond_to(&[&format::HTML])?;
    let user_id = concerns::require_current_user(c)?.id;
    let subscriptions = c.app().read(move |conn| PushSubscription::for_user(conn, user_id)).await?;
    let push_subscriptions: Vec<_> = subscriptions.iter().map(presenters::accounts::push_subscription).collect();
    framed_page!(c, StatusCode::OK, |ctx| users::PushSubscriptionsIndex { ctx, push_subscriptions: push_subscriptions.clone() }).await
}

pub async fn create(c: &mut Ctx) -> Result {
    c.wrap_parameters("push_subscription", None);
    concerns::before_actions(c, Before::default()).await?;
    let user_id = concerns::require_current_user(c)?.id;
    let params = push_subscription_params(c)?;

    // The bell checks the browser's current subscription once per page load. Never
    // silently re-enrol a device that the user removed from the server.
    if c.param_str("verify") == Some("1") {
        let registered = c.app().read(move |conn| registered_for_user(conn, user_id, &params)).await?;
        return c.json(StatusCode::OK, &serde_json::json!({ "registered": registered }));
    }

    // `replacing`: the endpoint this browser had before the push service rotated it. A
    // replacement is saved only while that endpoint is still this user's, so neither a device
    // the user removed nor another user's subscription comes back without a tap. The old row
    // goes in the same write, so the device isn't notified twice.
    let replacing = c.param_str("replacing").map(str::to_owned);
    let value = |key: &str| params.get(key).and_then(|p| p.to_s());
    let candidate = PushSubscription::new(
        user_id,
        value("endpoint").as_deref(),
        value("p256dh_key").as_deref(),
        value("auth_key").as_deref(),
        c.request.user_agent(),
    );
    let resolved = resolve_endpoint(&candidate).await;
    let session_id = concerns::current_session(c).map(|session| session.id);
    let saved = c
        .app()
        .db
        .write(move |tx| save(tx, session_id, &params, &candidate, replacing, &|host| resolved.get(host).cloned().flatten()))
        .await
        .map_err(Error::internal)?;
    Ok(c.head(match saved {
        Outcome::Saved => StatusCode::OK,
        Outcome::Invalid => StatusCode::UNPROCESSABLE_ENTITY,
        Outcome::NotReplaceable => StatusCode::CONFLICT,
        Outcome::SignedOut => StatusCode::UNAUTHORIZED,
    }))
}

/// `Current.user.push_subscriptions.find_by(...)` touched, or created, in one write; checked
/// inside it, so two tabs (or a tab and the service worker) saving the same subscription at once
/// make one row.
///
/// With `replacing`, the subscription takes over that endpoint's row, keeping its id (a removal
/// already on screen still removes the device), but only while the endpoint is still the user's
/// and the new one isn't another user's: a removed device, or a browser another account has since
/// subscribed, needs a tap. A replacement already saved (by another tab, or the service worker)
/// is a no-op.
///
/// A browser's subscription is one account's: saving it (a tap) takes it from any other account
/// that had it, as when someone signs in to a browser another account had subscribed. Rails
/// would leave both, and the browser would get the other account's notifications too.
fn save(
    tx: &mut campfire_db::Tx<'_>,
    session_id: Option<i64>,
    params: &ParamMap,
    candidate: &PushSubscription,
    replacing: Option<String>,
    resolve: &dyn Fn(&str) -> Option<String>,
) -> campfire_db::Result<Outcome> {
    // Signed out while this request waited (on DNS, or for the writer): save nothing. The
    // sign-out removes what was saved before it.
    if let Some(id) = session_id
        && !session_exists(tx.conn(), id)?
    {
        return Ok(Outcome::SignedOut);
    }
    let user_id = candidate.user_id;
    let existing = find_by(tx.conn(), user_id, params)?;
    // Only a tap takes a browser another account shares, on either side of a swap.
    if let Some(old) = &replacing
        && (belongs_to_another_user(tx.conn(), user_id, old)?
            || belongs_to_another_user(tx.conn(), user_id, candidate.endpoint.as_deref().unwrap_or_default())?)
    {
        return Ok(Outcome::NotReplaceable);
    }
    let kept = match (existing, &replacing) {
        // Existing endpoints must pass current validations
        (Some(existing), _) if !existing.validate(resolve).is_empty() => return Ok(Outcome::Invalid),
        (Some(existing), _) => {
            presenters::accounts::touch(tx.conn(), "push_subscriptions", existing.id, tx.now())?;
            existing.id
        }
        (None, None) => match PushSubscription::create(tx, candidate, resolve) {
            Ok(created) => created.id,
            Err(campfire_db::Error::RecordInvalid(_)) => return Ok(Outcome::Invalid),
            Err(error) => return Err(error),
        },
        (None, Some(old)) => {
            let Some(row) = id_for_endpoint(tx.conn(), user_id, old)? else { return Ok(Outcome::NotReplaceable) };
            if !candidate.validate(resolve).is_empty() {
                return Ok(Outcome::Invalid);
            }
            let sql = r#"UPDATE "push_subscriptions" SET "endpoint" = ?, "p256dh_key" = ?, "auth_key" = ?, "user_agent" = ?, "updated_at" = ? WHERE "push_subscriptions"."id" = ?"#;
            let c = candidate;
            tx.conn().execute_cached(sql, rusqlite::params![c.endpoint, c.p256dh_key, c.auth_key, c.user_agent, tx.now(), row])?;
            row
        }
    };
    if let Some(old) = &replacing {
        let sql = r#"DELETE FROM "push_subscriptions" WHERE "push_subscriptions"."user_id" = ? AND "push_subscriptions"."endpoint" IN (?, ?) AND "push_subscriptions"."id" != ?"#;
        tx.conn().execute_cached(sql, rusqlite::params![user_id, old, candidate.endpoint, kept])?;
    }
    let sql = r#"DELETE FROM "push_subscriptions" WHERE "push_subscriptions"."endpoint" = ? AND "push_subscriptions"."user_id" != ?"#;
    tx.conn().execute_cached(sql, rusqlite::params![candidate.endpoint, user_id])?;
    Ok(Outcome::Saved)
}

#[derive(Debug, PartialEq, Eq)]
enum Outcome {
    Saved,
    Invalid,
    /// The subscription it was to replace isn't this user's (any more).
    NotReplaceable,
    SignedOut,
}

fn id_for_endpoint(conn: &Connection, user_id: i64, endpoint: &str) -> campfire_db::Result<Option<i64>> {
    let sql = r#"SELECT "push_subscriptions"."id" FROM "push_subscriptions" WHERE "push_subscriptions"."user_id" = ? AND "push_subscriptions"."endpoint" = ? ORDER BY "push_subscriptions"."id" LIMIT 1"#;
    Ok(conn.query_row_cached(sql, rusqlite::params![user_id, endpoint], |row| row.get(0)).optional()?)
}

fn belongs_to_another_user(conn: &Connection, user_id: i64, endpoint: &str) -> campfire_db::Result<bool> {
    PushSubscription::shared_with_another_user(conn, user_id, endpoint)
}

fn session_exists(conn: &Connection, id: i64) -> campfire_db::Result<bool> {
    let sql = r#"SELECT 1 FROM "sessions" WHERE "sessions"."id" = ? LIMIT 1"#;
    Ok(conn.query_row_cached(sql, [id], |_| Ok(())).optional()?.is_some())
}

/// `@push_subscriptions.destroy_by(id: params[:id])`, along with any other account's rows for the
/// same browser (see `PushSubscription::destroy_by_endpoint_for_everyone`).
pub async fn destroy(c: &mut Ctx) -> Result {
    concerns::before_actions(c, Before::default()).await?;
    let user_id = concerns::require_current_user(c)?.id;
    if let Some(id) = c.param_str("id").and_then(integer_cast) {
        c.app()
            .write(move |tx| match PushSubscription::find(tx.conn(), id) {
                Ok(subscription) if subscription.user_id == user_id => match subscription.endpoint.as_deref() {
                    Some(endpoint) => PushSubscription::destroy_by_endpoint_for_everyone(tx, user_id, endpoint),
                    None => subscription.destroy(tx),
                },
                Ok(_) | Err(campfire_db::Error::RecordNotFound(_)) => Ok(()),
                Err(error) => Err(error),
            })
            .await?;
    }
    let location = c.url_for(&campfire_routes::user_push_subscriptions());
    c.redirect_to(&location)
}

/// `params.require(:push_subscription).permit(:endpoint, :p256dh_key, :auth_key)`
fn push_subscription_params(c: &Ctx) -> Result<ParamMap> {
    Ok(c.params.require("push_subscription")?.permit(&permit_keys(&["endpoint", "p256dh_key", "auth_key"])))
}

/// Whether the user has this exact subscription, and no other user has it too: a browser shared
/// that way (as an upgraded Rails database may have it) needs a tap, which takes it for one.
fn registered_for_user(conn: &Connection, user_id: i64, params: &ParamMap) -> campfire_db::Result<bool> {
    let (Some(endpoint), Some(key), Some(auth)) = (params.str("endpoint"), params.str("p256dh_key"), params.str("auth_key")) else {
        return Ok(false);
    };
    Ok(PushSubscription::find_for_user_by_keys(conn, user_id, endpoint, key, auth)?.is_some()
        && !belongs_to_another_user(conn, user_id, endpoint)?)
}

/// `Current.user.push_subscriptions.find_by(push_subscription_params)`: only the given keys are
/// conditions (none at all finds the user's first subscription); nil is `IS NULL`.
fn find_by(conn: &Connection, user_id: i64, params: &ParamMap) -> campfire_db::Result<Option<PushSubscription>> {
    let mut sql = String::from(r#"SELECT "push_subscriptions"."id" FROM "push_subscriptions" WHERE "push_subscriptions"."user_id" = ?"#);
    let mut values = vec![Value::Integer(user_id)];
    for (key, param) in params.iter() {
        match param.to_s() {
            Some(value) => {
                sql.push_str(&format!(r#" AND "push_subscriptions"."{key}" = ?"#));
                values.push(Value::Text(value));
            }
            None => sql.push_str(&format!(r#" AND "push_subscriptions"."{key}" IS NULL"#)),
        }
    }
    sql.push_str(" LIMIT 1");
    let id: Option<i64> = conn.query_row_cached(&sql, rusqlite::params_from_iter(values), |row| row.get(0)).optional()?;
    id.map(|id| PushSubscription::find(conn, id)).transpose()
}

/// `RestrictedHTTP::PrivateNetworkGuard.resolve(endpoint_uri.host)`, done ahead of the (synchronous)
/// validation for the one host it asks about: a first pass records the host, then it's resolved.
async fn resolve_endpoint(subscription: &PushSubscription) -> HashMap<String, Option<String>> {
    let asked = Mutex::new(None);
    subscription.validate(&|host| {
        *asked.lock().unwrap() = Some(host.to_string());
        None
    });
    let mut resolved = HashMap::new();
    if let Some(host) = asked.into_inner().unwrap() {
        let network = Network::system();
        let ip = guard::resolve(&*network.resolver, &host).await.ok().map(|ip| ip.to_string());
        resolved.insert(host, ip);
    }
    resolved
}

#[cfg(test)]
mod tests {
    use super::*;
    use campfire_db::{Env, NewUser, User, run_write, schema};

    #[test]
    fn verify_matches_the_current_users_whole_subscription_without_registering_anything() {
        let env = Env::default();
        let mut conn = Connection::open_in_memory().unwrap();
        schema::prepare(&mut conn, "test", &*env.clock).unwrap();
        let endpoint = "https://fcm.googleapis.com/fcm/send/example";
        let mut params = ParamMap::new();
        params.insert("endpoint", endpoint.into());
        params.insert("p256dh_key", "public".into());
        params.insert("auth_key", "auth".into());
        assert!(!registered_for_user(&conn, 1, &params).unwrap());
        assert_eq!(PushSubscription::count(&conn).unwrap(), 0);

        let saved = run_write(&conn, &env, |tx| {
            let user = User::create(tx, NewUser { name: "Alice".into(), ..Default::default() })?;
            let device = PushSubscription::new(user.id, Some(endpoint), Some("public"), Some("auth"), None);
            PushSubscription::create(tx, &device, &|_| Some("142.250.185.206".into()))
        })
        .unwrap();
        conn.pragma_update(None, "query_only", true).unwrap();
        assert!(registered_for_user(&conn, saved.user_id, &params).unwrap());
        assert!(!registered_for_user(&conn, saved.user_id + 1, &params).unwrap());
        params.insert("auth_key", "changed".into());
        assert!(!registered_for_user(&conn, saved.user_id, &params).unwrap());
        assert!(!registered_for_user(&conn, saved.user_id, &ParamMap::new()).unwrap());

        // The same browser saved for another user as well (Rails allowed it): neither is told
        // it's registered, so a tap settles whose it is.
        params.insert("auth_key", "auth".into());
        conn.pragma_update(None, "query_only", false).unwrap();
        run_write(&conn, &env, |tx| {
            let other = User::create(tx, NewUser { name: "Bob".into(), ..Default::default() })?;
            let device = PushSubscription::new(other.id, Some(endpoint), Some("public"), Some("auth"), None);
            PushSubscription::create(tx, &device, &|_| Some("142.250.185.206".into()))
        })
        .unwrap();
        assert!(!registered_for_user(&conn, saved.user_id, &params).unwrap());
    }

    fn device(user_id: i64, endpoint: &str) -> (PushSubscription, ParamMap) {
        let subscription = PushSubscription::new(user_id, Some(endpoint), Some("public"), Some("auth"), None);
        let mut params = ParamMap::new();
        params.insert("endpoint", endpoint.into());
        params.insert("p256dh_key", "public".into());
        params.insert("auth_key", "auth".into());
        (subscription, params)
    }

    fn endpoints(conn: &Connection, user_id: i64) -> Vec<String> {
        PushSubscription::for_user(conn, user_id).unwrap().into_iter().filter_map(|s| s.endpoint).collect()
    }

    #[test]
    fn a_rotated_subscription_replaces_one_the_user_still_has_and_nothing_else() {
        let env = Env::default();
        let mut conn = Connection::open_in_memory().unwrap();
        schema::prepare(&mut conn, "test", &*env.clock).unwrap();
        let public = |_: &str| Some("142.250.185.206".to_string());
        let (old, new) = ("https://fcm.googleapis.com/fcm/send/old", "https://fcm.googleapis.com/fcm/send/new");
        let (alice, bob) = run_write(&conn, &env, |tx| {
            let alice = User::create(tx, NewUser { name: "Alice".into(), ..Default::default() })?;
            let bob = User::create(tx, NewUser { name: "Bob".into(), ..Default::default() })?;
            Ok((alice.id, bob.id))
        })
        .unwrap();
        let save_as = |user_id: i64, endpoint: &str, replacing: Option<&str>| {
            let (candidate, params) = device(user_id, endpoint);
            run_write(&conn, &env, |tx| save(tx, None, &params, &candidate, replacing.map(str::to_owned), &public)).unwrap()
        };

        assert_eq!(save_as(alice, old, None), Outcome::Saved);
        assert_eq!(save_as(alice, old, None), Outcome::Saved, "saving it again touches it");
        assert_eq!(endpoints(&conn, alice), [old]);

        // Another user can't take over Alice's device by claiming to replace it.
        assert_eq!(save_as(bob, new, Some(old)), Outcome::NotReplaceable);
        assert!(endpoints(&conn, bob).is_empty());

        let id = PushSubscription::for_user(&conn, alice).unwrap()[0].id;
        assert_eq!(save_as(alice, new, Some(old)), Outcome::Saved);
        assert_eq!(endpoints(&conn, alice), [new]);
        assert_eq!(PushSubscription::for_user(&conn, alice).unwrap()[0].id, id, "a removal already on screen still applies");

        // Once the old endpoint is gone (removed by the user, or expired), only a tap brings
        // the device back.
        let rotated_again = "https://fcm.googleapis.com/fcm/send/newer";
        assert_eq!(save_as(alice, rotated_again, Some(old)), Outcome::NotReplaceable);
        assert_eq!(endpoints(&conn, alice), [new]);

        assert_eq!(save_as(alice, "https://attacker.example.com/collect", None), Outcome::Invalid);
        assert_eq!(save_as(alice, new, Some(new)), Outcome::Saved, "replacing itself is saving it");
        assert_eq!(endpoints(&conn, alice), [new]);

        // A second save of the same rotation (another tab, or the service worker) is a no-op.
        assert_eq!(save_as(alice, rotated_again, None), Outcome::Saved);
        assert_eq!(save_as(alice, new, Some(rotated_again)), Outcome::Saved);
        assert_eq!(save_as(alice, new, Some(rotated_again)), Outcome::Saved);
        assert_eq!(endpoints(&conn, alice), [new]);

        // Claiming to replace an endpoint with itself still needs it to be the user's.
        assert_eq!(save_as(bob, new, Some(new)), Outcome::NotReplaceable);
        assert!(endpoints(&conn, bob).is_empty());

        // Bob signs in on Alice's browser and subscribes it with a tap. When Alice is back, her
        // remembered endpoint can't quietly take Bob's subscription too.
        let bobs = "https://fcm.googleapis.com/fcm/send/bobs";
        assert_eq!(save_as(bob, bobs, None), Outcome::Saved);
        assert_eq!(save_as(alice, bobs, Some(new)), Outcome::NotReplaceable);
        assert_eq!(endpoints(&conn, alice), [new]);
        assert_eq!(endpoints(&conn, bob), [bobs]);

        // Alice taps the bell on that browser: it's hers now, and no longer Bob's.
        assert_eq!(save_as(alice, bobs, None), Outcome::Saved);
        assert_eq!(endpoints(&conn, alice), [new, bobs]);
        assert!(endpoints(&conn, bob).is_empty());

        // A browser both have (from Rails) isn't swapped away by either...
        let shared = "https://fcm.googleapis.com/fcm/send/shared";
        let (mut alices, mut bobs_row) = (device(alice, shared).0, device(bob, shared).0);
        run_write(&conn, &env, |tx| {
            alices = PushSubscription::create(tx, &alices, &public)?;
            bobs_row = PushSubscription::create(tx, &bobs_row, &public)?;
            Ok(())
        })
        .unwrap();
        assert_eq!(save_as(bob, "https://fcm.googleapis.com/fcm/send/split", Some(shared)), Outcome::NotReplaceable);
        // ...and once one removes it, it's no one's.
        run_write(&conn, &env, |tx| PushSubscription::destroy_by_endpoint_for_everyone(tx, alice, shared)).unwrap();
        assert!(!endpoints(&conn, bob).contains(&shared.to_string()));
        // Naming an endpoint the user never had removes nothing.
        let only_bobs = "https://fcm.googleapis.com/fcm/send/only-bobs";
        assert_eq!(save_as(bob, only_bobs, None), Outcome::Saved);
        run_write(&conn, &env, |tx| PushSubscription::destroy_by_endpoint_for_everyone(tx, alice, only_bobs)).unwrap();
        assert_eq!(endpoints(&conn, bob), [only_bobs]);
    }

    #[test]
    fn nothing_is_saved_for_a_session_that_ended_meanwhile() {
        let env = Env::default();
        let mut conn = Connection::open_in_memory().unwrap();
        schema::prepare(&mut conn, "test", &*env.clock).unwrap();
        let public = |_: &str| Some("142.250.185.206".to_string());
        let (alice, session) = run_write(&conn, &env, |tx| {
            let alice = User::create(tx, NewUser { name: "Alice".into(), ..Default::default() })?;
            let session = campfire_db::Session::start(tx, alice.id, None, Some("203.0.113.9"))?;
            Ok((alice.id, session))
        })
        .unwrap();
        let session = session.expect("a session");
        let (candidate, params) = device(alice, "https://fcm.googleapis.com/fcm/send/late");
        run_write(&conn, &env, |tx| session.destroy(tx)).unwrap();
        let saved = run_write(&conn, &env, |tx| save(tx, Some(session.id), &params, &candidate, None, &public)).unwrap();
        assert_eq!(saved, Outcome::SignedOut);
        assert!(endpoints(&conn, alice).is_empty());
    }

    #[test]
    fn new_keys_for_the_same_endpoint_replace_its_row() {
        let env = Env::default();
        let mut conn = Connection::open_in_memory().unwrap();
        schema::prepare(&mut conn, "test", &*env.clock).unwrap();
        let public = |_: &str| Some("142.250.185.206".to_string());
        let endpoint = "https://fcm.googleapis.com/fcm/send/same";
        let alice = run_write(&conn, &env, |tx| Ok(User::create(tx, NewUser { name: "Alice".into(), ..Default::default() })?.id)).unwrap();
        let (first, params) = device(alice, endpoint);
        run_write(&conn, &env, |tx| save(tx, None, &params, &first, None, &public)).unwrap();

        let mut rekeyed = first.clone();
        rekeyed.p256dh_key = Some("rotated".into());
        let mut params = params.clone();
        params.insert("p256dh_key", "rotated".into());
        let saved = run_write(&conn, &env, |tx| save(tx, None, &params, &rekeyed, Some(endpoint.into()), &public)).unwrap();
        assert_eq!(saved, Outcome::Saved);
        let rows = PushSubscription::for_user(&conn, alice).unwrap();
        assert_eq!(rows.iter().map(|s| s.p256dh_key.as_deref()).collect::<Vec<_>>(), [Some("rotated")]);
    }
}
