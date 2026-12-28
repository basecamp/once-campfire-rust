import { test } from "node:test"
import assert from "node:assert/strict"
import { loadController } from "./support.mjs"

test("people are filtered by names with spaces and punctuation", () => {
  const FilterController = loadController("filter_controller.js", {
    debounce: (fn) => fn,
    CSS: { escape: (text) => text.replace(/[^\w-]/g, "\\$&") },
  })
  const selectors = []
  const controller = new FilterController()
  Object.assign(controller, {
    listTarget: { classList: { add() {}, remove() {} }, querySelectorAll: (selector) => { selectors.push(selector); return [] } },
    selectedClass: "selected",
    activeClass: "active",
  })

  controller.filter({ target: { value: `Kevin "O'Hara` } })

  assert.equal(selectors.at(-1), String.raw`[data-value*="kevin\ \"o\'hara"]`)
})
