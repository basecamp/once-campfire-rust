//! `Accounts::CustomStylesController` (reference/app/controllers/accounts/custom_styles_controller.rb).

use campfire_db::Account;
use campfire_kit::{Ctx, ExpiresIn, Freshness, Param, Redirect, Result, StatusCode, format, permit_keys};
use campfire_views::accounts;

use crate::app::AppCtx;
use crate::concerns::{self, Before};
use crate::controllers::accounts::logos::{MAX_AGE, STALE_WHILE_REVALIDATE};
use crate::controllers::presenters::cache_key_with_version;
use crate::controllers::presenters::page::framed_page;

/// The styles as a stylesheet, which the layout links; the page to sign in uses them too.
pub async fn show(c: &mut Ctx) -> Result {
    concerns::before_actions(c, Before::default().allow_unauthenticated_access()).await?;
    let account = c.app().read(Account::first).await?;

    // `stale?(etag: Current.account)`
    let freshness = Freshness {
        etag: account.as_ref().map(|account| cache_key_with_version("accounts", account.id, account.updated_at.jiff())),
        ..Freshness::default()
    };
    if let Some(not_modified) = c.fresh_when(freshness) {
        return Ok(not_modified);
    }
    c.expires_in(MAX_AGE, ExpiresIn { public: true, stale_while_revalidate: Some(STALE_WHILE_REVALIDATE), ..ExpiresIn::default() });

    let custom_styles = account.and_then(|account| account.custom_styles).unwrap_or_default();
    Ok(c.render(StatusCode::OK, &format::CSS, custom_styles))
}

/// `before_action :ensure_can_administer, :set_account`
pub async fn edit(c: &mut Ctx) -> Result {
    concerns::before_actions(c, Before::default()).await?;
    concerns::ensure_can_administer(c)?;
    let account = super::current_account(c).await?;
    c.respond_to(&[&format::HTML])?;
    let custom_styles = account.custom_styles;
    framed_page!(c, StatusCode::OK, |ctx| accounts::CustomStylesEdit { ctx, custom_styles: custom_styles.clone() }).await
}

/// `@account.update!(params.require(:account).permit(:custom_styles))`
pub async fn update(c: &mut Ctx) -> Result {
    concerns::before_actions(c, Before::default()).await?;
    concerns::ensure_can_administer(c)?;
    let mut account = super::current_account(c).await?;
    let params = c.params.require("account")?.permit(&permit_keys(&["custom_styles"]));
    let custom_styles = params.contains_key("custom_styles").then(|| params.get("custom_styles").and_then(Param::to_s));
    c.app().write(move |tx| account.update(tx, None, custom_styles.as_ref().map(|styles| styles.as_deref()), None)).await?;
    let location = c.url_for(&campfire_routes::edit_account_custom_styles());
    c.redirect_to_with(&location, Redirect { notice: Some("✓".into()), ..Redirect::default() })
}
