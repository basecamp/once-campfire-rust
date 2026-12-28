import { Controller } from "@hotwired/stimulus"
import { post } from "@rails/request.js"
import FileUploader from "models/file_uploader"
import { onNextEventLoopTick, delay } from "helpers/timing_helpers"
import { escapeHTML } from "helpers/string_helpers"

const PREVIOUS_MESSAGE_TIMEOUT = 10_000

export default class extends Controller {
  static classes = ["toolbar"]
  static targets = [ "clientid", "fields", "fileList", "text" ]
  static values = { roomId: Number }
  static outlets = [ "messages" ]

  #files = []
  #sending = Promise.resolve()

  connect() {
    this.#restoreDraft()

    if (!this.#usingTouchDevice) {
      onNextEventLoopTick(() => this.textTarget.focus())
    }
  }

  saveDraft() {
    if (this.textTarget.isBlank) {
      localStorage.removeItem(this.#draftKey)
    } else {
      localStorage.setItem(this.#draftKey, this.textTarget.value)
    }
  }

  submit(event) {
    event.preventDefault()

    if (!this.fieldsTarget.disabled) {
      this.#submitFiles()
      this.#submitMessage()
      this.collapseToolbar()
      this.textTarget.focus()
    }
  }

  toggleToolbar() {
    this.element.classList.toggle(this.toolbarClass)
    this.textTarget.focus()
  }

  collapseToolbar() {
    this.element.classList.remove(this.toolbarClass)
  }

  replaceMessageContent(content) {
    this.textTarget.value = content
    this.textTarget.focus()
    this.textTarget.selection.placeCursorAtTheEnd()
  }

  submitByKeyboard(event) {
    if (event.key != "Enter" || this.textTarget.hasOpenPrompt) return

    const toolbarVisible = this.element.classList.contains(this.toolbarClass)
    const metaEnter = event.metaKey || event.ctrlKey
    const plainEnter = !event.shiftKey && !event.isComposing

    if (!this.#usingTouchDevice && (metaEnter || (plainEnter && !toolbarVisible))) {
      event.stopPropagation()
      this.submit(event)
    }
  }

  filePicked(event) {
    for (const file of event.target.files) {
      this.#files.push(file)
    }
    event.target.value = null
    this.#updateFileList()
  }

  fileUnpicked(event) {
    this.#files.splice(event.params.index, 1)
    this.#updateFileList()
  }

  pasteFiles(event) {
    if (event.clipboardData.files.length > 0) {
      event.preventDefault()
    }

    for (const file of event.clipboardData.files) {
      this.#files.push(file)
    }

    this.#updateFileList()
  }

  dropFiles({ detail: { files } }) {
    for (const file of files) {
      this.#files.push(file)
    }

    this.#updateFileList()
  }

  preventAttachment(event) {
    event.preventDefault()
  }

  online() {
    this.fieldsTarget.disabled = false
  }

  offline() {
    this.fieldsTarget.disabled = true
  }

  #restoreDraft() {
    const draft = localStorage.getItem(this.#draftKey)

    if (draft) {
      this.textTarget.value = draft
      this.textTarget.selection.placeCursorAtTheEnd()
    }
  }

  get #draftKey() {
    return `composer-draft-${this.roomIdValue}`
  }

  get #usingTouchDevice() {
    return 'ontouchstart' in window || navigator.maxTouchPoints > 0 || navigator.msMaxTouchPoints > 0;
  }

  #submitMessage() {
    if (this.#validInput()) {
      const clientMessageId = this.#generateClientId()
      const messages = this.messagesOutlet

      // Going offline meanwhile disables the fields, which leaves them out of the form's data.
      this.clientidTarget.value = clientMessageId
      const body = new FormData(this.element)

      // Showing it can wait for the latest messages. By then the next one may be written, or sent.
      const shown = messages.insertPendingMessage(clientMessageId, this.#writtenText())

      this.#reset()
      this.dispatch("submit")

      this.#send(body, clientMessageId, messages, shown)
    }
  }

