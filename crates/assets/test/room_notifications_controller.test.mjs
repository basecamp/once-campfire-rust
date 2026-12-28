import { test } from "node:test"
import assert from "node:assert/strict"
import { loadController } from "./support.mjs"

function shownNotifications(...data) {
  const notifications = data.map((data) => ({ data, open: true, close() { this.open = false } }))
  const RoomNotificationsController = loadController("room_notifications_controller.js", {
    navigator: { serviceWorker: { getRegistration: async () => ({ getNotifications: async () => notifications }) } },
    window: { Notification: class {}, location: { origin: "http://campfire.test" } },
  })
  const close = (detail) => new RoomNotificationsController().close({ detail })
  return { close, open: () => notifications.map(({ open }) => open) }
}

test("opening a room closes its notifications", async () => {
  const { close, open } = shownNotifications({ room_id: 1, at: 10 }, { room_id: 2, at: 10 }, { room_id: 1, at: 20 })
  await close({ roomId: 1 })
  assert.deepEqual(open(), [ false, true, false ])
})

test("reading a room elsewhere keeps the notifications of messages posted since", async () => {
  const { close, open } = shownNotifications({ room_id: 1, at: 10.5 }, { room_id: 1, at: 10.75 })
  await close({ roomId: 1, at: 10.6 })
  assert.deepEqual(open(), [ false, true ])
})

test("a browser without notifications has none to close", async () => {
  const RoomNotificationsController = loadController("room_notifications_controller.js", { navigator: {}, window: {} })
  await new RoomNotificationsController().close({ detail: { roomId: 1 } })
})
