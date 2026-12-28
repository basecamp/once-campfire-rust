//! The `Content-Security-Policy` of current Campfire (`config/initializers/content_security_policy.rb`
//! and `app/controllers/concerns/inline_script_hashes.rb`): pages run the scripts under `/assets/`
//! and the two inline ones `javascript_importmap_tags` writes, allowed by their hash, so a rendered
//! page can be cached. Images, media, styles and connections aren't restricted.

use std::sync::LazyLock;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use campfire_kit::http::header;
use campfire_kit::{Ctx, Response, StatusCode};
use sha2::{Digest, Sha256};

use crate::app::AppCtx;

static INLINE_SCRIPTS: LazyLock<String> = LazyLock::new(|| {
    let hashes = inline_scripts(campfire_assets::javascript_importmap_tags())
        .map(|script| format!("'sha256-{}'", STANDARD.encode(Sha256::digest(script))));
    hashes.collect::<Vec<_>>().join(" ")
});

/// Adds the policy, unless it's turned off. A 304 has none, as in Rails: the browser keeps the one
/// the page came with.
pub fn apply(c: &Ctx, response: Response) -> Response {
    if c.app().config.disable_content_security_policy || response.status == StatusCode::NOT_MODIFIED {
        return response;
    }
    response.header(header::CONTENT_SECURITY_POLICY, &policy(&c.request.host_with_port()))
}

/// Sources on this host leave out the scheme, so they take the page's own even behind a proxy that
/// terminates TLS without saying so. A policy can't name some hosts (an IPv6 address), whose pages
/// get `'self'`.
fn policy(host: &str) -> String {
    let (scripts, worker) = if can_be_named(host) {
        (format!("{host}/assets/"), format!("{host}/service-worker.js"))
    } else {
        ("'self'".to_string(), "'self'".to_string())
    };
    format!("script-src {scripts} {}; object-src 'none'; base-uri 'self'; worker-src {worker}", *INLINE_SCRIPTS)
}

fn can_be_named(host: &str) -> bool {
    let name = host.split_once(':').map_or(host, |(name, _port)| name);
    let port = host.strip_prefix(name).unwrap_or("").trim_start_matches(':');
    !name.is_empty()
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
        && port.bytes().all(|b| b.is_ascii_digit())
}

/// The text of each `<script>` without a `src`.
fn inline_scripts(tags: &str) -> impl Iterator<Item = &str> {
    tags.split("<script").skip(1).filter_map(|script| {
        let (attributes, rest) = script.split_once('>')?;
        let (text, _) = rest.split_once("</script>")?;
        (!attributes.contains(" src=")).then_some(text)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::controllers::presenters::test_support::*;

    #[test]
    fn a_policy_names_the_host_it_can() {
        assert!(policy("campfire.test").starts_with("script-src campfire.test/assets/ 'sha256-"));
        assert!(
            policy("campfire.test:8443").ends_with("; object-src 'none'; base-uri 'self'; worker-src campfire.test:8443/service-worker.js")
        );
        for host in ["[::1]:3000", "a b", "a;b", "", "a:b", "a:1:2"] {
            assert!(policy(host).starts_with("script-src 'self' 'sha256-"), "{host}");
            assert!(policy(host).ends_with("worker-src 'self'"), "{host}");
        }
    }

    #[tokio::test]
    async fn pages_allow_exactly_the_inline_scripts_they_carry() {
        let Some(app) = TestApp::boot().await else { return };
        for page in [
            // The second one comes from the response cache.
            app.david().get(&format!("/rooms/{ALL_TALK}")).await,
            app.david().get(&format!("/rooms/{ALL_TALK}")).await,
            app.anonymous().get("/session/new").await,
        ] {
            assert_eq!(page.status, StatusCode::OK);
            let policy = page.header("content-security-policy").unwrap().to_string();
            let text = page.text();
            let scripts: Vec<_> = inline_scripts(&text).filter(|script| !script.contains("$clientMessageId$")).collect();
            assert_eq!(scripts.len(), 2);
            for script in scripts {
                assert!(policy.contains(&format!("'sha256-{}'", STANDARD.encode(Sha256::digest(script)))), "{policy}");
            }
            assert_eq!(policy.matches("sha256-").count(), 2);
        }
    }

    #[tokio::test]
    async fn a_page_a_before_action_answers_with_has_the_policy_too() {
        let Some(app) = TestApp::boot().await else { return };
        const OLD: &str =
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/60.0.0.0 Safari/537.36";
        let page = app.david().send(Req::new(axum::http::Method::GET, &format!("/rooms/{ALL_TALK}")).header("user-agent", OLD)).await;
        assert!(page.text().contains("Upgrade to a supported web browser"), "{}", page.text());
        assert!(page.header("content-security-policy").unwrap().starts_with("script-src campfire.test/assets/ "));
    }

    #[tokio::test]
    async fn pages_have_no_policy_when_its_turned_off() {
        let Some(app) = TestApp::boot().await else { return };
        let app = app.reboot(&[("DISABLE_CONTENT_SECURITY_POLICY", "true")]).await;
        let page = app.david().get(&format!("/rooms/{ALL_TALK}")).await;
        assert_eq!((page.status, page.header("content-security-policy")), (StatusCode::OK, None));
    }
}
