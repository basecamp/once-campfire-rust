import { Controller } from "@hotwired/stimulus"
import { exclusively, forgetConfirmedEndpoint, markSignedOut, rememberedEndpoint } from "controllers/notifications_controller"

// How long the push cleanup may take before signing out goes ahead anyway.
const CLEANUP_WAIT = 5_000
// How long the sign-out holds the push lock waiting for the server's answer. A
// navigation away releases it too.
const SUBMIT_WAIT = 30_000

export default class extends Controller {
  static targets = [ "pushSubscriptionEndpoint" ]

  // Holds the push lock until the server has ended the session, so neither
  // another tab nor the service worker can save a subscription the sign-out
  // misses. The form is submitted once, whatever happens to the cleanup.
  #signingOut

  logout(event) {
    return this.#signingOut ??= exclusively(async () => {
      // Navigated away meanwhile: a detached form can't be submitted.
      if (!this.element.isConnected) return
      const account = document.querySelector('meta[name="current-user-id"]')?.content
      const pending = markSignedOut(account, { pending: true })
      // A sign-out still unanswered stays pending (until it's answered, even
      // late, or for a minute), so other tabs' taps keep waiting on it.
      const answered = () => markSignedOut(account, { replacing: pending })
      let answer
      const cleanup = new AbortController()
      try {
        await withinTime(this.#unsubscribeFromWebPush(account, cleanup.signal), CLEANUP_WAIT)
      } catch {
      } finally {
        cleanup.abort()
        answer = await this.#submit(answered)
      }
      // Still signed in (offline, say), or no answer yet: the button works
      // again, and sends the same endpoint for removal.
      if (answer?.success !== true) this.#signingOut = undefined
    }, { unbounded: true })
  }

  #unsubscribeFromWebPush(account, signal) {
    // The server deletes the endpoint sent with the sign-out. Without a
    // subscription in the browser, that's the one the server last confirmed
    // (or the one a failed attempt sent).
    this.pushSubscriptionEndpointTarget.value = rememberedEndpoint(account) ?? this.pushSubscriptionEndpointTarget.value ?? ""
    forgetConfirmedEndpoint(account)
    return this.#unsubscribe(signal)
  }

  // The server's answer to this submission ({ success }), or undefined when
  // none came in time; `answered` runs whenever it comes (or at once when
  // nothing was sent). Turbo ends an earlier submission (aborted, without
  // success) when a new one starts, possibly before this one has started: only
  // this one's end counts. A navigation
  // away (without Turbo) releases the lock anyway.
  #submit(answered) {
    if (!this.element.isConnected) {
      answered()
      return Promise.resolve(undefined)
    }
    return new Promise((resolve) => {
      let submission
      const timer = setTimeout(() => resolve(undefined), SUBMIT_WAIT)
      const started = (event) => { submission ??= event.detail?.formSubmission }
      const ended = (event) => {
        // Turbo can end an aborted earlier submission before this one starts.
        if (!submission || event.detail?.formSubmission !== submission) return
        this.element.removeEventListener("turbo:submit-start", started)
        this.element.removeEventListener("turbo:submit-end", ended)
        clearTimeout(timer)
        answered()
        resolve({ success: event.detail?.success === true })
      }
      this.element.addEventListener("turbo:submit-start", started)
      this.element.addEventListener("turbo:submit-end", ended)
      this.element.requestSubmit()
    })
  }

  async #unsubscribe(signal) {
    if ("serviceWorker" in navigator) {
      const registration = await navigator.serviceWorker.getRegistration(window.location.origin)

      if (registration && !signal.aborted) {
        const subscription = await registration.pushManager.getSubscription()

        if (subscription && !signal.aborted) {
          this.pushSubscriptionEndpointTarget.value = subscription.endpoint
          await subscription.unsubscribe()
        }
      }
    }
  }
}

function withinTime(promise, milliseconds) {
  let timer
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, milliseconds) })
  return Promise.race([ promise, timeout ]).finally(() => clearTimeout(timer))
}
