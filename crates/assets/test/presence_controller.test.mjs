import { test } from "node:test"
import assert from "node:assert/strict"
import { loadController } from "./support.mjs"

const settled = () => new Promise((resolve) => setTimeout(resolve))

test("a hidden room is reported absent again once its connection is back", async () => {
  const sent = []
  const document = { visibilityState: "visible" }
  let callbacks
  const PresenceController = loadController("presence_controller.js", {
    cable: { subscribeTo: async (_channel, mixin) => { callbacks = mixin; return { send: ({ action }) => sent.push(action), unsubscribe() {} } } },
    delay: async () => {},
    nextFrame: async () => {},
    document,
    Current: { room: { id: 1 } },
    setInterval: () => 1,
    clearInterval() {},
  })
  const controller = new PresenceController()
  controller.dispatch = () => {}
  await controller.connect()
  callbacks.connected()
  await settled()
  assert.deepEqual(sent, [])

  document.visibilityState = "hidden"
  controller.visibilityChanged()
  await settled()
  assert.deepEqual(sent, [ "absent" ])

  callbacks.disconnected()
  callbacks.connected()
  await settled()
  assert.deepEqual(sent, [ "absent", "absent" ])

  callbacks.disconnected()
  document.visibilityState = "visible"
  callbacks.connected()
  controller.visibilityChanged()
  await settled()
  assert.deepEqual(sent, [ "absent", "absent" ], "the subscription already counts as present")
})
