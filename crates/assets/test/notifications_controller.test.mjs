import { test } from "node:test"
import assert from "node:assert/strict"
import { loadController } from "./support.mjs"

const nextTick = () => new Promise((resolve) => setTimeout(resolve))

// A browser that allows notifications and holds a push subscription.
function browser({ response, brave, subscribe }) {
  const subscription = {
    unsubscribed: false,
    unsubscribe() { this.unsubscribed = true },
    toJSON: () => ({ endpoint: "https://push.example/1", keys: { p256dh: "key", auth: "auth" } }),
  }
  const pushManager = { getSubscription: async () => subscription, subscribe: subscribe ?? (async () => subscription) }
  const globals = {
    window: { Notification: {}, location: { origin: "http://campfire.test" }, matchMedia: () => ({ matches: false }), atob },
    navigator: { brave, serviceWorker: { getRegistration: async () => ({ pushManager }), ready: Promise.resolve({ pushManager }) } },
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
  return { subscription, navigator: globals.navigator, open }
}

test("a browser that can't reach a push service says so, with its own way out", async () => {
  for (const brave of [ undefined, {} ]) {
    const refused = Object.assign(new Error("Registration failed - push service error"), { name: "AbortError" })
    const { open } = browser({ brave, subscribe: async () => { throw refused } })
    const controller = Object.assign(open(), {
      braveHelpTarget: {}, otherBrowserHelpTarget: {},
      noPushServiceNoticeTarget: { showModal() { this.open = true } },
    })
    await controller.attemptToSubscribe()
    await nextTick()
    assert.equal(controller.noPushServiceNoticeTarget.open, true)
    assert.deepEqual([ controller.braveHelpTarget.hidden, controller.otherBrowserHelpTarget.hidden ], [ !brave, Boolean(brave) ])
  }
})

test("a browser subscribes once its service worker is active", async () => {
  const { navigator, open } = browser({ response: {} })
  const events = []
  let activate
  const controller = Object.assign(open(), { dispatch: (name) => events.push(name) })
  const active = navigator.serviceWorker.ready
  navigator.serviceWorker.ready = new Promise((resolve) => { activate = () => active.then(resolve) })
  controller.attemptToSubscribe()
  await nextTick()
  assert.deepEqual(events, [])
  activate()
  await nextTick()
  assert.deepEqual(events, [ "ready" ])
})

test("only a refused endpoint unsubscribes the browser", async () => {
  for (const [ response, unsubscribed ] of [ [ { unprocessableEntity: true }, true ], [ { unauthorized: true }, false ] ]) {
    const { subscription, open } = browser({ response })
    await open().attemptToSubscribe()
    await nextTick()
    assert.equal(subscription.unsubscribed, unsubscribed)
  }
})
