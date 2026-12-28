import { test } from "node:test"
import assert from "node:assert/strict"
import { closeReferenceTransferForm, maskText, normalizeDocument } from "../normalize.ts"

const seedTime = Date.parse("2026-03-02T16:00:00Z")

test("transfer comparison permits only the explicit closing tag on its empty PUT form", () => {
  const before = '<main><form data-controller="auto-submit" action="/session/transfers/example" method="post"><input name="_method" value="put">'
  const after = '\n<footer id="footer"></footer></main>'
  const frozen = before + after
  const closed = before + "</form>" + after
  assert.equal(closeReferenceTransferForm(frozen), closed)
  assert.equal(closeReferenceTransferForm(closed), closed)
  assert.equal(normalizeDocument(frozen), normalizeDocument(closed))
  assert.notEqual(normalizeDocument(frozen), normalizeDocument(closed.replace('value="put"', 'value="patch"')))
  for (const other of [frozen.replace("/session/transfers/", "/join/"),
                       frozen.replace('data-controller="auto-submit"', 'data-controller="other"'),
                       frozen + before,
                       frozen.replace("\n<footer", "<button>Unexpected content</button>\n<footer")]) {
    assert.equal(closeReferenceTransferForm(other), other)
  }
})

test("decodes signed ids behind a URL path", () => {
  const url = "/rails/active_storage/blobs/redirect/eyJfcmFpbHMiOnsiZGF0YSI6NSwicHVyIjoiYmxvYl9pZCJ9fQ==--4ceb3a7460a929db324ca5fd0dffee9c8527bfad/moon.jpg"
  assert.equal(maskText(url, { seedTime }), "/rails/active_storage/blobs/redirect/«signed_id:blob_id:5»/moon.jpg")
})

test("decodes avatar tokens", () => {
  const token = "eyJfcmFpbHMiOnsiZGF0YSI6MTI3MzI2MTQxLCJwdXIiOiJ1c2VyL2F2YXRhciJ9fQ--0ac8233a4786ee6c413408416bb81e7107534db5702d351533dc2ecd3876e97f"
  assert.equal(maskText(`/users/${token}/avatar`, { seedTime }), "/users/«signed_id:user/avatar:127326141»/avatar")
})

test("decodes turbo signed stream names", () => {
  const name = "IloybGtPaTh2WTJGdGNHWnBjbVV2VW05dmJYTTZPa05zYjNObFpDODJOVFEyTXpJNE56WTptZXNzYWdlcyI=--02b7b2332eb7e12ec765aa332a46ce0a08a11c822d2ebd26710899f01d4392bd"
  assert.equal(maskText(name, { seedTime }), "«stream:Rooms::Closed#654632876:messages»")
})

test("a token for another record still differs", () => {
  const a = maskText("eyJfcmFpbHMiOnsiZGF0YSI6NSwicHVyIjoiYmxvYl9pZCJ9fQ==--4ceb3a7460a929db324ca5fd0dffee9c8527bfad", { seedTime })
  const b = maskText("eyJfcmFpbHMiOnsiZGF0YSI6NiwicHVyIjoiYmxvYl9pZCJ9fQ==--4ceb3a7460a929db324ca5fd0dffee9c8527bfad", { seedTime })
  assert.notEqual(a, b)
})

test("normalizes attributes, whitespace and timestamps, and drops csrf tags", () => {
  const html = `<!DOCTYPE html><html><head><meta name="csrf-token" content="abc"></head><body>
    <div  id="x"   class="b a" data-message-timestamp="1772463600000">  hello
      world </div><time datetime="2026-03-02T15:00:00Z"></time><pre>  keep\n me</pre></body></html>`
  assert.equal(normalizeDocument(html, { seedTime }), [
    "<!DOCTYPE html>",
    "<html>",
    "  <head>",
    "  </head>",
    "  <body>",
    `    <div class="b a" data-message-timestamp="«epochms-3600s»" id="x">`,
    "      hello world",
    "    </div>",
    `    <time datetime="«t-3600s»">`,
    "    </time>",
    "    <pre>",
    `      "  keep\\n me"`,
    "    </pre>",
    "  </body>",
    "</html>",
    "",
  ].join("\n"))
})

test("decodes consecutive tokens in one URL", () => {
  const url = "/rails/active_storage/representations/redirect/eyJfcmFpbHMiOnsiZGF0YSI6NSwicHVyIjoiYmxvYl9pZCJ9fQ==--4ceb3a7460a929db324ca5fd0dffee9c8527bfad/eyJfcmFpbHMiOnsiZGF0YSI6eyJmb3JtYXQiOiJqcGciLCJyZXNpemVfdG9fbGltaXQiOlsxMjAwLDgwMF19LCJwdXIiOiJ2YXJpYXRpb24ifX0=--28426ca1e33b0fea71b8b10b7f52a844de5886cf/moon.jpg"
  assert.equal(maskText(url, { seedTime }), `/rails/active_storage/representations/redirect/«signed_id:blob_id:5»/«signed_id:variation:{"format":"jpg","resize_to_limit":[1200,800]}»/moon.jpg`)
})

test("compares a message's copy link by its path", () => {
  const button = (attr: string) => `<button title="Copy link" data-controller="copy-to-clipboard" ${attr}></button>`
  const rails = normalizeDocument(button(`data-copy-to-clipboard-content-value="http://reference.test:3000/rooms/1/@2"`))
  const port = normalizeDocument(button(`data-copy-to-clipboard-url-value="/rooms/1/@2"`))
  assert.equal(rails, port)
  assert.match(port, /data-copy-to-clipboard-url-value="\/rooms\/1\/@2"/)
  const invite = normalizeDocument(`<button title="Copy" data-copy-to-clipboard-content-value="http://a.test/join/x"></button>`)
  assert.match(invite, /content-value="http:\/\/a.test\/join\/x"/)
})

