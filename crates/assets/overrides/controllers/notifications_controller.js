import { Controller } from "@hotwired/stimulus"
import { post } from "@rails/request.js"
import { pageIsTurboPreview } from "helpers/turbo_helpers"
import { onNextEventLoopTick } from "helpers/timing_helpers"
import { getCookie, setCookie } from "lib/cookie"

// Turbo keeps the module alive between room visits. Share a check that's still
// running, scoped to this account and this exact browser subscription; once it
// has answered, the next visit asks again (the device may have been removed).
let confirmation
// An endpoint the server said it doesn't have. Subscribing again must replace
// it: the push service may already have told the server it's gone.
let staleEndpoint

// How long to wait for a newly registered service worker to activate. The
// `ready` promise never rejects, so a worker that fails to install would leave
// the bell busy for good.
const ACTIVATION_TIMEOUT = 10_000
// Saves hold the lock sign-out waits for, so they give up rather than hang.
const SAVE_TIMEOUT = 15_000
const VERIFY_TIMEOUT = 10_000
// The longest anyone holds the lock. Past it the next in line (sign-out, say)
// goes ahead, and the holder saves nothing more.
const HOLD_LIMIT = 20_000
const LOCK = "campfire-push-subscription"
const TIMED_OUT = Symbol("timed out")

export default class extends Controller {
  static values = { subscriptionsUrl: String }
  static targets = [ "notAllowedNotice", "bell", "details" ]
  static classes = [ "attention" ]

  #busy = false
  #isReady = false
  #bell

