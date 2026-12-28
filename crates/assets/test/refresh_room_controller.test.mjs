import { test } from "node:test"
import assert from "node:assert/strict"
import { loadController } from "./support.mjs"

const settled = () => new Promise((resolve) => setTimeout(resolve))

// A room page loaded at 100, whose timers run when the test says so.
async function roomPage() {
  const page = { refreshes: [], events: [], timers: new Map(), reconnects: 0, shown: [] }
  const RefreshRoomController = loadController("refresh_room_controller.js", {
    get: (_url, { query }) => new Promise((resolve, reject) => page.refreshes.push({ ...query, answer: resolve, drop: reject })),
    cable: {
      subscribeTo: async (_channel, callbacks) => {
        Object.assign(page, callbacks)
        return { unsubscribe() {}, consumer: { connect() { page.reconnects++ } } }
      },
    },
    pageIsTurboPreview: () => false,
    setTimeout: (callback, delay) => { const id = Symbol(); page.timers.set(id, { callback, delay }); return id },
    clearTimeout: (id) => page.timers.delete(id),
    window: {},
  })
  page.controller = Object.assign(new RefreshRoomController(), {
    loadedAtValue: 100,
    urlValue: "/rooms/1/refresh",
    dispatch: (name) => page.events.push(name),
    messageTargets: page.shown,
  })
  page.receive = (messageUpdatedAt) => page.controller.messageTargetConnected({ dataset: { messageUpdatedAt } })
  page.run = (within) => {
    for (const [ id, { callback, delay } ] of page.timers) {
      if (delay <= within) {
        page.timers.delete(id)
        callback()
      }
    }
  }
  await page.controller.connect()
  return page
}

test("a refresh starts at the last message that came in while connected", async () => {
  const page = await roomPage()
  page.connected()
  page.refreshes[0].answer({ ok: true })
  await settled()
  page.receive(200)
  page.disconnected({ willAttemptReconnect: true })
  page.receive(300)
  page.connected()

  assert.deepEqual(page.refreshes.map(({ since }) => since), [ 100, 200 ])
})

test("a refresh that wasn't answered, or failed, is made again from where it started", async () => {
  const page = await roomPage()
  const reconnect = () => { page.disconnected({ willAttemptReconnect: true }); page.connected() }
  page.connected()
  page.receive(200)
  reconnect()
  page.refreshes[0].answer({ ok: true })
  page.refreshes[1].drop(new Error("offline"))
  await settled()
  reconnect()
  page.refreshes[2].answer({ ok: false })
  await settled()
  reconnect()
  page.refreshes[3].answer({ ok: true })
  await settled()
  reconnect()

  assert.deepEqual(page.refreshes.map(({ since }) => since), [ 100, 100, 100, 100, 200 ])
})

test("a dropped connection is tried again once, soon, unless the server said not to", async () => {
  const page = await roomPage()
  page.connected()
  page.disconnected({ willAttemptReconnect: true })
  page.disconnected({ willAttemptReconnect: true })
  page.run(999)
  assert.equal(page.reconnects, 0)
  page.run(2_000)
  assert.equal(page.reconnects, 1)

  page.disconnected({ willAttemptReconnect: false })
  page.run(2_000)
  assert.equal(page.reconnects, 1)
})

test("a room whose connection dropped twice stays online once it's back", async () => {
  const page = await roomPage()
  page.connected()
  page.disconnected({ willAttemptReconnect: true })
  page.disconnected({ willAttemptReconnect: true })
  page.connected()
  page.run(5_000)
  assert.deepEqual(page.events, [ "online", "online" ])
  assert.equal(page.reconnects, 0)
})

test("a room that was left doesn't take the next one offline", async () => {
  const page = await roomPage()
  page.controller.disconnect()
  page.run(5_000)
  assert.deepEqual(page.events, [])
})

test("a refresh is told which messages the page shows", async () => {
  const page = await roomPage()
  page.shown.push({ dataset: { messageId: "7" } }, { dataset: { messageId: "9" } })
  page.connected()
  assert.deepEqual(page.refreshes.map(({ shown }) => shown), [ "7,9" ])
})
