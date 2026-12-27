import { test } from "node:test"
import assert from "node:assert/strict"
import { loadController } from "./support.mjs"

const nextTick = () => new Promise((resolve) => setTimeout(resolve))

// A browser that allows notifications and holds a push subscription.
function browser({ response }) {
  const subscription = {
    unsubscribed: false,
    unsubscribe() { this.unsubscribed = true },
    toJSON: () => ({ endpoint: "https://push.example/1", keys: { p256dh: "key", auth: "auth" } }),
  }
  const pushManager = { getSubscription: async () => subscription, subscribe: async () => subscription }
  const globals = {
    window: { Notification: {}, location: { origin: "http://campfire.test" }, matchMedia: () => ({ matches: false }), atob },
    navigator: { serviceWorker: { getRegistration: async () => ({ pushManager }) } },
    Notification: { permission: "granted" },
    document: { querySelector: () => ({ content: "AAAA" }) },
  }
  const NotificationsController = loadController("notifications_controller.js", {
    ...globals,
    post: async () => response,
    pageIsTurboPreview: () => false,
    onNextEventLoopTick() {},
    getCookie: () => true,
    setCookie() {},
  })
  const open = () => {
    const controller = new NotificationsController()
    const bellTarget = { classList: { add() {}, remove() {} }, querySelectorAll: () => [] }
    return Object.assign(controller, { subscriptionsUrlValue: "/subscriptions", bellTarget, dispatch() {} })
  }
  return { subscription, open }
}

test("only a refused endpoint unsubscribes the browser", async () => {
  for (const [ response, unsubscribed ] of [ [ { unprocessableEntity: true }, true ], [ { unauthorized: true }, false ] ]) {
    const { subscription, open } = browser({ response })
    await open().attemptToSubscribe()
    await nextTick()
    assert.equal(subscription.unsubscribed, unsubscribed)
  }
})