  // What the editor holds now, for a pending message to show.
  #writtenText() {
    const value = this.textTarget.value
    const plainText = this.textTarget.toString()

    return { value, toString: () => plainText }
  }

  // Each message has a request of its own, sent once the one before is answered, or has had long enough to be, so
  // that messages keep the order they were written in.
  #send(body, clientMessageId, messages, shown) {
    const post = () => this.#post(body, clientMessageId, messages)
    const send = () => Promise.race([ shown.then(post, post), delay(PREVIOUS_MESSAGE_TIMEOUT) ])
    this.#sending = this.#sending.then(send, send)
  }

  async #post(body, clientMessageId, messages) {
    const response = await post(this.element.action, { body, responseKind: "turbo-stream" }).catch(() => null)

    // An answer that comes after leaving the room is for a page that's gone.
    if (messages.element.isConnected) {
      if (response?.redirected) {
        Turbo.visit(response.response.url)
      } else if (!(response?.ok && response.isTurboStream)) {
        await this.#failMessage(response, clientMessageId, messages)
      }
    }
  }

  async #failMessage(response, clientMessageId, messages) {
    if (response?.isTurboStream) {
      await response.renderTurboStream()
    }

    messages.failPendingMessage(clientMessageId)
  }

  #validInput() {
    return !this.textTarget.isBlank
  }

  async #submitFiles() {
    const files = this.#files
    const url = this.element.action
    // Leaving the room doesn't keep the rest of its files from being sent, but there's no one to show them to.
    const messages = this.#files.length > 0 && this.messagesOutlet
    const show = (change) => { if (messages.element.isConnected) return change() }

    this.#files = []
    this.#updateFileList()

    for (const file of files) {
      const clientMessageId = this.#generateClientId()
      const progressed = (percent, id, { name }) =>
        show(() => messages.updatePendingMessage(id, this.#pendingUploadProgress(name, percent)))
      const uploader = new FileUploader(file, url, clientMessageId, progressed)

      await show(() => messages.insertPendingMessage(clientMessageId, this.#pendingUploadProgress(file.name)))

      // One that fails doesn't keep the rest from being sent.
      await uploader.upload().then(
        response => Turbo.renderStreamMessage(response),
        () => show(() => messages.failPendingMessage(clientMessageId))
      )
    }
  }

  #generateClientId() {
    return Math.random().toString(36).slice(2)
  }

  #reset() {
    this.textTarget.value = ""
    localStorage.removeItem(this.#draftKey)
  }

  #updateFileList() {
    this.#files.sort((a, b) => a.name.localeCompare(b.name))

    const fileNodes = this.#files.map((file, index) => {
      const filename = file.name.split(".").slice(0, -1).join(".")
      const extension = file.name.split(".").pop()

      const node = document.createElement("button")
      node.setAttribute("type","button")
      node.setAttribute("style","gap: 0")
      node.dataset.action = "composer#fileUnpicked"
      node.dataset.composerIndexParam = index
      node.className = "btn btn--plain composer__file txt-normal position-relative unpad flex-column"
      node.innerHTML = file.type.match(/^image\/.*/) ? `<img role="presentation" class="flex-item-no-shrink composer__file-thumbnail" src="${URL.createObjectURL(file)}">` : `<span class="composer__file-thumbnail composer__file-thumbnail--common colorize--black"></span>`
      node.innerHTML += `<span class="pad-inline txt-small flex align-center max-width composer__file-caption"><span class="overflow-ellipsis">${escapeHTML(filename)}.</span><span class="flex-item-no-shrink">${escapeHTML(extension)}</span></span>`

      return node
    })

    this.fileListTarget.replaceChildren(...fileNodes)
  }

  #pendingUploadProgress(filename, percent=0) {
    return `
      <div class="message__pending-upload flex align-center gap" style="--percentage: ${percent}%">
        <div class="composer__file-thumbnail composer__file-thumbnail--common colorize--black borderless flex-item-no-shrink"></div>
        <div>${escapeHTML(filename)} - <span>${percent}%</span></div>
      </div>
    `
  }
}
