//! `Users::PushSubscriptionsController` (reference/app/controllers/users/push_subscriptions_controller.rb):
//! the signed-in user's Web Push subscriptions.

pub mod test_notifications;

use std::collections::HashMap;
use std::sync::Mutex;

use campfire_db::{CachedStatements, Connection, PushSubscription, Session, Tx};
use campfire_kit::{Ctx, ParamMap, Result, StatusCode, format, permit_keys};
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

    let existing = {
        let params = params.clone();
        c.app().read(move |conn| find_by(conn, user_id, &params)).await?
    };
    let value = |key: &str| params.get(key).and_then(|p| p.to_s());
    let subscription = existing.unwrap_or_else(|| {
        PushSubscription::new(
            user_id,
            value("endpoint").as_deref(),
            value("p256dh_key").as_deref(),
            value("auth_key").as_deref(),
            c.request.user_agent(),
        )
    });
    // Existing endpoints must pass current validations too
    let resolved = resolve_endpoint(&subscription).await;
    let resolve = move |host: &str| resolved.get(host).cloned().flatten();
    if !subscription.validate(&resolve).is_empty() {
        return Ok(c.head(StatusCode::UNPROCESSABLE_ENTITY));
    }

    let session_id = concerns::require_current_session(c)?.id;
    let registered = c.app().write(move |tx| register_while_signed_in(tx, session_id, subscription, &params, &resolve)).await?;
    Ok(c.head(if registered { StatusCode::OK } else { StatusCode::UNAUTHORIZED }))
}

/// A password change ends every session and subscription. A request that authenticated just before
/// it mustn't put a subscription back, so the session is checked in the write that saves it. So is
/// the endpoint, for two tabs posting at once to register it once.
fn register_while_signed_in(
    tx: &mut Tx<'_>,
    session_id: i64,
    subscription: PushSubscription,
    params: &ParamMap,
    resolve: &dyn Fn(&str) -> Option<String>,
) -> campfire_db::Result<bool> {
    if !Session::exists(tx.conn(), session_id)? {
        return Ok(false);
    }
    match find_by(tx.conn(), subscription.user_id, params)? {
        Some(existing) => presenters::accounts::touch(tx.conn(), "push_subscriptions", existing.id, tx.now())?,
        None => {
            PushSubscription::create(tx, &subscription, resolve)?;
        }
    }
    Ok(true)
}

/// `@push_subscriptions.destroy_by(id: params[:id])`
pub async fn destroy(c: &mut Ctx) -> Result {
    concerns::before_actions(c, Before::default()).await?;
    let user_id = concerns::require_current_user(c)?.id;
    if let Some(id) = c.param_str("id").and_then(integer_cast) {
        c.app()
            .write(move |tx| match PushSubscription::find(tx.conn(), id) {
                Ok(subscription) if subscription.user_id == user_id => subscription.destroy(tx),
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
    use campfire_db::{User, UserChanges};
    use campfire_kit::Param;

    use super::*;
    use crate::controllers::presenters::test_support::TestApp;

    const KEYS: [(&str, &str); 3] = [("endpoint", "https://fcm.googleapis.com/fcm/send/late"), ("p256dh_key", "key"), ("auth_key", "auth")];

    #[tokio::test]
    async fn a_browser_registers_once_and_only_while_its_session_lasts() {
        let Some(app) = TestApp::boot().await else { return };
        let register = |tx: &mut Tx<'_>, user: &User, session_id: i64| {
            let [endpoint, p256dh, auth] = KEYS.map(|(_, value)| Some(value));
            let subscription = PushSubscription::new(user.id, endpoint, p256dh, auth, Some("test"));
            let mut params = ParamMap::new();
            for (key, value) in KEYS {
                params.insert(key, Param::Str(value.into()));
            }
            register_while_signed_in(tx, session_id, subscription, &params, &|_| Some("93.184.216.34".into()))
        };
        app.db()
            .write(move |tx| {
                let mut user = User::active(tx.conn())?.into_iter().find(|user| user.password_digest.is_some()).unwrap();
                PushSubscription::for_user(tx.conn(), user.id)?.iter().try_for_each(|subscription| subscription.destroy(tx))?;
                let session = Session::start(tx, &user, None, None)?.unwrap();

                assert!(register(tx, &user, session.id)?);
                assert!(register(tx, &user, session.id)?);
                assert_eq!(PushSubscription::for_user(tx.conn(), user.id)?.len(), 1);

                let digest = campfire_db::PasswordDigest::create(&uuid::Uuid::new_v4().to_string(), 4).unwrap();
                user.update(tx, UserChanges { password_digest: Some(digest), ..UserChanges::default() })?;
                assert!(!register(tx, &user, session.id)?);
                assert!(PushSubscription::for_user(tx.conn(), user.id)?.is_empty());
                Ok(())
            })
            .await
            .unwrap();
    }
}
