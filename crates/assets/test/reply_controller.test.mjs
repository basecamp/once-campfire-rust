import { test } from "node:test"
import assert from "node:assert/strict"
import { loadController } from "./support.mjs"

const escape = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

// A message body holding one mention, with the two ways of replacing it: `replaceWith` takes text,
// `outerHTML` takes HTML.
function bodyWithMention(text) {
  let mentionHTML = `<span class="mention">${escape(text)}</span>`
  const mention = {
    textContent: text,
    replaceWith(replacement) { mentionHTML = escape(replacement) },
    set outerHTML(html) { mentionHTML = html },
  }
  return {
    textContent: `${text} says hi`,
    cloneNode() { return this },
    querySelector: () => null,
    querySelectorAll: (selector) => selector === ".mention" ? [ mention ] : [],
    get innerHTML() { return `${mentionHTML} says hi` },
  }
}

test("replying quotes a mention's text as text", () => {
  const ReplyController = loadController("reply_controller.js")
  const controller = new ReplyController()
  let quoted
  Object.assign(controller, {
    bodyTarget: { querySelector: () => bodyWithMention(" <em>Kevin</em> ") },
    authorTarget: { innerHTML: "JZ" },
    linkTarget: { href: "http://campfire.test/rooms/1/@2" },
    composerOutlet: { replaceMessageContent(content) { quoted = content } },
  })

  controller.reply()

  assert.equal(quoted, `<blockquote>&lt;em&gt;Kevin&lt;/em&gt; says hi</blockquote><cite>JZ <a href="http://campfire.test/rooms/1/@2">#</a></cite><p><br></p>`)
})