  connect() {
    if (pageIsTurboPreview()) return

    if (this.hasBellTarget) {
      this.#bell = this.bellTarget.cloneNode(true)
      this.#pulseBellButton()
    }
    document.addEventListener("visibilitychange", this.#checkWhenVisible)
    document.addEventListener("turbo:before-cache", this.#restoreBellBeforeCache)
    this.#check()
  }

  disconnect() {
    document.removeEventListener("visibilitychange", this.#checkWhenVisible)
    document.removeEventListener("turbo:before-cache", this.#restoreBellBeforeCache)
  }

  // A page Turbo restores from its cache gets a new controller, which needs the
  // bell in the frame to put it back later; the room's settings load again.
  #restoreBellBeforeCache = () => {
    this.#restoreBell()
    this.#isReady = false
  }

  // An installed app is often resumed rather than reloaded. Meanwhile the push
  // service may have rotated its endpoint, or the server let it go.
  #checkWhenVisible = () => {
    if (document.visibilityState === "visible" && !this.#busy) this.#check()
  }

  async #check({ again = true } = {}) {
    if (!this.#allowed || Notification.permission !== "granted") return this.#showBellAlert()

    try {
      // As it was before asking the server: another tab may change it, or sign out.
      const remembered = this.#confirmedEndpoint
      const registration = await this.#serviceWorkerRegistration
      const subscription = await registration?.pushManager?.getSubscription()
      if (!subscription) {
        // Permission still stands, but the browser dropped the subscription the
        // server confirmed here. The server takes a new one only in place of
        // that one, so a device the user removed stays removed.
        if (remembered) return await this.#resync(remembered, { again })
        return this.#showBellAlert()
      }
      if (!this.#usesCurrentKey(subscription)) return this.#retry()

      const account = this.#account
      const body = this.#extractJsonPayloadAsString(subscription)
      if (confirmation?.account !== account || confirmation?.body !== body || confirmation.settled) {
        const check = { account, body, settled: false }
        check.result = this.#verify(body).then(confirmed => {
          check.settled = true
          if (!confirmed && confirmation === check) confirmation = undefined
          return confirmed
        })
        confirmation = check
      }
      const check = confirmation
      const confirmed = await check.result
      if (this.#busy || !this.element.isConnected) return
      // Signed out (in any tab, even meanwhile): only a tap sets this browser up again.
      if (signedOut(this.#account)) return this.#showBellAlert()
      if (confirmed && confirmation === check) {
        // Unless signing out (or another tab) changed it meanwhile.
        if (this.#confirmedEndpoint === remembered) this.#confirmedEndpoint = subscription.endpoint
        this.#ready()
      } else if (confirmed === null && !confirmation) {
        this.#retry()
      } else if (confirmed === false && !confirmation) {
        // A different endpoint from the one the server confirmed means the push
        // service rotated it. The same one means the server let it go (the user
        // removed this device, or it expired), and only a tap brings it back.
        if (remembered && remembered !== subscription.endpoint) return await this.#resync(remembered, { again })
        if (this.#confirmedEndpoint === remembered) this.#forgetConfirmedEndpoint()
        staleEndpoint = subscription.endpoint
        this.#retry()
      }
    } catch {
      this.#retry()
    }
  }

  // Swaps the browser's subscription in for `replacing`, taking turns with
  // other tabs and with signing out, and looking again once it has the lock.
  async #resync(replacing, { again }) {
    if (this.#busy) return
    this.#busy = true
    let outcome
    try {
      outcome = await exclusively(async (lease) => {
        const remembered = this.#confirmedEndpoint
        // Forgotten meanwhile: signed out, so nothing may be subscribed again.
        if (!remembered) return "forgotten"
        const registration = await this.#serviceWorkerRegistration
        const current = await registration?.pushManager?.getSubscription()
        if (current && current.endpoint === remembered) return "saved" // by another tab
        if (remembered !== replacing) return "changed"
        return await this.#save(current ?? await this.#subscribe(), { replacing, lease }) ? "saved" : "refused"
      })
    } catch {
      outcome = "refused"
    } finally {
      this.#busy = false
    }
    if (!this.element.isConnected) return
    if (outcome === "saved") this.#ready()
    else if (outcome === "forgotten") this.#showBellAlert()
    else if (outcome === "changed" && again) await this.#check({ again: false })
    else this.#retry()
  }

  // Whether the server has this subscription, or null when it couldn't say.
  async #verify(body) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT)
    try {
      const response = await post(this.subscriptionsUrlValue + "?verify=1", { body, responseKind: "json", signal: controller.signal })
      if (!response.ok || response.redirected) return null
      return (await response.json).registered === true
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  async attemptToSubscribe() {
    if (this.#busy) return
    this.#busy = true
    try {
      if (!this.#allowed || Notification.permission === "denied") return this.#revealNotAllowedNotice()
      if (Notification.permission !== "granted" && await Notification.requestPermission() !== "granted") {
        return this.#revealNotAllowedNotice()
      }

      const saved = await exclusively(async (lease) => {
        // A new tab can still have the session another tab is ending.
        if (signingOut(this.#account)) return false
        const saved = await this.#save(await this.#subscribe(), { lease })
        if (saved) resumeAfterSignOut(this.#account)
        return saved
      })
      if (saved === true) this.#ready()
      else this.#retry()
    } catch {
      this.#retry()
    } finally {
      this.#busy = false
      if (this.hasBellTarget) this.#endFirstRun()
    }
  }

  async #subscribe() {
    let registration = await this.#serviceWorkerRegistration
    if (!registration) await this.#registerServiceWorker()
    if (!registration?.active) registration = await activated()
    const manager = registration.pushManager
    const key = this.#vapidPublicKey
    if (!key.length) return null
    const existing = await manager.getSubscription()
    // Changing application server keys requires a new subscription, and so
    // does an endpoint the server let go. Only replace one on a tap or after
    // the browser lost it, never for an HTTP or network failure.
    if (existing && (!this.#usesCurrentKey(existing) || existing.endpoint === staleEndpoint)) await existing.unsubscribe()
    return manager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
  }

  // A `replacing` save fails (409) unless the server still has that endpoint
  // for this user and the new one isn't another user's; then only a tap brings
  // the device back, and it subscribes afresh.
  async #save(subscription, { replacing, lease = FREE } = {}) {
    if (!subscription || !lease.held) return false
    const body = this.#extractJsonPayloadAsString(subscription)
    const payload = replacing ? JSON.stringify({ ...JSON.parse(body), replacing }) : body
    const signal = anySignal([ timeoutSignal(SAVE_TIMEOUT), lease.signal ])
    const response = await post(this.subscriptionsUrlValue, { body: payload, responseKind: "turbo-stream", signal })
    // The lock moved on meanwhile (to a sign-out, say): leave everything as it is now.
    if (!lease.held) return false
    if (!response.ok || response.redirected) {
      if (response.statusCode === 409) {
        staleEndpoint = subscription.endpoint
        // Another tab may already have remembered a newer endpoint.
        if (this.#confirmedEndpoint === replacing) this.#forgetConfirmedEndpoint()
      }
      return false
    }

    confirmation = { account: this.#account, body, settled: true, result: Promise.resolve(true) }
    this.#confirmedEndpoint = subscription.endpoint
    if (staleEndpoint === subscription.endpoint) staleEndpoint = undefined
    return true
  }

  get #account() {
    return document.querySelector('meta[name="current-user-id"]')?.content
  }

  // The endpoint the server last confirmed for this account in this browser.
  // Signing out clears it (sessions_controller.js).
  get #confirmedEndpoint() {
    return rememberedEndpoint(this.#account)
  }

  set #confirmedEndpoint(endpoint) {
    const account = this.#account
    try {
      if (account) localStorage.setItem(confirmedEndpointKey(account), endpoint)
    } catch {}
  }

  #forgetConfirmedEndpoint() {
    forgetConfirmedEndpoint(this.#account)
  }

  #usesCurrentKey(subscription) {
    const key = this.#vapidPublicKey
    if (!key.length) return false
    const current = subscription.options?.applicationServerKey
    if (!current) return true
    const bytes = new Uint8Array(current)
    return bytes.length === key.length && bytes.every((byte, i) => byte === key[i])
  }

  #ready() {
    if (this.#isReady) return
    this.#isReady = true
    onNextEventLoopTick(() => {
      if (this.#isReady && this.element.isConnected) this.dispatch("ready")
    })
  }

  // The bell's alert, plus a label saying this device needs to reconnect.
  #retry() {
    this.#showBellAlert()
    if (!this.hasBellTarget) return
    this.bellTarget.title = "Reconnect notifications on this device"
    this.bellTarget.setAttribute("aria-label", this.bellTarget.title)
  }

  get #allowed() {
    return navigator.serviceWorker && window.Notification
  }

  get #serviceWorkerRegistration() {
    return navigator.serviceWorker.getRegistration(window.location.origin)
  }

  #registerServiceWorker() {
    return navigator.serviceWorker.register("/service-worker.js")
  }

  #revealNotAllowedNotice() {
    this.notAllowedNoticeTarget.showModal()
    this.#openSingleOption()
  }

  #openSingleOption() {
    const visibleElements = this.detailsTargets.filter(item => !this.#isHidden(item))

    if (visibleElements.length === 1) {
      this.detailsTargets.forEach(item => item.toggleAttribute("open", item === visibleElements[0]))
    }
  }

  // Once ready, the room's notification settings replace the bell. If push
  // stops working after that, put the bell back so it can be tapped again.
  #restoreBell() {
    if (!this.#bell) return
    const frame = this.element.querySelector("turbo-frame")
    if (!frame) return
    // Turbo may already be rendering settings, or about to set src on the next
    // tick. Detach that frame so a late response can only change the old one.
    if (this.hasBellTarget && !frame.hasAttribute("src") && !this.#isReady) return
    const fresh = frame.cloneNode(false)
    for (const attribute of [ "src", "complete", "busy", "aria-busy" ]) fresh.removeAttribute(attribute)
    fresh.replaceChildren(this.#bell.cloneNode(true))
    frame.replaceWith(fresh)
  }

  #showBellAlert() {
    this.#restoreBell()
    this.#isReady = false
    if (!this.hasBellTarget) return
    this.bellTarget.querySelectorAll("img").forEach((img, i) => img.hidden = i === 0)
  }

  #pulseBellButton() {
    if (!this.#hasSeenFirstRun) {
      this.bellTarget.classList.add(this.attentionClass)
    }
  }

  #endFirstRun() {
    this.bellTarget.classList.remove(this.attentionClass)
    this.#markFirstRunSeen()
  }

  get #vapidPublicKey() {
    const encodedVapidPublicKey = document.querySelector('meta[name="vapid-public-key"]').content
    return this.#urlBase64ToUint8Array(encodedVapidPublicKey)
  }

  get #hasSeenFirstRun() {
    if (this.#isPWA) {
      return getCookie("notifications-pwa-first-run-seen")
    } else {
      return getCookie("notifications-first-run-seen")
    }
  }

  #markFirstRunSeen = (event) => {
    if (this.#isPWA) {
      setCookie("notifications-pwa-first-run-seen", true)
    } else {
      setCookie("notifications-first-run-seen", true)
    }
  }

  #extractJsonPayloadAsString(subscription) {
    const { endpoint, keys: { p256dh, auth } } = subscription.toJSON()
    return JSON.stringify({ push_subscription: { endpoint, p256dh_key: p256dh, auth_key: auth } })
  }

  // VAPID public key comes encoded as base64 but service worker registration needs it as a Uint8Array
  #urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - base64String.length % 4) % 4)
    const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/")

    const rawData = window.atob(base64)
    const outputArray = new Uint8Array(rawData.length)

    for (let i = 0; i < rawData.length; ++i) {
      outputArray[i] = rawData.charCodeAt(i)
    }

    return outputArray
  }

  #isHidden(item) {
    return (item.offsetParent === null)
  }

  get #isPWA() {
    return window.matchMedia("(display-mode: standalone)").matches
  }
}

