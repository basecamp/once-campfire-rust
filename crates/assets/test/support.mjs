// Loads a controller from overrides/ for a test: its source with the imports dropped, evaluated
// with `imports` standing in for what they'd bind.
import { readFileSync } from "node:fs"

export class Controller {}

export function loadController(path, imports = {}) {
  const source = readFileSync(new URL(`../overrides/controllers/${path}`, import.meta.url), "utf8")
    .replace(/^import .*$/gm, "")
    .replace("export default class", "return class")
  const bindings = { Controller, ...imports }
  return new Function(...Object.keys(bindings), source)(...Object.values(bindings))
}
