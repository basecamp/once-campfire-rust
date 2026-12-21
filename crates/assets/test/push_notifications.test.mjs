// Behaviour of the push notification code that runs in the browser: the service worker
// (crates/views/templates/pwa/service_worker.js) and the room bell's controller
// (crates/assets/overrides/controllers/notifications_controller.js), against stand-ins for the
// browser APIs they use. Run with `node --test crates/assets/test/`.

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"

const root = new URL("../../../", import.meta.url)
const read = (path) => fs.readFileSync(new URL(path, root), "utf8")

// ---------------------------------------------------------------------------------------------
// Service worker

function serviceWorker({ showNotification } = {}) {
  const listeners = {}
  const log = { shown: [], posts: [], badges: [], opened: [], navigated: [] }
  const self = {
    addEventListener: (type, listener) => (listeners[type] = listener),
    skipWaiting: async () => {},
    location: { origin: "https://campfire.example" },
    clients: {
      claim: async () => {},
      matchAll: async () => log.windows ?? [],
      openWindow: async (url) => log.opened.push(url),
    },
    navigator: { setAppBadge: async (badge) => log.badges.push(badge) },
    registration: {
      scope: "https://campfire.example/",
      showNotification: showNotification ?? (async (title, options) => log.shown.push([ title, options ])),
      pushManager: { subscribe: async () => subscription("https://push.example/resubscribed") },
    },
  }
  const fetch = async (url, options) => log.posts.push([ String(url), JSON.parse(options.body) ])
  new Function("self", "fetch", read("crates/views/templates/pwa/service_worker.js"))(self, fetch)

  async function fire(type, event) {
    let extended
    let dispatching = true
    event.waitUntil = (promise) => {
      assert.ok(dispatching, `${type}: waitUntil called after dispatch`)
      extended = promise
    }
    listeners[type](event)
    dispatching = false
    await extended
  }
  return { fire, log, self }
}

function subscription(endpoint, applicationServerKey = new Uint8Array([ 4, 1, 2 ])) {
  return {
    endpoint,
    options: { applicationServerKey: applicationServerKey.buffer },
    toJSON: () => ({ endpoint, keys: { p256dh: "key", auth: "auth" } }),
    unsubscribe: async () => true,
  }
}

const pushOf = (payload) => ({ data: { json: () => (typeof payload === "function" ? payload() : payload) } })

test("a push shows its notification and sets the badge", async () => {
  const { fire, log } = serviceWorker()
  await fire("push", pushOf({ title: "Designers", options: { body: "David: hi", data: { path: "/rooms/1", badge: 3 } } }))
  assert.deepEqual(log.shown, [ [ "Designers", { body: "David: hi", data: { path: "/rooms/1", badge: 3 } } ] ])
  assert.deepEqual(log.badges, [ 3 ])
})

test("every push shows a notification, even one it can't read", async () => {
  for (const event of [ pushOf(() => { throw new SyntaxError("bad JSON") }), { data: null }, pushOf({ title: "", options: {} }) ]) {
    const { fire, log } = serviceWorker()
    await fire("push", event)
    assert.deepEqual(log.shown, [ [ "Campfire", { body: "New message", data: { path: "/" } } ] ])
    assert.deepEqual(log.badges, [], "an unreadable push leaves the badge alone")
  }
})

test("a notification the browser refuses to show is replaced by a plain one", async () => {
  const shown = []
  const { fire } = serviceWorker({
    showNotification: async (title, options) => {
      if (options.renotify) throw new TypeError("renotify needs a tag")
      shown.push(title)
    },
  })
  await fire("push", pushOf({ title: "Designers", options: { renotify: true, data: { path: "/rooms/1", badge: 1 } } }))
  assert.deepEqual(shown, [ "Campfire" ])
})

test("a rotated subscription is swapped in for the old one", async () => {
  const { fire, log } = serviceWorker()
  await fire("pushsubscriptionchange", { oldSubscription: subscription("https://push.example/old"), newSubscription: subscription("https://push.example/new") })
  await fire("pushsubscriptionchange", { oldSubscription: subscription("https://push.example/old"), newSubscription: null })
  assert.deepEqual(log.posts, [
    [ "https://campfire.example/users/me/push_subscriptions",
      { push_subscription: { endpoint: "https://push.example/new", p256dh_key: "key", auth_key: "auth" }, replacing: "https://push.example/old" } ],
    [ "https://campfire.example/users/me/push_subscriptions",
      { push_subscription: { endpoint: "https://push.example/resubscribed", p256dh_key: "key", auth_key: "auth" }, replacing: "https://push.example/old" } ],
  ])
})

test("the service worker takes turns with the pages", async () => {
  const { fire, log, self } = serviceWorker()
  self.navigator.locks = locks()
  await fire("pushsubscriptionchange", { oldSubscription: subscription("https://push.example/old"), newSubscription: subscription("https://push.example/new") })
  assert.deepEqual(self.navigator.locks.granted, [ "campfire-push-subscription" ])
  assert.equal(log.posts.length, 1)
})

