//! What the pages have changed since the reference, as current Rails has (README, Known
//! differences), so its recorded pages can be compared with ours.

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
];

pub fn with_page_differences(html: String) -> String {
    PAGE_DIFFERENCES.iter().fold(html, |html, (reference, ours)| html.replace(reference, ours))
}
