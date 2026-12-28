# Frontend overrides

Files in `overrides/` shadow the reference app's assets of the same logical path (the path under
`app/javascript`, `app/assets/*` or a vendored gem's asset directory), so the Rust app can change its
frontend without editing the `reference/` submodule. `build.rs` puts that directory first on the load
path. A new file under `controllers/` and the like is pinned in the import map with the rest of its
directory.

| File | Differs from the reference by |
|---|---|
| `models/file_uploader.js` | No `X-CSRF-Token` header: pages carry no CSRF token (forgery protection is by `Sec-Fetch-Site`). Anything but a successful stream answer means the file wasn't posted |
| `controllers/copy_to_clipboard_controller.js` | A `url` value: a path, copied as an absolute URL against the page, so the cached message markup that carries it doesn't depend on the request's host |
| `lib/autocomplete/base_autocomplete_handler.js` | Asks for JSON (`Accept: application/json`). The reference passes `{ as: "json" }`, a `@rails/request.js` option, to plain `fetch`, gets HTML and never shows the new-ping suggestions |
| `install-edge.svg` | New: a copy of `external/install-edge.svg` where `pwa/_install_instructions` looks for it. Rails can't find it, so Edge gets a 500 on profile and room pages |
| `controllers/reply_controller.js` | A mention in the quoted message is replaced by a text node, as in the current Rails app |
| `controllers/messages_controller.js` | A posted message takes the place of the pending one the composer showed by the client message id they share, since message element ids come from the record's id. The messages a refresh brings each go in their place, and when it couldn't bring them all the list pages on from there, holding back the newest that arrive live until it has caught up. Messages sent while the last page loads wait for it, and are sent even if it can't be loaded |
| `controllers/notifications_controller.js` | Only a refused endpoint (422) unsubscribes the browser, not any failed response. Subscribes once the service worker is active, and a browser that can't reach a push service gets a notice that says so |
| `controllers/push_subscription_sync_controller.js` | New, in the layout: posts the browser's push subscription again once per session, since changing the password removes the account's subscriptions |
| `controllers/composer_controller.js` | Posts each message with its own request, after the one before, instead of submitting the form, which cancels the one before. The editor is cleared at once, ready for the next message, and messages keep their order while the list catches up. A message or file that fails is marked failed and the rest are still sent, also after leaving the room |
| `controllers/filter_controller.js` | Quotes and escapes the typed text in the selector, so names with spaces and punctuation are found |
| `models/client_message.js` | Fills the pending message's template in one pass, so typed text that looks like a placeholder or a replacement pattern shows as it is |
| `controllers/presence_controller.js` | Counts as present on every subscription, as the server does, and a hidden room is reported absent again after a reconnect |
| `controllers/refresh_room_controller.js` | The next refresh starts at the last message that arrived while connected, or where the last one did if that failed. Tries once to reconnect one to two seconds after the connection drops, before Action Cable does, and one drop after another leaves a single timer to go offline, which leaving the room stops. Sends the ids of the messages the page shows, so the refresh removes those deleted meanwhile |
| `models/message_paginator.js` | A page of messages takes the place of the ones in it that the list already shows, unless one is being edited. If the last page can't be loaded, the list still counts as behind |
| `controllers/rooms_list_controller.js` | Waits for the sidebar to finish loading before reloading it on a new cable connection, and keeps a ping being started in place when it's refreshed. An unread notice from before the room's last read, in any tab, moves the room but doesn't mark it unread, and a read from before its last unread notice leaves the mark |
| `controllers/read_rooms_controller.js` | Passes on when the room was read |
| `controllers/room_notifications_controller.js` | Not in the reference: closes a room's notifications once it's read, here or in another tab, except those for messages posted since |
| `actiontext.css` | The composer and the message editor scroll past 15 lines |
| `base.css` | A room hidden from the sidebar is faded less, so it can be read |
| `inputs.css` | A file input's own text never shows |
| `messages.css` | The menu of a message being edited shows above the messages after it. A failed message is faded less, and its time only once |