// Subscribing and signing out take turns across tabs and the service worker,
// so a sign-out never misses a subscription being saved. `work` gets a lease:
// once it has held the lock for HOLD_LIMIT, the lease ends (`held` turns false
// and `signal` aborts its requests), the lock passes on, and `exclusively`
// answers TIMED_OUT. Signing out holds it `unbounded`, until the server answers.
export function exclusively(work, { unbounded = false } = {}) {
  if (!navigator.locks?.request) return work(FREE)
  return navigator.locks.request(LOCK, () => {
    if (unbounded) return work(FREE)
    const controller = new AbortController()
    const lease = { get held() { return !controller.signal.aborted }, signal: controller.signal }
    let timer
    const limit = new Promise((resolve) => { timer = setTimeout(() => { controller.abort(); resolve(TIMED_OUT) }, HOLD_LIMIT) })
    return Promise.race([ work(lease), limit ]).finally(() => clearTimeout(timer))
  })
}

const FREE = { held: true, signal: undefined }

// Set by signing out ("pending:<time>" until the server has answered, then
// "done"), cleared by the next tap that saves a subscription: until then
// nothing is remembered, swapped or shown as ready on its own.
function signingOutKey(account) {
  return `push-subscription-signed-out:${account}`
}

// Longer than a sign-out holds the lock: a pending mark older than this was
// left by a tab that closed mid-way.
const PENDING_SIGN_OUT = 60_000

