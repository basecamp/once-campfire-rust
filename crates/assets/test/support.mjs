// Loads the class a file in overrides/ exports, for a test: its source with the imports dropped,
// evaluated with `imports` standing in for what they'd bind.
import { readFileSync } from "node:fs"

export class Controller {}

export function loadController(path, imports = {}) {
  return loadClass(`controllers/${path}`, imports)
}

export function loadClass(path, imports = {}) {
  const source = readFileSync(new URL(`../overrides/${path}`, import.meta.url), "utf8")
    .replace(/^import [^"]*".*"$/gm, "")
    .replace("export default class", "return class")
  const bindings = { Controller, ...imports }
  return new Function(...Object.keys(bindings), source)(...Object.values(bindings))
}
