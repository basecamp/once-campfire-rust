// No caches and no fetch handler, so a new version can take over at once: an updated push
// handler shouldn't wait for every open window to close.
self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()))
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()))

// Every push must show a notification, whatever it carries: browsers show a generic one in its
// place, and Safari revokes the subscription of a site whose pushes show nothing. waitUntil is
// called before anything is awaited.
self.addEventListener("push", (event) => {
  event.waitUntil(receive(event.data))
})

const FALLBACK = { title: "Campfire", options: { body: "New message", data: { path: "/" } } }

async function receive(data) {
  const { title, options } = notificationFrom(data)
  await Promise.allSettled([ show(title, options), updateBadgeCount(options) ])
}

function notificationFrom(data) {
  try {
    const { title, options } = data.json()
    if (typeof title === "string" && title.length && options?.data?.path) return { title, options }
  } catch {}
  return FALLBACK
}

async function show(title, options) {
  try {
    await self.registration.showNotification(title, options)
  } catch {
    await self.registration.showNotification(FALLBACK.title, FALLBACK.options)
  }
}

// A push it couldn't read leaves the badge as it was.
async function updateBadgeCount({ data }) {
  if ("badge" in data) return self.navigator.setAppBadge?.(data.badge || 0)
}

// Push services rotate endpoints. Swap the new one in for the old, which the server accepts only
// while the old one is still this user's: a device the user removed stays removed. Browsers that
// don't say what the old subscription was are left to the page, which checks its subscription
// whenever it's opened.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(exclusively((lease) => replaceSubscription(event, lease)).catch(() => {}))
})

// Takes turns with the pages subscribing and signing out, holding the lock at
// most 20 seconds and then abandoning the save (as notifications_controller.js does).
function exclusively(work) {
  if (!self.navigator.locks?.request) return work(new AbortController().signal)
  return self.navigator.locks.request("campfire-push-subscription", () => {
    const controller = new AbortController()
    let timer
    const limit = new Promise((resolve) => { timer = setTimeout(() => { controller.abort(); resolve() }, 20_000) })
    return Promise.race([ work(controller.signal), limit ]).finally(() => clearTimeout(timer))
  })
}

async function replaceSubscription({ oldSubscription, newSubscription }, lease) {
  if (!oldSubscription?.endpoint) return

  const applicationServerKey = oldSubscription.options?.applicationServerKey
  const subscription = newSubscription ??
    (applicationServerKey && await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey }))
  if (!subscription || lease.aborted) return

  const { endpoint, keys: { p256dh, auth } } = subscription.toJSON()
  await fetch(new URL("users/me/push_subscriptions", self.registration.scope), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ push_subscription: { endpoint, p256dh_key: p256dh, auth_key: auth }, replacing: oldSubscription.endpoint }),
    signal: eitherSignal(lease, AbortSignal.timeout?.(15_000))
  })
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close()

  const url = new URL(event.notification.data?.path || "/", self.location.origin).href
  event.waitUntil(openURL(url))
})

// Reuse an open Campfire window rather than stacking new ones.
async function openURL(url) {
  const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true })
  const client = clients.find((client) => client.focused) ?? clients[0]

  try {
    if (client) return await (await client.focus()).navigate(url)
  } catch {}
  await self.clients.openWindow(url)
}

// AbortSignal.any, where the browser lacks it too.
function eitherSignal(one, other) {
  if (!other) return one
  if (AbortSignal.any) return AbortSignal.any([ one, other ])
  const controller = new AbortController()
  for (const signal of [ one, other ]) signal.addEventListener("abort", () => controller.abort(), { once: true })
  return controller.signal
}
