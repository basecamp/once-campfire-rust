import { test } from "node:test"
import assert from "node:assert/strict"
import { loadClass, loadController } from "./support.mjs"

const settled = () => new Promise((resolve) => setTimeout(resolve))

// A composer in a room, whose requests stay open until the test answers them, and whose ten seconds
// go by when the test says so.
function composer({ upload } = {}) {
  const room = { posts: [], failed: [], rendered: [], visited: [], timeouts: [] }
  const messages = {
    element: { isConnected: true },
    async insertPendingMessage() {},
    failPendingMessage(id) { room.failed.push(id) },
    updatePendingMessage() {},
  }
  const ComposerController = loadController("composer_controller.js", {
    post: (url, { body }) => new Promise((resolve, reject) => room.posts.push({ url, body, answer: resolve, drop: reject })),
    FileUploader: class { constructor(file, url, id) { Object.assign(this, { file, id }) } upload() { return upload(this) } },
    onNextEventLoopTick() {},
    delay: () => new Promise((resolve) => room.timeouts.push(resolve)),
    escapeHTML: (text) => text,
    FormData: class { constructor(form) { this.text = form.text.value; this.id = form.clientid.value } },
    Turbo: { visit: (url) => room.visited.push(url), renderStreamMessage: (html) => room.rendered.push(html) },
    localStorage: { getItem() {}, setItem() {}, removeItem() {} },
    document: { createElement: () => ({ setAttribute() {}, dataset: {} }) },
  })
  const text = { value: "", focus() {}, get isBlank() { return !this.value }, toString() { return this.value } }
  const clientid = { value: "" }
  const controller = Object.assign(new ComposerController(), {
    element: { action: "/rooms/1/messages", classList: { remove() {} }, text, clientid },
    fieldsTarget: { disabled: false },
    fileListTarget: { replaceChildren() {} },
    messagesOutlet: messages,
    textTarget: text,
    clientidTarget: clientid,
    dispatch(name) { room.dispatched = name },
  })
  const send = async (value) => {
    text.value = value
    controller.submit({ preventDefault() {} })
    await settled()
  }
  const sendFiles = async (...names) => {
    controller.dropFiles({ detail: { files: names.map((name) => ({ name, type: "" })) } })
    controller.submit({ preventDefault() {} })
    await settled()
  }
  return { room, messages, controller, send, sendFiles, texts: () => room.posts.map(({ body }) => body.text) }
}

const posted = { ok: true, isTurboStream: true }

test("messages are posted one after the other, each on its own", async () => {
  const { room, send, texts } = composer()
  await send("first")
  await send("second")
  await send("third")
  assert.deepEqual(texts(), [ "first" ])
  assert.equal(room.dispatched, "submit")

  room.posts[0].answer(posted)
  await settled()
  assert.deepEqual(texts(), [ "first", "second" ])

  room.posts[1].answer(posted)
  await settled()
  assert.deepEqual(texts(), [ "first", "second", "third" ])
  assert.equal(new Set(room.posts.map(({ body }) => body.id)).size, 3)
  assert.deepEqual(room.failed, [])
})

test("a message that isn't answered holds up the next one only for so long", async () => {
  const { room, send, texts } = composer()
  await send("stuck")
  await send("next")
  room.timeouts[0]()
  await settled()
  assert.deepEqual(texts(), [ "stuck", "next" ])
})

test("a message that's refused, or never gets there, is marked failed and the next one is sent", async () => {
  const { room, send, texts } = composer()
  let streamed = 0
  await send("refused")
  await send("dropped")
  await send("fine")
  room.posts[0].answer({ ok: false, isTurboStream: true, renderTurboStream: async () => streamed++ })
  await settled()
  room.posts[1].drop(new Error("offline"))
  await settled()
  room.posts[2].answer(posted)
  await settled()

  assert.deepEqual(texts(), [ "refused", "dropped", "fine" ])
  assert.deepEqual(room.failed, room.posts.slice(0, 2).map(({ body }) => body.id))
  assert.equal(streamed, 1, "the refusal says why")
})

