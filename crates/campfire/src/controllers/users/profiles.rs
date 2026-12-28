//! `Users::ProfilesController` (reference/app/controllers/users/profiles_controller.rb): the
//! signed-in user's own profile.

use campfire_db::{User, UserChanges};
use campfire_kit::{Ctx, Error, Redirect, Result, StatusCode, format, permit_keys};
use campfire_views::users;

use crate::app::AppCtx;
use crate::concerns::{self, Before};
use crate::controllers::presenters::attachments::{self, Assignment, Record};
use crate::controllers::presenters::page::framed_page;
use crate::controllers::presenters::{self, accounts::string_attribute};
use crate::controllers::sessions::over_rate_limit;

/// `set_user` (`Current.user`); memberships partitioned into direct and shared rooms.
pub async fn show(c: &mut Ctx) -> Result {
    concerns::before_actions(c, Before::default()).await?;
    c.respond_to(&[&format::HTML])?;
    let user = concerns::require_current_user(c)?.clone();
    let secrets = c.app().secrets.clone();
    let transfer_id = presenters::accounts::transfer_id(&secrets, &user, c.now());
    let (avatar_attached, (direct_memberships, shared_memberships)) = {
        let user = user.clone();
        c.app()
            .read(move |conn| {
                let attached = attachments::attached_blob(conn, "User", user.id, "avatar")?.is_some();
                Ok((attached, presenters::accounts::profile_memberships(conn, &user)?))
            })
            .await?
    };
    let user = presenters::user_summary(&secrets, &user);
    framed_page!(c, StatusCode::OK, |ctx| users::ProfileShow {
        ctx,
        user: user.clone(),
        avatar_attached,
        transfer_id: transfer_id.clone(),
        shared_memberships: shared_memberships.clone(),
        direct_memberships: direct_memberships.clone(),
    })
    .await
}

/// `@user.update user_params`, then `redirect_to user_profile_url, notice: update_notice`.
///
/// Changing the password takes the current one, and ends the user's sessions, so this browser
/// gets a new one.
pub async fn update(c: &mut Ctx) -> Result {
    concerns::before_actions(c, Before::default()).await?;
    let mut user = concerns::require_current_user(c)?.clone();

    // params.require(:user).permit(:name, :avatar, :email_address, :password, :bio).compact
    let params = c.params.require("user")?.permit(&permit_keys(&["name", "avatar", "email_address", "password", "bio"]));
    let present = |key: &str| string_attribute(&params, key).flatten();
    // `password=` ignores a blank password.
    let new_password = present("password").filter(|password| !password.is_empty());

    // Limited like signing in.
    let challenge = password_challenge(c);
    if !challenge.is_empty() && over_rate_limit(c, "users/profiles")? {
        return redirect_to_profile(c, Redirect { alert: Some(TOO_MANY_ATTEMPTS.into()), ..Redirect::default() });
    }
    let changes_password = new_password.is_some();
    if changes_password {
        if challenge.is_empty() {
            return redirect_to_profile(c, Redirect { alert: Some(MISSING_CHALLENGE.into()), ..Redirect::default() });
        }
        let checked = user.clone();
        let matches = tokio::task::spawn_blocking(move || checked.authenticate(&challenge)).await.map_err(Error::internal)?;
        if !matches {
            return redirect_to_profile(c, Redirect { alert: Some(WRONG_CHALLENGE.into()), ..Redirect::default() });
        }
    }

    let changes = UserChanges {
        name: present("name"),
        email_address: present("email_address").map(Some),
        password_digest: concerns::password_digest(c, new_password).await?,
        bio: present("bio").map(Some),
        ..UserChanges::default()
    };
    let avatar = match Assignment::from_params(&params, "avatar")? {
        // `.compact` drops a nil avatar before it's assigned.
        Assignment::Delete if params.get("avatar").is_none_or(|p| p.is_null()) => Assignment::Unchanged,
        assignment => assignment,
    };
    // `params[:user][:avatar] ? ... : "✓"`: any non-nil value counts.
    let notice = match c.params.get("user").and_then(|user| user.get("avatar")) {
        Some(avatar) if !avatar.is_null() => "It may take up to 30 minutes to change everywhere.",
        _ => "✓",
    };

    let avatar = avatar.stage(c.app()).await?;
    let saved = c
        .app()
        .write(move |tx| {
            // The password checked above may have changed since, and this browser's session ended
            // with it.
            if changes_password && User::find(tx.conn(), user.id)?.password_digest != user.password_digest {
                return Ok(None);
            }
            user.update(tx, changes)?;
            let pending = attachments::assign(tx, Record::user(user.id), "avatar", avatar)?;
            Ok(Some((user, pending)))
        })
        .await?;
    let Some((user, pending)) = saved else { return redirect_to_sign_in(c) };
    attachments::analyze_later(c.app(), pending);

    // No session when the password changed again, or the user stopped being active, meanwhile.
    if changes_password && concerns::start_new_session_for(c, user).await?.is_none() {
        return redirect_to_sign_in(c);
    }
    redirect_to_profile(c, Redirect { notice: Some(notice.into()), ..Redirect::default() })
}

const MISSING_CHALLENGE: &str = "Enter your current password to change it.";
const WRONG_CHALLENGE: &str = "That isn't your current password.";
const TOO_MANY_ATTEMPTS: &str = "Too many attempts. Try again in a few minutes.";

/// `params[:user][:password_challenge]`, the current password. Only a string is one, so the rate
/// limit counts exactly what's checked.
fn password_challenge(c: &Ctx) -> String {
    let challenge = c.params.get("user").and_then(|user| user.get("password_challenge")).and_then(|param| param.as_str());
    challenge.unwrap_or_default().to_string()
}

fn redirect_to_profile(c: &mut Ctx, redirect: Redirect) -> Result {
    let location = c.url_for(&campfire_routes::user_profile());
    c.redirect_to_with(&location, redirect)
}

fn redirect_to_sign_in(c: &mut Ctx) -> Result {
    let location = c.url_for(&campfire_routes::new_session());
    c.redirect_to(&location)
}
