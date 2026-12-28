import { test } from "node:test"
import assert from "node:assert/strict"
import { loadClass } from "./support.mjs"

const settled = () => new Promise((resolve) => setTimeout(resolve))

// A message in the page's list or in a fetched page, which leaves where it was when it's removed.
function message(id, text, { editing = false } = {}) {
  return {
    id: `message_${id}`, text, dataset: { messageId: `${id}` },
    querySelector: (selector) => editing && selector === ".message__body-content--editing" ? {} : null,
    remove() { this.list.splice(this.list.indexOf(this), 1) },
  }
}

function list(...messages) {
  messages.forEach((message) => message.list = messages)
  return {
    children: messages,
    get firstElementChild() { return messages[0] },
    get lastElementChild() { return messages.at(-1) },
    querySelector: (selector) => messages.find(({ id }) => selector === `#${id}`) ?? null,
    querySelectorAll: () => [ ...messages ],
  }
}

test("a page puts the messages the list already shows in order, unless one is being edited", async () => {
  const container = list(message(1, "first"), message(4, "live"), message(5, "live", { editing: true }), message(1000, "end"))
  const page = list(message(2, "page"), message(4, "page"), message(5, "page"))
  let showed
  const MessagePaginator = loadClass("models/message_paginator.js", {
    get: async () => ({ statusCode: 200, html: "" }),
    parseHTMLFragment: () => page,
    keepScroll: (_container, _top, fn) => fn(),
    insertHTMLFragment: (page) => container.children.push(...page.children),
    trimChildren() {},
    ThreadStyle: {},
    CSS: { escape: (text) => text },
    MutationObserver: class { observe() {} },
    IntersectionObserver: class { constructor(callback) { showed = callback } observe() {} disconnect() {} },
  })
  const paginator = new MessagePaginator(container, "http://campfire.test/rooms/1/messages", { format() {} }, () => {})
  paginator.upToDate = false
  paginator.monitor()
  showed([ { target: container.lastElementChild, isIntersecting: true } ])
  await settled()

  assert.deepEqual(container.children.map(({ id, text }) => `${id} ${text}`), [
    "message_1 first", "message_5 live", "message_1000 end", "message_2 page", "message_4 page",
  ])
})

test("the list is at its end only once the last page is loaded", async () => {
  const outcomes = []
  for (const answer of [ { statusCode: 200, html: "" }, { statusCode: 204 }, { statusCode: 500 }, null ]) {
    let shown = "old"
    const MessagePaginator = loadClass("models/message_paginator.js", {
      get: async () => { if (answer) return answer; throw new Error("offline") },
      parseHTMLFragment: () => list(message(9, "page")),
      ThreadStyle: {},
      MutationObserver: class { observe() {} },
      IntersectionObserver: class {},
    })
    const container = { replaceChildren: (page) => shown = page ? "page" : "empty" }
    const paginator = new MessagePaginator(container, "http://campfire.test/rooms/1/messages", { format() {} }, () => {})
    paginator.upToDate = false
    const loaded = await paginator.resetToLastPage().then(() => true, () => false)
    outcomes.push([ loaded, paginator.upToDate, shown ])
  }
  assert.deepEqual(outcomes, [ [ true, true, "page" ], [ true, true, "empty" ], [ false, false, "old" ], [ false, false, "old" ] ])
})