test("without the old subscription, the service worker saves nothing", async () => {
  const { fire, log } = serviceWorker()
  await fire("pushsubscriptionchange", { oldSubscription: null, newSubscription: subscription("https://push.example/new") })
  assert.deepEqual(log.posts, [])
})

test("a tapped notification reuses an open window", async () => {
  const { fire, log } = serviceWorker()
  const window = { focus: async () => window, navigate: async (url) => log.navigated.push(url) }
  log.windows = [ window ]
  await fire("notificationclick", { notification: { close() {}, data: { path: "/rooms/1" } } })
  assert.deepEqual(log.navigated, [ "https://campfire.example/rooms/1" ])
  assert.deepEqual(log.opened, [])

  log.windows = [ { focus: async () => { throw new Error("not allowed") } } ]
  await fire("notificationclick", { notification: { close() {}, data: { path: "/rooms/2" } } })
  assert.deepEqual(log.opened, [ "https://campfire.example/rooms/2" ])
})

// ---------------------------------------------------------------------------------------------
// The bell (notifications_controller.js)

const VAPID_KEY = "BAEC" // urlsafe base64 of [4, 1, 2]

// The controller module with its imports and the browser globals it reads stood in for. Each call
// is a fresh module, as after a full page load.
function bellModule(browser) {
  const source = read("crates/assets/overrides/controllers/notifications_controller.js")
    .replace(/^import .*$/gm, "")
    .replace("export default class extends Controller", "const NotificationsController = class extends Controller")
    .replace(/^export function /gm, "function ")
    .replace("const HOLD_LIMIT = 20_000", "const HOLD_LIMIT = 50")
  const factory = new Function(
    "Controller", "post", "pageIsTurboPreview", "onNextEventLoopTick", "getCookie", "setCookie",
    "window", "document", "navigator", "localStorage", "Notification",
    `${source}\nreturn { NotificationsController, forgetConfirmedEndpoint, exclusively, rememberedEndpoint, markSignedOut }`)
  return factory(
    browser.Controller, browser.post, () => false, (callback) => queueMicrotask(callback), () => true, () => {},
    browser.window, browser.document, browser.navigator, browser.localStorage, browser.Notification)
}

// sessions_controller.js, using the bell module's exports as its import.
function sessionsModule(browser, bell) {
  const source = read("crates/assets/overrides/controllers/sessions_controller.js")
    .replace(/^import .*$/gm, "")
    .replace("const CLEANUP_WAIT = 5_000", "const CLEANUP_WAIT = 50")
    .replace("const SUBMIT_WAIT = 30_000", "const SUBMIT_WAIT = 50")
    .replace("export default class extends Controller", "return class extends Controller")
  class Controller {
    constructor(element) { this.element = element }
  }
  return new Function("Controller", "exclusively", "forgetConfirmedEndpoint", "markSignedOut", "rememberedEndpoint", "window", "document", "navigator", source)(
    Controller, bell.exclusively, bell.forgetConfirmedEndpoint, bell.markSignedOut, bell.rememberedEndpoint, browser.window, browser.document, browser.navigator)
}

// Web Locks: one holder at a time, the rest in order; a request whose signal
// aborts before it's granted gives up.
function locks() {
  let tail = Promise.resolve()
  const granted = []
  return {
    granted,
    request(name, options, work) {
      if (typeof options === "function") [ options, work ] = [ {}, options ]
      const turn = tail
      const run = new Promise((resolve, reject) => {
        let given = false
        options.signal?.addEventListener("abort", () => { if (!given) reject(options.signal.reason) })
        turn.then(() => {
          if (options.signal?.aborted) return
          given = true
          granted.push(name)
          Promise.resolve().then(work).then(resolve, reject)
        })
      })
      tail = run.catch(() => {})
      return run
    },
  }
}

