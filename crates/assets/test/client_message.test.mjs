import { test } from "node:test"
import assert from "node:assert/strict"
import { loadClass } from "./support.mjs"

test("a pending message shows what was typed as it is", () => {
  const ClientMessage = loadClass("models/client_message.js")
  const innerHTML = `<div id="message_$clientMessageId$">$constructor$ $body$</div>`
  for (const text of [ "costs $& or $' or $$", "$clientMessageId$", "$messageDatetime$" ]) {
    assert.equal(new ClientMessage({ innerHTML }).render("abc", text), `<div id="message_abc">$constructor$ ${text}</div>`)
  }
})
