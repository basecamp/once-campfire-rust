import { test } from "node:test"
import assert from "node:assert/strict"
import { loadController } from "./support.mjs"

test("posts the browser's push subscription until it gets through, once per session", async () => {
  const subscription = { toJSON: () => ({ endpoint: "https://push.example/1", keys: { p256dh: "key", auth: "auth" } }) }
  const registration = { pushManager: { getSubscription: async () => subscription } }
  const stored = new Map()
  const posts = []
  const responses = [ {}, { ok: true }, { unprocessableEntity: true } ]
  const SyncController = loadController("push_subscription_sync_controller.js", {
    window: { Notification: {}, location: { origin: "http://campfire.test" } },
    navigator: { serviceWorker: { getRegistration: async () => registration } },
    Notification: { permission: "granted" },
    localStorage: { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) },
    post: async (url, { body }) => { posts.push([ url, JSON.parse(body) ]); return responses.shift() },
  })
  const counts = []
  for (const session of [ "first", "first", "first", "second", "second" ]) {
    await Object.assign(new SyncController(), { urlValue: "/subscriptions", sessionValue: session }).connect()
    counts.push(posts.length)
  }

  assert.deepEqual(counts, [ 1, 2, 2, 3, 3 ])
  const payload = { push_subscription: { endpoint: "https://push.example/1", p256dh_key: "key", auth_key: "auth" } }
  assert.deepEqual(posts[0], [ "/subscriptions", payload ])
})
