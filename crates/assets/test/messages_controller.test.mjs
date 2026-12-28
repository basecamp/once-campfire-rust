import { test } from "node:test"
import assert from "node:assert/strict"
import { loadController } from "./support.mjs"

const imports = {
  ClientMessage: class { render(id) { return id } },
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

// A message in a list, or in a stream's template, where moving one takes it from where it was.
class Message {
  constructor(id, sortValue = id) { Object.assign(this, { id: `message_${id}`, dataset: { sortValue: `${sortValue}` } }) }
  get previousElementSibling() { return this.parentElement.children[this.parentElement.children.indexOf(this) - 1] ?? null }
  querySelector() { return null }
  remove() { this.parentElement?.children.splice(this.parentElement.children.indexOf(this), 1); this.parentElement = null }
  before(message) { message.remove(); this.parentElement.insert(message, this.parentElement.children.indexOf(this)) }
}

class List {
  children = []
  constructor(...messages) { messages.forEach((message) => this.append(message)) }
  insert(message, index) { message.parentElement = this; this.children.splice(index, 0, message) }
  append(message) { message.remove(); this.insert(message, this.children.length) }
  querySelectorAll() { return [ ...this.children ] }
  getElementById(id) { return this.children.find((message) => message.id === id) ?? null }
  get ids() { return this.children.map(({ id }) => Number(id.slice("message_".length))) }
}

// A room's page whose list is at its end, or catching up, and what its streams do to it.
function room(...ids) {
  const list = Object.assign(new List(...ids.map((id) => new Message(id))), { id: "messages" })
  const page = { list, latest: { hidden: true } }
  globalThis.document = list
  const MessagesController = loadController("messages_controller.js", {
    ...imports,
    MessagePaginator: class {
      upToDate = true
      constructor(_list, _url, _formatter, allContentViewed) { Object.assign(page, { paginator: this, allContentViewed }) }
      monitor() {}
      trimExcessMessages() {}
      async resetToLastPage() { this.upToDate = true }
    },
    ScrollManager: class { async autoscroll(_force, render) { await render?.(); return true } },
    location: { pathname: "/rooms/1" },
  })
  page.controller = Object.assign(new MessagesController(), { messagesTarget: list, latestTarget: page.latest, templateTarget: {} })
  page.controller.connect()
  page.stream = async (action, target, ids = [], attributes = []) => {
    const newStream = {
      action,
      templateContent: new List(...ids.map((id) => new Message(id))),
      getAttribute: () => target,
      hasAttribute: (name) => attributes.includes(name),
    }
    // As Turbo appends: what's there already moves to the end.
    const detail = {
      newStream,
      render(stream) {
        for (const message of stream.templateContent.querySelectorAll()) {
          list.getElementById(message.id)?.remove()
          list.append(message)
        }
      },
    }
    await page.controller.beforeStreamRender({ detail })
    await detail.render(newStream)
  }
  return page
}

test("the messages a refresh brings go before one that arrived live meanwhile", async () => {
  const page = room(1, 2, 6)
  await page.stream("append", "messages", [ 3, 4, 5 ])
  assert.deepEqual(page.list.ids, [ 1, 2, 3, 4, 5, 6 ])
})

test("a list that's catching up holds the messages that arrive until it has", async () => {
  const page = room(1, 2)
  await page.stream("append", "messages", [ 3, 4 ], [ "incomplete" ])
  assert.deepEqual([ page.list.ids, page.paginator.upToDate, page.latest.hidden ], [ [ 1, 2, 3, 4 ], false, false ])

  await page.stream("append", "messages", [ 9 ])
  await page.stream("append", "messages", [ 8 ])
  await page.stream("append", "messages", [ 7 ])
  await page.stream("append", "messages", [ 5 ])
  await page.stream("remove", "message_8")
  assert.deepEqual(page.list.ids, [ 1, 2, 3, 4 ])

  // The pages it missed
  for (const id of [ 5, 6 ]) page.list.append(new Message(id))
  page.paginator.upToDate = true
  page.allContentViewed()
  assert.deepEqual([ page.list.ids, page.latest.hidden ], [ [ 1, 2, 3, 4, 5, 6, 7, 9 ], true ])
})

test("going to the latest message brings the ones held", async () => {
  const page = room(1, 2)
  await page.stream("append", "messages", [ 3 ], [ "incomplete" ])
  await page.stream("append", "messages", [ 9 ])
  assert.deepEqual(page.list.ids, [ 1, 2, 3 ])
  await page.controller.returnToLatest()
  assert.deepEqual(page.list.ids, [ 1, 2, 3, 9 ])
})

test("only the newest of the messages that arrive are held", async () => {
  const page = room(1)
  await page.stream("append", "messages", [ 2 ], [ "incomplete" ])
  for (let id = 3; id <= 402; id++) await page.stream("append", "messages", [ id ])
  await page.controller.returnToLatest()
  assert.equal(page.list.ids.length, 2 + 300)
  assert.equal(page.list.ids.at(-1), 402)
})

test("messages sent while the last page loads are shown after it, in order", async () => {
  const page = room(1, 2)
  await page.stream("append", "messages", [ 3 ], [ "incomplete" ])
  const events = []
  page.list.insertAdjacentHTML = (_position, id) => events.push(id)
  let load
  page.paginator.resetToLastPage = async () => { page.paginator.upToDate = true; await new Promise((resolve) => load = resolve); events.push("loaded") }

  const shown = [ page.controller.insertPendingMessage("a", "text"), page.controller.insertPendingMessage("b", "text") ]
  await new Promise((resolve) => setTimeout(resolve))
  load()
  await Promise.all(shown)
  assert.deepEqual(events, [ "loaded", "a", "b" ])

  page.paginator.upToDate = false
  page.paginator.resetToLastPage = async () => { throw new Error("offline") }
  await page.controller.insertPendingMessage("c", "text")
  assert.deepEqual(events.at(-1), "c")
})

test("a message that arrives while the last page loads is shown after it", async () => {
  const page = room(1, 2)
  await page.stream("append", "messages", [ 3 ], [ "incomplete" ])
  let load
  page.paginator.resetToLastPage = async () => {
    page.paginator.upToDate = true
    await new Promise((resolve) => load = resolve)
    page.list.children = []
    for (const id of [ 8, 9 ]) page.list.append(new Message(id))
  }
  const returned = page.controller.returnToLatest()
  await page.stream("append", "messages", [ 10 ])
  page.allContentViewed()
  load()
  await returned
  assert.deepEqual([ page.list.ids, page.latest.hidden ], [ [ 8, 9, 10 ], true ])
})

test("the way to the latest message stays when it can't be loaded", async () => {
  const page = room(1, 2)
  await page.stream("append", "messages", [ 3 ], [ "incomplete" ])
  page.paginator.resetToLastPage = async () => { throw new Error("500") }
  await page.controller.returnToLatest()
  assert.equal(page.latest.hidden, false)
})
