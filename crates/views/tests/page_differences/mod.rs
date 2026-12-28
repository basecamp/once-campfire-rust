//! What the pages have changed since the reference, as current Rails has (README, Known
//! differences), so its recorded pages can be compared with ours.
#![allow(dead_code)]

/// Parts of a tag, in the reference and here.
const PAGE_DIFFERENCES: &[(&str, &str)] = &[
    // The composer sends each message itself
    (
        "typing-notifications#stop paste->composer#pasteFiles turbo:submit-end->composer#submitEnd ",
        "composer:submit->typing-notifications#stop paste->composer#pasteFiles ",
    ),
    // Reading a room closes its notifications
    ("rooms-list read-rooms turbo-frame", "rooms-list read-rooms room-notifications turbo-frame"),
    (
        "read-rooms:read->rooms-list#read turbo:frame-load",
        "read-rooms:read->rooms-list#read presence:present@window->room-notifications#close read-rooms:read->room-notifications#close turbo:frame-load",
    ),
    // The inline boost link opens the keyboard
    (r#" action="soft-keyboard#open""#, r#" data-action="soft-keyboard#open""#),
    // The administrator's address, without their name
    ("mailto:&quot;David&quot; &lt;david@37signals.com&gt;", "mailto:david@37signals.com"),
    // Two unmatched closing tags in the flash
    (r#" width="24" height="24" /></span>"#, r#" width="24" height="24" />"#),
    // The editor's own text box is the multiline one
    (r#" aria-multiline="true""#, ""),
    // People are list items whatever is between them and their list
    (r#"<turbo-frame id="account_users">"#, r#"<turbo-frame id="account_users" role="presentation">"#),
    (r#"data-filter-target="list" contents"#, r#"data-filter-target="list" role="presentation" contents"#),
    (r#"<li class="flex align-center gap margin-none ">"#, r#"<li class="flex align-center gap margin-none " role="listitem">"#),
    (
        r#"<li class="flex align-center gap margin-none banned">"#,
        r#"<li class="flex align-center gap margin-none banned" role="listitem">"#,
    ),
    // The ping field's hint is its label
    (r#" id="rooms_direct_user_ids_input""#, r#" id="ping_people""#),
];

const PING_HINT: &str = r#"<span class="txt-small translucent pad-inline-half center">"#;
const PING_LABEL: &str = r#"<label class="txt-small translucent pad-inline-half center" for="ping_people">"#;

pub fn with_page_differences(html: String) -> String {
    PAGE_DIFFERENCES.iter().fold(html, |html, (reference, ours)| html.replace(reference, ours))
}

/// The same for a page's tokens, which also has the ones that take more than a replacement.
pub fn tokens_with_page_differences(tokens: Vec<String>) -> Vec<String> {
    let mut in_ping_hint = false;
    let mut out = Vec::with_capacity(tokens.len());
    for token in tokens.into_iter().map(with_page_differences) {
        in_ping_hint |= token == PING_HINT;
        out.push(match token.as_str() {
            PING_HINT => PING_LABEL.to_string(),
            "</span>" if std::mem::take(&mut in_ping_hint) => "</label>".to_string(),
            _ if token.starts_with(r#"<li class="flex align-center gap margin-none" data-value="#) => {
                token.replace(r#"">"#, r#"" role="listitem">"#)
            }
            _ => token,
        });
    }
    out
}