function signOutMark(account) {
  try {
    return account ? localStorage.getItem(signingOutKey(account)) : null
  } catch {
    return null
  }
}

function signedOut(account) {
  return signOutMark(account) !== null
}

function signingOut(account) {
  const [ state, at ] = (signOutMark(account) ?? "").split(":")
  return state === "pending" && Date.now() - Number(at) < PENDING_SIGN_OUT
}

// Marks a sign-out pending (answering the mark), or done; `replacing` makes
// done only a mark still the given one, so a slow answer to an earlier attempt
// doesn't end a newer one.
export function markSignedOut(account, { pending = false, replacing } = {}) {
  if (!account) return
  const mark = pending ? `pending:${Date.now()}` : "done"
  if (replacing !== undefined && signOutMark(account) !== replacing) return
  if (pending) pauseRotations(true)
  try {
    localStorage.setItem(signingOutKey(account), mark)
  } catch {}
  return mark
}

function resumeAfterSignOut(account) {
  pauseRotations(false)
  try {
    if (account) localStorage.removeItem(signingOutKey(account))
  } catch {}
}

// A queued worker can't read localStorage. Its same-origin fetch carries this
// session cookie even after the Web Lock expires. Only a successful tap lifts
// the pause; a missing sign-out response mustn't restart automatic rotation.
function pauseRotations(paused) {
  try {
    const value = paused ? "1" : "; Max-Age=0"
    document.cookie = `campfire_push_paused=${value}; Path=/users/me/push_subscriptions; SameSite=Strict`
  } catch {}
}

// AbortSignal.any, where the browser lacks it (Safari before 17.4, Firefox
// before 124) too.
function anySignal(signals) {
  const present = signals.filter(Boolean)
  if (present.length < 2) return present[0]
  if (AbortSignal.any) return AbortSignal.any(present)
  const controller = new AbortController()
  for (const signal of present) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true })
  }
  return controller.signal
}

function timeoutSignal(milliseconds) {
  return AbortSignal.timeout?.(milliseconds)
}

function activated() {
  let timer
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("service worker didn't activate")), ACTIVATION_TIMEOUT) })
  return Promise.race([ navigator.serviceWorker.ready, timeout ]).finally(() => clearTimeout(timer))
}

function confirmedEndpointKey(account) {
  return `push-subscription-confirmed:${account}`
}

export function rememberedEndpoint(account) {
  try {
    return account ? localStorage.getItem(confirmedEndpointKey(account)) : null
  } catch {
    return null
  }
}

export function forgetConfirmedEndpoint(account) {
  try {
    if (account) localStorage.removeItem(confirmedEndpointKey(account))
  } catch {}
}