function browser({ account = "1", permission = "granted", current = null, server = {}, registration: registrationOptions = {} } = {}) {
  const storage = new Map()
  const listeners = {}
  const requests = []
  const events = []
  // Like a browser: subscribing again with the same key returns the subscription it has.
  const subscribed = (endpoint) => ({ ...subscription(endpoint), unsubscribe: async () => { browserSubscription = null; return true } })
  let browserSubscription = current && subscribed(current)
  const registration = {
    active: {},
    ...registrationOptions,
    pushManager: {
      getSubscription: async () => browserSubscription,
      subscribe: async () => (browserSubscription ??= subscribed(`https://push.example/fresh-${requests.length}`)),
    },
  }
  const meta = { 'meta[name="current-user-id"]': account && { content: account }, 'meta[name="vapid-public-key"]': { content: VAPID_KEY } }
  const document = {
    visibilityState: "visible",
    querySelector: (selector) => meta[selector] ?? null,
    addEventListener: (type, listener) => (listeners[type] = listener),
    removeEventListener: () => {},
  }

  function makeBell() {
    const images = [ { hidden: false }, { hidden: true } ]
    return { isBell: true, title: "", images, classList: { add() {}, remove() {} }, setAttribute() {},
      querySelectorAll: () => images, cloneNode: () => makeBell() }
  }
  let frame = {
    children: [ makeBell() ], attributes: new Set(),
    hasAttribute(name) { return this.attributes.has(name) },
    removeAttribute(name) { this.attributes.delete(name) },
    cloneNode() { return { ...this, attributes: new Set(this.attributes), children: [] } },
    replaceChildren(child) { this.children = [ child ] },
    replaceWith(other) { frame = other },
  }
  const element = { isConnected: true, querySelector: (selector) => (selector === "turbo-frame" ? frame : null) }

  class Controller {
    constructor() {
      this.element = element
      this.subscriptionsUrlValue = "/users/me/push_subscriptions"
      this.attentionClass = "btn--pulsing"
    }
    get hasBellTarget() { return !!frame.children[0]?.isBell }
    get bellTarget() { return frame.children[0] }
    get detailsTargets() { return [] }
    get notAllowedNoticeTarget() { return { showModal() { events.push("not allowed") } } }
    dispatch(name) {
      events.push(name)
      if (name === "ready") {
        frame.attributes.add("src")
        frame.attributes.add("complete")
        frame.children = [ { isBell: false } ]
      }
    }
  }

  async function post(url, { body }) {
    const json = JSON.parse(body)
    requests.push([ url, json ])
    const reply = (status, payload) => ({ ok: status < 300, redirected: false, statusCode: status, json: Promise.resolve(payload) })
    if (server.offline) throw new TypeError("Failed to fetch")
    const endpoint = json.push_subscription.endpoint
    if (url.endsWith("?verify=1")) return reply(200, { registered: (server.endpoints ?? []).includes(endpoint) })
    if (endpoint === server.otherAccountEndpoint) return reply(409)
    if (json.replacing && !(server.endpoints ?? []).includes(json.replacing)) return reply(409)
    server.endpoints = [ ...(server.endpoints ?? []).filter((e) => e !== json.replacing), endpoint ]
    return reply(200)
  }

  const Notification = { permission }
  return {
    Controller, post, document, get frame() { return frame }, events, requests, storage, listeners, Notification,
    window: { Notification, location: { origin: "https://campfire.example" }, matchMedia: () => ({ matches: false }), atob: (s) => Buffer.from(s, "base64").toString("binary") },
    navigator: { serviceWorker: { getRegistration: async () => registration, ready: registrationOptions.ready ?? Promise.resolve(registration), register: async () => registration } },
    localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    setSubscription: (endpoint) => (browserSubscription = endpoint && subscribed(endpoint)),
    get subscription() { return browserSubscription },
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

async function connectBell(page) {
  const { NotificationsController, forgetConfirmedEndpoint } = bellModule(page)
  const bell = new NotificationsController()
  bell.connect()
  await settle()
  return { bell, forgetConfirmedEndpoint }
}

const saves = (page) => page.requests.filter(([ url ]) => !url.endsWith("?verify=1")).map(([ , json ]) => json)
const verifies = (page) => page.requests.filter(([ url ]) => url.endsWith("?verify=1")).length
const KEY = "push-subscription-confirmed:1"

test("a subscription the server has makes the bell ready and is remembered", async () => {
  const page = browser({ current: "https://push.example/a", server: { endpoints: [ "https://push.example/a" ] } })
  await connectBell(page)
  assert.deepEqual(page.events, [ "ready" ])
  assert.equal(page.storage.get(KEY), "https://push.example/a")
  assert.deepEqual(saves(page), [])
})

test("an endpoint the push service rotated is swapped in without a tap", async () => {
  const page = browser({ current: "https://push.example/b", server: { endpoints: [ "https://push.example/a" ] } })
  page.storage.set(KEY, "https://push.example/a")
  await connectBell(page)
  assert.deepEqual(saves(page).map((s) => [ s.push_subscription.endpoint, s.replacing ]), [ [ "https://push.example/b", "https://push.example/a" ] ])
  assert.deepEqual(page.events, [ "ready" ])
  assert.equal(page.storage.get(KEY), "https://push.example/b")
})

test("a subscription the browser dropped is replaced without a tap", async () => {
  const page = browser({ current: null, server: { endpoints: [ "https://push.example/a" ] } })
  page.storage.set(KEY, "https://push.example/a")
  await connectBell(page)
  assert.deepEqual(saves(page).map((s) => s.replacing), [ "https://push.example/a" ])
  assert.deepEqual(page.events, [ "ready" ])
})

test("a device removed from the server waits for a tap, and the tap subscribes afresh", async () => {
  const page = browser({ current: "https://push.example/a", server: { endpoints: [] } })
  page.storage.set(KEY, "https://push.example/a")
  const { bell } = await connectBell(page)
  assert.deepEqual(saves(page), [])
  assert.deepEqual(page.events, [])
  assert.equal(page.storage.get(KEY), undefined, "forgotten, so a later rotation can't bring it back")
  assert.equal(page.frame.children[0].images[1].hidden, false, "the bell shows its alert")

  await bell.attemptToSubscribe()
  assert.equal(saves(page).length, 1)
  assert.notEqual(saves(page)[0].push_subscription.endpoint, "https://push.example/a")
  assert.equal(saves(page)[0].replacing, undefined)
  await settle()
  assert.deepEqual(page.events, [ "ready" ])
})

test("a replacement the server refuses leaves the bell to a tap", async () => {
  const page = browser({ current: "https://push.example/b", server: { endpoints: [] } })
  page.storage.set(KEY, "https://push.example/a")
  await connectBell(page)
  assert.deepEqual(saves(page).map((s) => s.replacing), [ "https://push.example/a" ])
  assert.deepEqual(page.events, [])
  assert.equal(page.storage.get(KEY), undefined)
})

test("a check that fails changes nothing", async () => {
  const page = browser({ current: "https://push.example/a", server: { offline: true } })
  page.storage.set(KEY, "https://push.example/a")
  const { bell } = await connectBell(page)
  assert.deepEqual(page.events, [])
  assert.equal(page.storage.get(KEY), "https://push.example/a")
  assert.equal(page.frame.children[0].images[1].hidden, false)
  await bell.attemptToSubscribe()
  assert.equal(page.subscription.endpoint, "https://push.example/a", "a network failure doesn't throw the subscription away")
})

test("a plain save refused for another account's endpoint reconnects with a fresh subscription on the next tap", async () => {
  const endpoint = "https://push.example/other"
  const server = { offline: true, otherAccountEndpoint: endpoint }
  const page = browser({ current: endpoint, server })
  const { bell } = await connectBell(page) // verification couldn't tell whose endpoint it was
  server.offline = false
  await bell.attemptToSubscribe()
  assert.equal(saves(page)[0].replacing, undefined)
  assert.equal(saves(page)[0].push_subscription.endpoint, endpoint)
  assert.equal(page.storage.has(KEY), false)
  assert.deepEqual(page.events, [])

  await bell.attemptToSubscribe()
  await settle()
  assert.notEqual(page.subscription.endpoint, endpoint)
  assert.deepEqual(server.endpoints, [ page.subscription.endpoint ])
  assert.deepEqual(page.events, [ "ready" ])
})

test("a stalled check is aborted and a later visit verifies again", async (t) => {
  const page = browser({ current: "https://push.example/a", server: { endpoints: [ "https://push.example/a" ] } })
  let stuck
  const post = page.post
  page.post = (url, options) => {
    if (stuck) return post(url, options)
    stuck = options.signal
    return new Promise((_, reject) => stuck.addEventListener("abort", () => reject(stuck.reason)))
  }
  const { NotificationsController } = bellModule(page)
  t.mock.timers.enable({ apis: [ "setTimeout" ] })
  new NotificationsController().connect()
  await new Promise(setImmediate)
  t.mock.timers.tick(10_000)
  await new Promise(setImmediate)
  assert.ok(stuck.aborted)
  assert.equal(page.frame.children[0].title, "Reconnect notifications on this device")
  new NotificationsController().connect()
  await new Promise(setImmediate)
  assert.deepEqual(page.events, [ "ready" ])
})

test("late room settings can't replace a reconnect bell", async () => {
  const server = { endpoints: [ "https://push.example/a" ] }
  const page = browser({ current: "https://push.example/a", server })
  const { NotificationsController } = bellModule(page)
  const bell = new NotificationsController()
  let loading
  bell.dispatch = () => {
    loading = page.frame
    loading.attributes.add("src") // still showing the original bell
    loading.attributes.add("busy")
    loading.attributes.add("aria-busy")
  }
  bell.connect()
  await settle()
  server.endpoints = []
  page.listeners.visibilitychange()
  await settle()
  loading.replaceChildren({ isBell: false })
  assert.equal(page.frame.children[0].title, "Reconnect notifications on this device")
  assert.deepEqual([ ...page.frame.attributes ], [])
})

test("coming back to the page asks the server again, and brings the bell back if push broke", async () => {
  const server = { endpoints: [ "https://push.example/a" ] }
  const page = browser({ current: "https://push.example/a", server })
  await connectBell(page)
  assert.equal(verifies(page), 1)
  assert.equal(page.frame.children[0].isBell, false, "the room's settings replaced the bell")

  page.listeners.visibilitychange()
  await settle()
  assert.equal(verifies(page), 2, "verified afresh, not from the page load's answer")
  assert.deepEqual(page.events, [ "ready" ], "still ready, so the settings aren't reloaded")

  server.endpoints = [] // the server let it go meanwhile
  page.listeners.visibilitychange()
  await settle()
  assert.equal(verifies(page), 3)
  assert.equal(page.frame.children[0].isBell, true, "the bell is back")
  assert.equal(page.frame.children[0].images[1].hidden, false, "showing its alert")
  assert.deepEqual([ ...page.frame.attributes ], [], "the frame loads the settings again once ready")
})

test("a bell that was never set up shows its alert without asking to reconnect", async () => {
  for (const page of [ browser({ permission: "default" }), browser({ permission: "denied" }), browser({ current: null }) ]) {
    await connectBell(page)
    const bell = page.frame.children[0]
    assert.equal(bell.images[1].hidden, false)
    assert.equal(bell.title, "", "no reconnect label")
    assert.deepEqual(saves(page), [])
  }
})

test("a device that needs to reconnect says so", async () => {
  const page = browser({ current: "https://push.example/a", server: { endpoints: [] } })
  await connectBell(page)
  assert.equal(page.frame.children[0].title, "Reconnect notifications on this device")
})

test("a refused replacement keeps an endpoint another tab remembered since", async () => {
  const page = browser({ current: "https://push.example/b", server: { endpoints: [] } })
  page.storage.set(KEY, "https://push.example/a")
  const post = page.post
  page.post = async (url, request) => {
    const reply = await post(url, request)
    if (JSON.parse(request.body).replacing) page.storage.set(KEY, "https://push.example/c")
    return reply
  }
  await connectBell(page)
  assert.equal(page.storage.get(KEY), "https://push.example/c")
})

test("each visit asks the server again, so a device removed in between isn't shown as working", async () => {
  const server = { endpoints: [ "https://push.example/a" ] }
  const page = browser({ current: "https://push.example/a", server })
  const freshBell = page.frame.children[0].cloneNode()
  const { NotificationsController } = bellModule(page) // Turbo keeps the module between visits
  new NotificationsController().connect()
  await settle()
  assert.deepEqual(page.events, [ "ready" ])

  server.endpoints = [] // removed on the push subscriptions page, then back to the room
  page.frame.children = [ freshBell ]
  new NotificationsController().connect()
  await settle()
  assert.equal(verifies(page), 2)
  assert.deepEqual(page.events, [ "ready" ], "not ready again")
  assert.equal(page.frame.children[0].images[1].hidden, false, "the bell shows its alert")
})

test("Turbo caches the page with the bell in it, so a restored page can bring it back", async () => {
  const page = browser({ current: "https://push.example/a", server: { endpoints: [ "https://push.example/a" ] } })
  await connectBell(page)
  assert.equal(page.frame.children[0].isBell, false)
  page.listeners["turbo:before-cache"]()
  assert.equal(page.frame.children[0].isBell, true)
  assert.deepEqual([ ...page.frame.attributes ], [], "the restored page loads the settings afresh")
})

test("a service worker that never activates leaves the bell to try again", async (t) => {
  const page = browser({ permission: "granted", registration: { active: null, ready: new Promise(() => {}) } })
  const { bell } = await connectBell(page)
  t.mock.timers.enable({ apis: [ "setTimeout" ] })
  const tapped = bell.attemptToSubscribe()
  for (let i = 0; i < 20; i++) await null // up to the wait for activation
  t.mock.timers.tick(10_000)
  await tapped
  assert.equal(page.frame.children[0].title, "Reconnect notifications on this device")
  assert.deepEqual(saves(page), [])
})

test("signing out waits for a subscription another tab is saving, then removes it", async () => {
  const page = browser({ current: null, server: { endpoints: [ "https://push.example/a" ] } })
  page.navigator.locks = locks()
  page.storage.set(KEY, "https://push.example/a")
  let answer
  const post = page.post
  page.post = (url, request) => new Promise((resolve) => { answer = () => resolve(post(url, request)) })

  const bell = bellModule(page)
  new bell.NotificationsController().connect()
  await settle()
  assert.ok(answer, "the dropped subscription is being replaced")

  const { form, endpointField, done: signingOut } = signOut(page, bell)
  await settle()
  assert.equal(form.submitted, false, "sign-out waits")

  answer()
  await signingOut
  assert.ok(form.submitted)
  assert.match(endpointField.value, /^https:\/\/push\.example\/fresh-/, "the new subscription goes to the server to delete")
  assert.equal(page.subscription, null, "and is unsubscribed here")
  assert.equal(page.storage.get(KEY), undefined)
})

test("a replacement that starts after signing out saves nothing", async () => {
  const page = browser({ current: null, server: { endpoints: [ "https://push.example/a" ] } })
  page.navigator.locks = locks()
  page.storage.set(KEY, "https://push.example/a")
  const bell = bellModule(page)
  let release
  const held = page.navigator.locks.request("campfire-push-subscription", () => new Promise((resolve) => { release = resolve }))
  new bell.NotificationsController().connect()
  await settle()
  bell.forgetConfirmedEndpoint("1") // signed out while the bell waited its turn
  release()
  await held
  await settle()
  assert.deepEqual(saves(page), [])
  assert.equal(page.subscription, null)
})

function signOut(page, bell) {
  // The sign-out form as Turbo drives it: a submission starts, a newer one aborts
  // an unfinished one (which then ends without success), and each ends once.
  const form = new EventTarget()
  Object.assign(form, {
    isConnected: true,
    submitted: false,
    submissions: 0,
    inFlight: null,
    requestSubmit() {
      this.submitted = true
      this.submissions++
      const submission = { n: this.submissions }
      const previous = this.inFlight
      this.inFlight = submission
      const start = () => this.dispatchEvent(new CustomEvent("turbo:submit-start", { detail: { formSubmission: submission } }))
      const abortPrevious = () => this.dispatchEvent(new CustomEvent("turbo:submit-end", { detail: { formSubmission: previous } }))
      // Turbo may end the aborted one before or after the new one starts.
      if (previous && page.abortEndsFirst) queueMicrotask(() => { abortPrevious(); start() })
      else if (previous) { start(); queueMicrotask(abortPrevious) }
      else start()
      this.answer = (success = !page.signOutFails) => {
        this.inFlight = null
        this.dispatchEvent(new CustomEvent("turbo:submit-end", { detail: { formSubmission: submission, success } }))
      }
      if (!page.signOutHangs) queueMicrotask(() => this.answer())
    },
  })
  const endpointField = { value: "" }
  const Sessions = sessionsModule(page, bell)
  const sessions = new Sessions(form)
  Object.defineProperty(sessions, "pushSubscriptionEndpointTarget", { value: endpointField })
  return { form, endpointField, sessions, done: sessions.logout() }
}

test("a tap after a refused replacement subscribes afresh, not with the refused endpoint", async () => {
  // Bob subscribed this browser (b); Alice remembers her old endpoint (a).
  const page = browser({ current: "https://push.example/b", server: { endpoints: [] } })
  page.storage.set(KEY, "https://push.example/a")
  const { bell } = await connectBell(page)
  assert.deepEqual(saves(page).map((s) => s.replacing), [ "https://push.example/a" ], "refused")
  await bell.attemptToSubscribe()
  const tapped = saves(page)[1]
  assert.notEqual(tapped.push_subscription.endpoint, "https://push.example/b")
  assert.equal(tapped.replacing, undefined)
})

test("two tabs swapping the same rotation both end up ready", async () => {
  const page = browser({ current: "https://push.example/b", server: { endpoints: [ "https://push.example/a" ] } })
  page.navigator.locks = locks()
  page.storage.set(KEY, "https://push.example/a")
  const tabs = bellModule(page)
  const events = []
  for (const tab of [ new tabs.NotificationsController(), new tabs.NotificationsController() ]) {
    tab.dispatch = (name) => events.push(name)
    tab.connect()
  }
  await settle()
  await settle()
  assert.deepEqual(events, [ "ready", "ready" ])
  assert.equal(saves(page).length, 1, "the second tab saw the first one's save")
  assert.equal(page.frame.children[0].title, "", "no reconnect bell")
})

test("a late answer about an old endpoint doesn't undo a newer one", async () => {
  const page = browser({ current: "https://push.example/b", server: { endpoints: [ "https://push.example/a" ] } })
  page.navigator.locks = locks()
  page.storage.set(KEY, "https://push.example/a")
  let answer
  const post = page.post
  page.post = (url, request) => url.endsWith("?verify=1") && !answer
    ? new Promise((resolve) => { answer = () => resolve(post(url, request)) })
    : post(url, request)
  await connectBell(page) // its check of b is slow to answer

  // Meanwhile another tab saved c in place of a.
  page.setSubscription("https://push.example/c")
  page.storage.set(KEY, "https://push.example/c")
  answer()
  await settle()
  await settle()
  assert.deepEqual(saves(page), [], "nothing swapped back")
  assert.equal(page.storage.get(KEY), "https://push.example/c")
  assert.deepEqual(page.events, [ "ready" ])
})

test("signing out without a browser subscription still removes the one the server has", async () => {
  const page = browser({ current: null, server: { endpoints: [ "https://push.example/a" ] } })
  page.storage.set(KEY, "https://push.example/a")
  const bell = bellModule(page)
  page.storage.set(KEY, "https://push.example/a")
  const { form, endpointField, done } = signOut(page, bell)
  await done
  assert.ok(form.submitted)
  assert.equal(endpointField.value, "https://push.example/a")
  assert.equal(page.storage.get(KEY), undefined)
})

test("a save that hangs doesn't hold up signing out", async () => {
  const page = browser({ current: "https://push.example/a" })
  page.navigator.locks = locks()
  const bell = bellModule(page)
  bell.exclusively(() => new Promise(() => {})) // another tab's save, stuck
  const { form, done } = signOut(page, bell)
  await done
  assert.ok(form.submitted)
  assert.equal(page.subscription, null)
})

test("a check that answers after signing out changes nothing", async () => {
  const page = browser({ current: "https://push.example/a", server: { endpoints: [ "https://push.example/a" ] } })
  let answer
  const post = page.post
  page.post = (url, request) => new Promise((resolve) => { answer = () => resolve(post(url, request)) })
  const bell = bellModule(page)
  new bell.NotificationsController().connect()
  await settle()
  const { done } = signOut(page, bell)
  await done
  answer()
  await settle()
  assert.equal(page.storage.get(KEY), undefined, "not remembered again")
  assert.deepEqual(page.events, [], "not ready")
})

test("signing out holds the lock until the server has answered", async () => {
  const page = browser({ current: "https://push.example/a", server: { endpoints: [ "https://push.example/a" ] } })
  page.navigator.locks = locks()
  const bell = bellModule(page)
  const order = []
  const { form, done } = signOut(page, bell)
  const after = page.navigator.locks.request("campfire-push-subscription", () => order.push(form.submitted ? "after the sign-out" : "before"))
  await done
  await after
  assert.deepEqual(order, [ "after the sign-out" ])
})

test("a save still under way when its lease ends changes nothing", async () => {
  const page = browser({ current: null, server: { endpoints: [ "https://push.example/a" ] } })
  page.navigator.locks = locks()
  page.storage.set(KEY, "https://push.example/a")
  let answer, aborted = false
  const post = page.post
  page.post = (url, request) => {
    request.signal?.addEventListener("abort", () => { aborted = true })
    return new Promise((resolve) => { answer = () => resolve(post(url, request)) })
  }
  const bell = bellModule(page)
  new bell.NotificationsController().connect()
  await settle()
  const { done } = signOut(page, bell) // gets the lock once the save's lease ends (50 ms here)
  await done
  assert.ok(aborted, "the save was called off")
  answer()
  await settle()
  assert.equal(page.storage.get(KEY), undefined, "and remembers nothing")
  assert.deepEqual(page.events, [])
})

test("after signing out only a tap sets the browser up again", async () => {
  const page = browser({ current: "https://push.example/a", server: { endpoints: [ "https://push.example/a" ] } })
  // Signed out a minute ago, and back in, but the sign-out couldn't unsubscribe.
  page.storage.set("push-subscription-signed-out:1", String(Date.now() - 60_000))
  const bell = bellModule(page)
  const tab = new bell.NotificationsController()
  tab.connect()
  await settle()
  assert.deepEqual(page.events, [], "not ready on its own")
  await tab.attemptToSubscribe()
  await settle()
  assert.deepEqual(page.events, [ "ready" ])
  tab.connect()
  await settle()
  assert.equal(page.storage.get(KEY), page.subscription.endpoint)
})

test("a tap waiting on a sign-out in another tab subscribes nothing", async () => {
  const page = browser({ current: null, server: { endpoints: [] } })
  page.navigator.locks = locks()
  const bell = bellModule(page)
  let release
  const signingOut = page.navigator.locks.request("campfire-push-subscription", () => {
    bell.markSignedOut("1", { pending: true }) // the other tab's sign-out, slow to reach the server
    return new Promise((resolve) => { release = resolve })
  })
  const tab = new bell.NotificationsController()
  tab.connect()
  await settle()
  const tapped = tab.attemptToSubscribe()
  await settle()
  release()
  await signingOut
  await tapped
  assert.deepEqual(saves(page), [])
  assert.equal(page.subscription, null)
})

test("a stuck clean-up doesn't stop the sign-out", async () => {
  const page = browser({ current: "https://push.example/a" })
  page.storage.set(KEY, "https://push.example/a")
  page.subscription.unsubscribe = () => new Promise(() => {})
  const bell = bellModule(page)
  const { form, endpointField, done } = signOut(page, bell)
  await done
  assert.ok(form.submitted)
  assert.equal(endpointField.value, "https://push.example/a")
})

for (const stage of [ "getRegistration", "getSubscription" ])
test(`a late ${stage} after sign-out can't unsubscribe the next session`, async () => {
  const page = browser({ current: "https://push.example/old" })
  page.storage.set(KEY, page.subscription.endpoint)
  const worker = page.navigator.serviceWorker
  const registration = await worker.getRegistration()
  let resume
  const stuck = new Promise((resolve) => { resume = resolve })
  if (stage === "getRegistration") worker.getRegistration = () => stuck
  else registration.pushManager.getSubscription = () => stuck
  const { endpointField, done } = signOut(page, bellModule(page))
  await done
  page.setSubscription("https://push.example/new")
  resume(stage === "getRegistration" ? registration : page.subscription)
  await settle()
  assert.equal(page.subscription?.endpoint, "https://push.example/new")
  assert.equal(endpointField.value, "https://push.example/old")
})

test("a save is called off with its lease where AbortSignal.any is missing", async () => {
  const any = AbortSignal.any
  AbortSignal.any = undefined
  try {
    const page = browser({ current: null, server: { endpoints: [ "https://push.example/a" ] } })
    page.navigator.locks = locks()
    page.storage.set(KEY, "https://push.example/a")
    let aborted = false
    page.post = (url, request) => {
      request.signal?.addEventListener("abort", () => { aborted = true })
      return new Promise(() => {})
    }
    const bell = bellModule(page)
    new bell.NotificationsController().connect()
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.ok(aborted)
  } finally {
    AbortSignal.any = any
  }
})

test("a tab from before a sign-out can tap again once the sign-out is over", async () => {
  const page = browser({ current: null, server: { endpoints: [] } })
  const bell = bellModule(page) // loaded before
  await signOut(page, bell).done // in another tab, then signed back in
  assert.match(page.document.cookie, /^campfire_push_paused=1;/)
  const tab = new bell.NotificationsController()
  tab.connect()
  await settle()
  await tab.attemptToSubscribe()
  await settle()
  assert.equal(saves(page).length, 1)
  assert.deepEqual(page.events, [ "ready" ])
  assert.match(page.document.cookie, /^campfire_push_paused=; Max-Age=0;/)
})

test("a sign-out that fails can be tried again, with the same endpoint", async () => {
  const page = browser({ current: "https://push.example/a" })
  page.storage.set(KEY, "https://push.example/a")
  page.signOutFails = true
  const bell = bellModule(page)
  const { form, endpointField, sessions, done } = signOut(page, bell)
  await done
  assert.equal(form.submissions, 1)
  page.signOutFails = false
  await sessions.logout()
  assert.equal(form.submissions, 2)
  assert.equal(endpointField.value, "https://push.example/a")
})

test("a sign-out the server is slow to answer keeps other tabs' taps waiting", async () => {
  const page = browser({ current: null, server: { endpoints: [] } })
  page.navigator.locks = locks()
  page.signOutHangs = true
  const bell = bellModule(page)
  const tab = new bell.NotificationsController()
  tab.connect()
  await settle()
  const { done } = signOut(page, bell) // its request takes longer than the sign-out waits
  const tapped = tab.attemptToSubscribe()
  await done
  await tapped
  assert.deepEqual(saves(page), [], "the tap saved nothing for the ending session")
  assert.match(page.storage.get("push-subscription-signed-out:1"), /^pending:/)
  assert.match(page.document.cookie, /^campfire_push_paused=1; Path=\/users\/me\/push_subscriptions;/)
  const { bell: reloaded } = await connectBell(page)
  await reloaded.attemptToSubscribe()
  assert.deepEqual(saves(page), [], "a tab loaded during sign-out must wait too")
})

for (const abortEndsFirst of [ false, true ])
test(`retrying a sign-out the server is slow to answer stays pending until that retry is answered (${abortEndsFirst ? "abort ends first" : "retry starts first"})`, async () => {
  const page = browser({ current: null, server: { endpoints: [] } })
  page.abortEndsFirst = abortEndsFirst
  page.navigator.locks = locks()
  page.signOutHangs = true
  const bell = bellModule(page)
  const { form, sessions, done } = signOut(page, bell)
  await done // no answer in time
  await sessions.logout() // again: Turbo aborts the first submission
  await settle()
  assert.equal(form.submissions, 2)
  assert.match(page.storage.get("push-subscription-signed-out:1"), /^pending:/, "the first one's abort doesn't count")

  const tab = new bell.NotificationsController()
  tab.connect()
  await settle()
  await tab.attemptToSubscribe()
  assert.deepEqual(saves(page), [], "taps still wait")

  form.answer(true) // the retry, answered late
  assert.equal(page.storage.get("push-subscription-signed-out:1"), "done")
})

test("without a signed-in account nothing is remembered", async () => {
  const page = browser({ account: null, current: "https://push.example/a", server: { endpoints: [ "https://push.example/a" ] } })
  await connectBell(page)
  assert.equal(page.storage.size, 0)
})

test("signing out forgets the endpoint", async () => {
  const page = browser({ current: "https://push.example/a", server: { endpoints: [ "https://push.example/a" ] } })
  const { forgetConfirmedEndpoint } = await connectBell(page)
  assert.equal(page.storage.get(KEY), "https://push.example/a")
  forgetConfirmedEndpoint("1")
  assert.equal(page.storage.size, 0)
})