test("a redirect is followed, unless the room was left meanwhile", async () => {
  const redirect = { ok: true, redirected: true, response: { url: "/session/new" } }
  for (const [ isConnected, visited ] of [ [ true, [ "/session/new" ] ], [ false, [] ] ]) {
    const { room, messages, send } = composer()
    await send("still there?")
    messages.element.isConnected = isConnected
    room.posts[0].answer(redirect)
    await settled()
    assert.deepEqual([ room.visited, room.failed ], [ visited, [] ])
  }
})

test("a file that fails to upload is marked failed and the rest are sent", async () => {
  const uploads = []
  const { room, sendFiles } = composer({
    upload: ({ file, id }) => { uploads.push([ file.name, id ]); return file.name === "a.txt" ? Promise.reject() : Promise.resolve("<stream>") },
  })
  await sendFiles("a.txt", "b.txt")

  assert.deepEqual(uploads.map(([ name ]) => name), [ "a.txt", "b.txt" ])
  assert.deepEqual(room.failed, [ uploads[0][1] ])
  assert.deepEqual(room.rendered, [ "<stream>" ])
})

test("files still to upload are sent after leaving the room, and shown nowhere else", async () => {
  const uploads = []
  const { room, messages, controller, sendFiles } = composer({
    upload: ({ file }) => new Promise((resolve) => uploads.push({ name: file.name, resolve })),
  })
  const inserted = []
  messages.insertPendingMessage = async (_id, body) => inserted.push(body)
  await sendFiles("a.txt", "b.txt")
  messages.element.isConnected = false
  controller.messagesOutlet = { get element() { throw new Error("another room's") } }
  uploads[0].resolve("<stream>")
  await settled()

  assert.deepEqual(uploads.map(({ name }) => name), [ "a.txt", "b.txt" ])
  assert.equal(inserted.length, 1)
  assert.deepEqual(room.rendered, [ "<stream>" ])
})

test("a message is sent as it was written when the composer goes offline meanwhile", async () => {
  const { room, messages, controller, send, texts } = composer()
  messages.insertPendingMessage = async () => { controller.textTarget.value = "" }
  await send("written")
  assert.deepEqual(texts(), [ "written" ])
  assert.deepEqual(room.failed, [])
})

test("messages keep their order, and the next draft its text, while the first waits to be shown", async () => {
  const { room, messages, controller, send, texts } = composer()
  const shown = []
  messages.insertPendingMessage = (_id, node) => new Promise((resolve) => shown.push({ node, resolve }))
  await send("first")
  assert.equal(controller.textTarget.value, "")
  await send("second")
  controller.textTarget.value = "third, unfinished"
  shown[1].resolve()
  room.timeouts.forEach((timeOut) => timeOut())
  await settled()
  assert.deepEqual(texts(), [], "the time to answer starts once it's sent")

  shown[0].resolve()
  await settled()
  room.posts[0].answer(posted)
  await settled()
  assert.deepEqual(texts(), [ "first", "second" ])
  assert.deepEqual(shown.map(({ node }) => [ node.value, `${node}` ]), [ [ "first", "first" ], [ "second", "second" ] ])
  assert.equal(controller.textTarget.value, "third, unfinished")
})

test("a message that can't be shown is sent", async () => {
  const { messages, send, texts } = composer()
  messages.insertPendingMessage = async () => { throw new Error("offline") }
  await send("written")
  assert.deepEqual(texts(), [ "written" ])
})

test("an upload is posted only when it's answered with a stream", async () => {
  const answers = [ [ 200, "text/vnd.turbo-stream.html; charset=utf-8", true ], [ 200, "text/html", false ], [ 404, "text/vnd.turbo-stream.html", false ], [ 500, "text/html", false ], [ 0, null, false ] ]
  for (const [ status, contentType, posted ] of answers) {
    class XMLHttpRequest {
      static DONE = 4
      upload = { addEventListener() {} }
      open() {}
      addEventListener(_name, listener) { this.listener = listener }
      getResponseHeader() { return contentType }
      send() { Object.assign(this, { readyState: 4, status, response: "body" }); this.listener() }
    }
    const FileUploader = loadClass("models/file_uploader.js", { XMLHttpRequest, FormData: class { append() {} } })
    const outcome = await new FileUploader({}, "/", "1", () => {}).upload().then(() => true, () => false)
    assert.equal(outcome, posted, `${status} ${contentType}`)
  }
})
