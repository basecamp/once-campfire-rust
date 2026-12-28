//! `AccountsController` (reference/app/controllers/accounts_controller.rb): account settings.

pub mod bots;
pub mod custom_styles;
pub mod join_codes;
pub mod logos;
pub mod users;

use campfire_db::{Account, Role, User};
use campfire_kit::params::Permit;
use campfire_kit::{Ctx, Error, Param, Redirect, Result, StatusCode, format};
use campfire_views::accounts;

use super::presenters;
use super::presenters::attachments::{self, Assignment, Record};
use super::presenters::pagination::Page;
use crate::app::AppCtx;
use crate::concerns::{self, Before, current_user};
use crate::controllers::presenters::page::framed_page;

/// `set_page_and_extract_portion_from users.member, per_page: 500`
const PER_PAGE: &[i64] = &[500];

/// Every administrator, then a page of members; `accounts/users` lists the pages that follow.
pub async fn edit(c: &mut Ctx) -> Result {
    concerns::before_actions(c, Before::default()).await?;
    let account = current_account(c).await?;
    c.respond_to(&[&format::HTML])?;
    let can_administer = current_user(c).is_some_and(|user| user.can_administer(None, false));
    let (administrators, members) = c
        .app()
        .read_offloaded(move |conn| {
            let users = |role| presenters::accounts::account_users(conn, can_administer, role);
            Ok((users(Role::Administrator)?, users(Role::Member)?))
        })
        .await?;
    let page = Page::new(c.param_str("page"), members.len() as i64, PER_PAGE);

    let secrets = c.app().secrets.clone();
    let summaries = |users: &[User]| users.iter().map(|user| presenters::user_summary(&secrets, user)).collect::<Vec<_>>();
    let (administrators, members) = (summaries(&administrators), summaries(&page.records(&members)));
    let next_page = (!page.is_last()).then(|| page.next_param().to_string());
    let restrict_room_creation_to_administrators = account.settings().restrict_room_creation_to_administrators();
    framed_page!(c, StatusCode::OK, |ctx| accounts::Edit {
        ctx,
        account_id: account.id,
        join_code: account.join_code.clone(),
        restrict_room_creation_to_administrators,
        administrators: administrators.clone(),
        members: members.clone(),
        next_page: next_page.clone(),
    })
    .await
}

/// `@account.update!(params.require(:account).permit(:name, :logo, settings: {}))`
pub async fn update(c: &mut Ctx) -> Result {
    concerns::before_actions(c, Before::default()).await?;
    concerns::ensure_can_administer(c)?;
    let mut account = current_account(c).await?;

    let params = c.params.require("account")?.permit(&[Permit::from("name"), Permit::from("logo"), Permit::AnyHash("settings".into())]);
    let name = params.get("name").and_then(Param::to_s);
    let settings: Option<Vec<(String, String)>> = params
        .get("settings")
        .and_then(Param::as_hash)
        .map(|settings| settings.iter().map(|(key, value)| (key.clone(), value.to_s().unwrap_or_default())).collect());
    let logo = Assignment::from_params(&params, "logo")?.stage(c.app()).await?;

    let pending = c
        .app()
        .write(move |tx| {
            let settings: Option<Vec<(&str, &str)>> = settings.as_ref().map(|s| s.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect());
            account.update(tx, name.as_deref(), None, settings.as_deref())?;
            attachments::assign(tx, Record::account(account.id), "logo", logo)
        })
        .await?;
    attachments::analyze_later(c.app(), pending);

    let location = c.url_for(&campfire_routes::edit_account());
    c.redirect_to_with(&location, Redirect { notice: Some("✓".into()), ..Redirect::default() })
}

/// `Current.account` where the reference dereferences it (a nil account raises NoMethodError).
pub async fn current_account(c: &Ctx) -> Result<Account> {
    c.app().read(Account::first).await?.ok_or_else(|| Error::internal(anyhow::anyhow!("no account")))
}
