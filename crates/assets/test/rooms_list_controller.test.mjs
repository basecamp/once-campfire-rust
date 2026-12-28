import { test } from "node:test"
import assert from "node:assert/strict"
import { loadController } from "./support.mjs"

function roomElement(roomId) {
  const classes = new Set()
  return {
    dataset: { roomId },
    classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) },
    get unread() { return classes.has("unread") },
  }
}

test("an unread notice older than the room's last read doesn't mark it", async () => {
  let received
  const reordered = []
  const RoomsListController = loadController("rooms_list_controller.js", {
    cable: { subscribeTo: async (_channel, callbacks) => { received = callbacks.received; return {} } },
    ignoringBriefDisconnects() {},
    Current: { room: { id: 1 } },
  })
  const room = roomElement("2")
  const controller = Object.assign(new RoomsListController(), {
    element: { addEventListener() {} },
    roomTargets: [ room ],
    unreadClass: "unread",
    dispatch: (name) => reordered.push(name),
  })
  await controller.connect()

  received({ roomId: 2, at: 100.5 })
  assert.equal(room.unread, true)

  // Read in another tab, and in one that's a little behind
  controller.read({ detail: { roomId: 2, at: 200.25 } })
  controller.read({ detail: { roomId: 2, at: 150 } })
  received({ roomId: 2, at: 200.2 })
  assert.equal(room.unread, false)
  assert.equal(reordered.at(-1), "unread", "it still moves the room")

  received({ roomId: 2, at: 200.3 })
  assert.equal(room.unread, true)
})

test("a read older than the room's last unread message leaves its mark", async () => {
  let received
  const RoomsListController = loadController("rooms_list_controller.js", {
    cable: { subscribeTo: async (_channel, callbacks) => { received = callbacks.received; return {} } },
    ignoringBriefDisconnects() {},
    Current: { room: { id: 1 } },
  })
  const room = roomElement("2")
  const controller = Object.assign(new RoomsListController(), {
    element: { addEventListener() {} },
    roomTargets: [ room ],
    unreadClass: "unread",
    dispatch() {},
  })
  await controller.connect()

  received({ roomId: 2, at: 200 })
  controller.read({ detail: { roomId: 2, at: 175 } })
  assert.equal(room.unread, true)
  controller.read({ detail: { roomId: 2, at: 200 } })
  assert.equal(room.unread, false)

  received({ roomId: 2, at: 300 })
  controller.read({ detail: { roomId: 2 } })
  assert.equal(room.unread, false, "opened here")
})

test("a read in another tab says when it was", async () => {
  let received
  const events = []
  const ReadRoomsController = loadController("read_rooms_controller.js", {
    cable: { subscribeTo: async (_channel, callbacks) => { received = callbacks.received; return {} } },
    ignoringBriefDisconnects() {},
  })
  const controller = Object.assign(new ReadRoomsController(), { element: {}, dispatch: (name, { detail }) => events.push([ name, detail ]) })
  await controller.connect()
  received({ room_id: 2, at: 200.25 })
  assert.deepEqual(events, [ [ "read", { roomId: 2, at: 200.25 } ] ])
})
