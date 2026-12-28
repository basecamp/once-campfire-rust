import { Controller } from "@hotwired/stimulus"
import { nextEventLoopTick } from "helpers/timing_helpers"
import ClientMessage from "models/client_message"
import MessageFormatter, { ThreadStyle } from "models/message_formatter"
import MessagePaginator from "models/message_paginator"
import ScrollManager from "models/scroll_manager"

const MAX_HELD_MESSAGES = 300

export default class extends Controller {
  static targets = [ "latest", "message", "body", "messages", "template" ]
  static classes = [ "firstOfDay", "formatted", "me", "mentioned", "threaded" ]
  static values = { pageUrl: String }

  #clientMessage
  #paginator
  #formatter
  #scrollManager
  #heldMessages = []
  #catchingUp = null

  // Lifecycle

  initialize() {
    this.#formatter = new MessageFormatter(Current.user.id, {
      firstOfDay: this.firstOfDayClass,
      formatted: this.formattedClass,
      me: this.meClass,
      mentioned: this.mentionedClass,
      threaded: this.threadedClass,
    })
  }

  connect() {
    this.#clientMessage = new ClientMessage(this.templateTarget)
    this.#paginator = new MessagePaginator(this.messagesTarget, this.pageUrlValue, this.#formatter, this.#allContentViewed.bind(this))
    this.#scrollManager = new ScrollManager(this.messagesTarget)

    if (this.#hasSearchResult) {
      this.#highlightSearchResult()
    } else {
      this.#scrollManager.autoscroll(true)
    }

    this.#paginator.monitor()
  }

  disconnect() {
    this.#paginator.disconnect()
  }

  messageTargetConnected(target) {
    this.#reconcilePendingMessage(target)
    this.#formatter.format(target, ThreadStyle.thread)
  }

  bodyTargetConnected(target) {
    this.#formatter.formatBody(target)
  }

  // Actions

  async beforeStreamRender(event) {
    const target = event.detail.newStream.getAttribute("target")

    if (target === this.messagesTarget.id) {
      const render = event.detail.render
      const upToDate = this.#paginator.upToDate && !this.#catchingUp

      if (upToDate) {
        if (event.detail.newStream.hasAttribute("incomplete")) {
          this.#paginator.upToDate = false
          this.latestTarget.hidden = false
        }

        event.detail.render = async (streamElement) => {
          const didScroll = await this.#scrollManager.autoscroll(false, async () => {
            const messageIds = this.#messageIdsIn(streamElement)

            await render(streamElement)
            await nextEventLoopTick()

            this.#positionLastMessage()
            if (this.#paginator.upToDate) this.#positionMessages(messageIds)
            this.#playSoundForLastMessage()
            this.#paginator.trimExcessMessages(true)
          })
          if (!didScroll) {
            this.latestTarget.hidden = false
          }
        }
      } else {
        this.#holdMessages(event.detail.newStream.templateContent)
        event.detail.render = () => {}
        this.latestTarget.hidden = false
      }
    } else if (event.detail.newStream.action === "remove") {
      this.#removeFromHeldMessages(target)
    }
  }

  async returnToLatest() {
    this.latestTarget.hidden = true

    try {
      await this.#ensureUpToDate()
      this.#scrollManager.autoscroll(true)
    } catch {
      this.latestTarget.hidden = false
    }
  }

  async editMyLastMessage() {
    const editorEmpty = document.querySelector("#composer lexxy-editor").isBlank

    if (editorEmpty && this.#paginator.upToDate) {
      this.#myLastMessage?.querySelector(".message__edit-btn")?.click()
    }
  }


  // Outlet actions

  async insertPendingMessage(clientMessageId, node) {
    // A message is shown, and sent, even when the latest ones can't be loaded.
    await this.#ensureUpToDate().catch(() => {})

    return this.#scrollManager.autoscroll(true, async () => {
      const message = this.#clientMessage.render(clientMessageId, node)
      this.messagesTarget.insertAdjacentHTML("beforeend", message)
    })
  }

  updatePendingMessage(clientMessageId, body) {
    this.#clientMessage.update(clientMessageId, body)
  }

  failPendingMessage(clientMessageId) {
    this.#clientMessage.failed(clientMessageId)
  }

  // Callbacks

  #allContentViewed() {
    // Not while the last page loads, as what's shown is about to be replaced
    if (this.#catchingUp) return

    this.latestTarget.hidden = true
    this.#appendHeldMessages()
  }


  // Internal

  // The composer shows a pending message until the posted one arrives. That one is
  // named after its record, so it doesn't replace the pending element by id: find
  // that by the client message id they share. Only pending elements, which this page
  // added itself, are removed.
  #reconcilePendingMessage(target) {
    const clientMessageId = target.dataset.clientMessageId

    if (target.dataset.messageId && clientMessageId) {
      const selector = `[data-pending-message][data-client-message-id="${CSS.escape(clientMessageId)}"]`

      this.messagesTarget.querySelectorAll(selector).forEach((pending) => {
        if (pending !== target) pending.remove()
      })
    }
  }

  // Loading the last page replaces the list, so whatever comes meanwhile waits for it: messages sent, for the same
  // load, and those that arrive, with the ones held.
  async #ensureUpToDate() {
    if (!this.#paginator.upToDate) {
      this.#catchingUp ??= this.#catchUp().finally(() => this.#catchingUp = null)
    }

    await this.#catchingUp
  }

  async #catchUp() {
    await this.#paginator.resetToLastPage()
    this.latestTarget.hidden = true
    this.#appendHeldMessages()
  }

  // Only the newest: a list that gets to its end has loaded the others on the way.
  #holdMessages(fragment) {
    this.#heldMessages.push(fragment)
    if (this.#heldMessages.length > MAX_HELD_MESSAGES) this.#heldMessages.shift()
  }

  // Messages that arrived while the list was catching up, now that it has: those past its end, as the
  // others it fetched on the way.
  #appendHeldMessages() {
    const end = Math.max(0, ...Array.from(this.messagesTarget.children, (element) => this.#sortValue(element)))
    const messages = this.#heldMessages.splice(0).flatMap((fragment) => Array.from(fragment.querySelectorAll(".message")))

    for (const message of messages.sort((a, b) => this.#sortValue(a) - this.#sortValue(b))) {
      if (this.#sortValue(message) >= end && !document.getElementById(message.id)) {
        this.messagesTarget.append(message)
      }
    }
  }

  #removeFromHeldMessages(id) {
    for (const fragment of this.#heldMessages) {
      fragment.getElementById(id)?.remove()
    }
  }

  #highlightSearchResult() {
    const highlightId = location.pathname.split("@").pop()
    const highlightMessage = this.messagesTarget.querySelector(`.message[data-message-id="${highlightId}"]`)
    if (highlightMessage) {
      highlightMessage.classList.add("search-highlight")
      highlightMessage.scrollIntoView({ behavior: "instant", block: "center" })
    }

    this.#paginator.upToDate = false
  }

  get #hasSearchResult() {
    return location.pathname.includes("@")
  }

  get #lastMessage() {
    return this.messagesTarget.children[this.messagesTarget.children.length - 1]
  }

  get #myLastMessage() {
    const myMessages = this.messagesTarget.querySelectorAll(`.${this.meClass}`)
    return myMessages[myMessages.length - 1]
  }

  #positionLastMessage() {
    const followingMessage = this.#followingMessage(this.#lastMessage)

    if (followingMessage) {
      followingMessage.before(this.#lastMessage)
    }
  }

  #messageIdsIn(streamElement) {
    return Array.from(streamElement.templateContent.querySelectorAll(".message"), (message) => message.id).filter(Boolean)
  }

  // The refresh after a dropped connection brings what was missed and, again, what came in meanwhile, which Turbo moves
  // to the end with the rest: a message that arrived live since would stay above them all. Only while the list is at
  // its end, as one that's catching up pages on from its last message.
  #positionMessages(ids) {
    for (const id of ids) {
      const message = document.getElementById(id)

      if (message?.parentElement === this.messagesTarget) {
        this.#followingMessage(message)?.before(message)
      }
    }
  }

  #playSoundForLastMessage() {
    const soundTarget = this.#lastMessage.querySelector(".sound")

    if (soundTarget) {
      this.dispatch("play", { target: soundTarget })
    }
  }

  #followingMessage(message) {
    const messageSortValue = this.#sortValue(message)
    let followingMessage = null
    let previousMessage = message.previousElementSibling

    while (messageSortValue < this.#sortValue(previousMessage)) {
      followingMessage = previousMessage
      previousMessage = previousMessage.previousElementSibling;
    }

    return followingMessage
  }

  #sortValue(node) {
    return (node && parseInt(node.dataset.sortValue)) || 0
  }
}