test("compares message elements by the message's record id", () => {
  const message = (name: string, extra = "") => `<div id="message_${name}" data-message-id="42"${extra}>
    <turbo-frame id="edit_message_${name}"><a data-turbo-frame="boosting_message_${name}">Boost</a></turbo-frame></div>`
  const rails = message("0a1b-uuid")
  const rust = message("42", ' data-client-message-id="0a1b-uuid"')
  assert.equal(normalizeDocument(rails), normalizeDocument(rust))
  assert.notEqual(normalizeDocument(rails), normalizeDocument(rust.replace("edit_message_42", "edit_message_43")))

  const remove = (target: string) => `<turbo-stream action="remove" target="${target}"></turbo-stream>`
  assert.equal(normalizeDocument(remove("message_0a1b-uuid")), normalizeDocument(remove("message_42")))
  assert.notEqual(normalizeDocument(remove("messages_rooms_open_1")), normalizeDocument(remove("messages_rooms_open_2")))
})

test("leaves out the scripts the reference doesn't have", () => {
  const page = (pin = "", preload = "", element = "") => `<head><script type="importmap">{"imports":{"application":"/a.js"${pin}}}</script>${preload}</head><body><p>Hi</p>${element}</body>`
  const path = "/assets/controllers/push_subscription_sync_controller-0123abcd.js"
  assert.equal(normalizeDocument(page()), normalizeDocument(page(
    `,"controllers/room_notifications_controller":"/assets/controllers/room_notifications_controller-0123abcd.js"`,
    `<link rel="modulepreload" href="/assets/controllers/room_notifications_controller-0123abcd.js">`)))
  assert.equal(normalizeDocument(page()), normalizeDocument(page(
    `,"controllers/push_subscription_sync_controller":"${path}"`,
    `<link rel="modulepreload" href="${path}">`,
    `<div hidden data-controller="push-subscription-sync" data-push-subscription-sync-session-value="1"></div>`)))
})

test("custom styles match in the page or in a stylesheet", () => {
  const page = (styles: string) => normalizeDocument(`<head>${styles}</head><body></body>`)
  const inline = page(`<style data-turbo-track="reload">body { color: red }</style>`)
  assert.equal(inline, page(`<link rel="stylesheet" href="/account/custom_styles?v=1" data-turbo-track="reload" />`))
  assert.notEqual(inline, page(""))
  assert.notEqual(inline, page(`<link rel="stylesheet" href="/assets/base.css" data-turbo-track="reload" />`))
})

test("a sidebar that closes the notifications of a read room is the same as one that doesn't", () => {
  const sidebar = (controllers: string, actions: string) =>
    `<turbo-frame data-controller="rooms-list read-rooms ${controllers}turbo-frame" data-action="read-rooms:read->rooms-list#read ${actions}turbo:frame-load->rooms-list#loaded"></turbo-frame>`
  const close = "presence:present@window->room-notifications#close read-rooms:read->room-notifications#close "
  assert.equal(normalizeDocument(sidebar("", "")), normalizeDocument(sidebar("room-notifications ", close)))
  assert.notEqual(normalizeDocument(sidebar("", "")), normalizeDocument(sidebar("other ", close)))
})

test("leaves out the notice for browsers that can't reach a push service", () => {
  const notices = (name = "", id = "", more = "") =>
    `<span><dialog data-notifications-target="notAllowedNotice"${name}><h1${id}>Notifications aren’t allowed</h1></dialog>${more}</span>`
  const title = "notifications_not_allowed_title_rooms_open_1"
  const notice = `<dialog data-notifications-target="noPushServiceNotice"><h1>This browser can’t get notifications</h1></dialog>`
  assert.equal(normalizeDocument(notices()), normalizeDocument(notices(` aria-labelledby="${title}"`, ` id="${title}"`, notice)))
  assert.notEqual(normalizeDocument(notices()), normalizeDocument(notices("", "", "<dialog></dialog>")))
})

test("the inline boost link and the administrator's address are the same as the reference's", () => {
  const same = (reference: string, ours: string) => assert.equal(normalizeDocument(reference), normalizeDocument(ours))
  same(`<a class="btn" action="soft-keyboard#open">+</a>`, `<a class="btn" data-action="soft-keyboard#open">+</a>`)
  same(`<a href="mailto:&quot;Ann&quot; &lt;ann@example.com&gt;">Ann</a>`, `<a href="mailto:ann@example.com">Ann</a>`)
  same(`<div><img src="/a.svg"></span></div>`, `<div><img src="/a.svg"></div>`)
})

test("the roles and names for screen readers are the same as the reference without them", () => {
  const same = (reference: string, ours: string) => assert.equal(normalizeDocument(reference), normalizeDocument(ours))
  same(`<turbo-frame id="account_users"><li>Ann</li></turbo-frame>`,
    `<turbo-frame id="account_users" role="presentation"><li role="listitem">Ann</li></turbo-frame>`)
  same(`<div data-filter-target="list"></div>`, `<div data-filter-target="list" role="presentation"></div>`)
  same(`<lexxy-editor aria-multiline="true"></lexxy-editor>`, `<lexxy-editor></lexxy-editor>`)
  same(`<input id="rooms_direct_user_ids_input"><span class="center">Type names to ping someone…</span>`,
    `<input id="ping_people"><label class="center" for="ping_people">Type names to ping someone…</label>`)
  assert.notEqual(normalizeDocument(`<div></div>`), normalizeDocument(`<div role="presentation"></div>`))
})
