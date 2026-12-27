import { test } from "node:test"
import assert from "node:assert/strict"
import { loadController } from "./support.mjs"

const imports = {
  ClientMessage: class {},
  MessagePaginator: class {},
  MessageFormatter: class { format() {} },
  ThreadStyle: {},
  ScrollManager: class {},
  nextEventLoopTick() {}, nextFrame() {},
}

function element(dataset) {
  return { dataset, removed: false, remove() { this.removed = true } }
}

// The page's messages. Selectors here are the controller's: attributes that all have to match.
function messageList(...elements) {
  return {
    querySelectorAll(selector) {
      const conditions = [ ...selector.matchAll(/\[data-([a-z-]+)(?:="((?:\\.|[^"\\])*)")?\]/g) ].map(([ , name, value ]) => [
        name.replace(/-(.)/g, (_, letter) => letter.toUpperCase()), value?.replace(/\\(.)/g, "$1"),
      ])
      assert.ok(conditions.length, selector)
      return elements.filter(({ dataset }) =>
        conditions.every(([ name, value ]) => name in dataset && (value === undefined || dataset[name] === value)))
    },
  }
}

function connect(target, ...others) {
  globalThis.Current = { user: { id: 1 } }
  globalThis.CSS = { escape: (text) => text.replace(/[^\w-]/g, "\\$&") }
  const MessagesController = loadController("messages_controller.js", imports)
  const controller = new MessagesController()
  controller.messagesTarget = messageList(...others, target)
  controller.initialize()
  controller.messageTargetConnected(target)
}

test("a posted message replaces the pending one it was sent as", () => {
  const pending = element({ pendingMessage: "true", clientMessageId: 'a"b' })
  const otherPending = element({ pendingMessage: "true", clientMessageId: "other" })
  const posted = element({ messageId: "2", clientMessageId: 'a"b' })
  connect(posted, pending, otherPending)

  assert.deepEqual([ pending.removed, otherPending.removed, posted.removed ], [ true, false, false ])
})

test("a posted message leaves other posted messages with its client message id in place", () => {
  const first = element({ messageId: "1", clientMessageId: "same" })
  const second = element({ messageId: "2", clientMessageId: "same" })
  connect(second, first)

  assert.deepEqual([ first.removed, second.removed ], [ false, false ])
})
