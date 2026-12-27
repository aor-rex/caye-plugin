import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { setImmediate as tick } from "node:timers/promises"
import vm from "node:vm"

/** Values posted from inside the VM have foreign prototypes; compare plain JSON. */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

const root = fileURLToPath(new URL("..", import.meta.url))
const html = readFileSync(join(root, "assets/profiles.html"), "utf8")
const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1]
assert.ok(script, "profiles.html contains an inline script")

type Listener = (event: unknown) => void

class FakeElement {
  tagName: string
  className = ""
  textContent = ""
  children: FakeElement[] = []
  parentNode: FakeElement | null = null
  disabled = false
  attrs = new Map<string, string>()
  listeners = new Map<string, Listener[]>()
  styleProps = new Map<string, string>()
  style = {
    colorScheme: "",
    setProperty: (name: string, value: string) => {
      this.styleProps.set(name, value)
    },
  }

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null
  }

  get lastChild(): FakeElement | null {
    return this.children[this.children.length - 1] ?? null
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentNode = this
    this.children.push(child)
    return child
  }

  removeChild(child: FakeElement): FakeElement {
    const index = this.children.indexOf(child)
    if (index >= 0) this.children.splice(index, 1)
    child.parentNode = null
    return child
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value))
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) as string) : null
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }

  click(): void {
    if (!this.disabled) this.dispatch("click", { target: this })
  }

  focus(): void {
    this.ownerDocument.activeElement = this
    let node: FakeElement | null = this
    while (node) {
      node.dispatch("focusin", { target: this })
      node = node.parentNode
    }
  }

  descendants(): FakeElement[] {
    const result: FakeElement[] = []
    for (const child of this.children) {
      result.push(child, ...child.descendants())
    }
    return result
  }

  querySelectorAll(selector: string): FakeElement[] {
    if (selector !== "[data-profile-index]") throw new Error(`unsupported selector ${selector}`)
    return this.descendants().filter((node) => node.getAttribute("data-profile-index") !== null)
  }

  getBoundingClientRect(): { height: number } {
    return { height: 100 }
  }

  ownerDocument!: FakeDocument
}

class FakeDocument {
  activeElement: FakeElement | null = null
  documentElement = this.createElement("html")
  app = this.createElement("div")
  constructor() {
    this.documentElement.ownerDocument = this
    this.app.ownerDocument = this
  }
  createElement(tag: string): FakeElement {
    const element = new FakeElement(tag)
    element.ownerDocument = this
    return element
  }
  getElementById(id: string): FakeElement | null {
    return id === "app" ? this.app : null
  }
}

function plainToValue(input: unknown): unknown {
  if (input === null || input === undefined) return { kind: "empty" }
  if (typeof input === "string") return { kind: "text", text: input }
  if (typeof input === "number") return { kind: "number", number: input }
  if (typeof input === "boolean") return { kind: "boolean", boolean: input }
  if (Array.isArray(input)) return { kind: "list", list: input.map(plainToValue) }
  if (typeof input === "object") {
    const object: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(input)) object[key] = plainToValue(value)
    return { kind: "object", object }
  }
  return { kind: "empty" }
}

interface Posted {
  type: string
  id: string
  actionId?: string
  input?: { kind: string; object?: Record<string, unknown> }
  payload?: { height?: number }
  [key: string]: unknown
}

function createSurface() {
  const document = new FakeDocument()
  const windowListeners = new Map<string, Listener[]>()
  const posted: Posted[] = []
  const timers = new Map<number, { fn: () => void; delay: number }>()
  let nextTimer = 1

  const windowObject = {
    addEventListener(type: string, listener: Listener) {
      const list = windowListeners.get(type) ?? []
      list.push(listener)
      windowListeners.set(type, list)
    },
  }
  const parent = {
    postMessage(message: Posted) {
      posted.push(message)
    },
  }
  class FakeResizeObserver {
    observe(): void {}
  }

  const sandbox = {
    document,
    window: windowObject,
    parent,
    ResizeObserver: FakeResizeObserver,
    setTimeout: (fn: () => void, delay = 0) => {
      const id = nextTimer++
      timers.set(id, { fn, delay })
      return id
    },
    clearTimeout: (id: number) => {
      timers.delete(id)
    },
  }
  vm.createContext(sandbox)
  vm.runInContext(script as string, sandbox)

  function dispatchWindow(type: string, event: unknown): void {
    for (const listener of windowListeners.get(type) ?? []) listener(event)
  }

  function fromHost(data: Record<string, unknown>): void {
    dispatchWindow("message", { source: parent, data })
  }

  function runTimers(predicate: (delay: number) => boolean): void {
    for (const [id, timer] of [...timers]) {
      if (!predicate(timer.delay)) continue
      timers.delete(id)
      timer.fn()
    }
  }

  return {
    document,
    posted,
    app: document.app,
    root: document.documentElement,
    fromHost,
    runTimers,
    async sendContext(connectionId: string): Promise<void> {
      fromHost({
        type: "event",
        id: "context",
        name: "context",
        payload: { connectionId, pluginId: "com.aorrex.nuviobridge", providerId: "com.aorrex.nuviobridge:tracker" },
      })
      await tick()
    },
    actionRequests(): Posted[] {
      return posted.filter((message) => message.type === "action")
    },
    async respond(id: string, value: unknown): Promise<void> {
      fromHost({ type: "response", id, ok: true, data: { value: plainToValue(value) } })
      await tick()
      runTimers((delay) => delay === 0)
      await tick()
    },
    async fail(id: string, error: string): Promise<void> {
      fromHost({ type: "response", id, ok: false, error, code: "failed" })
      await tick()
      runTimers((delay) => delay === 0)
      await tick()
    },
  }
}

function textOf(element: FakeElement): string {
  return [element.textContent, ...element.children.map(textOf)].join(" ")
}

function allByClass(rootElement: FakeElement, className: string): FakeElement[] {
  return rootElement.descendants().filter((node) => node.className.split(/\s+/).includes(className))
}

function firstByClass(rootElement: FakeElement, className: string): FakeElement | null {
  return allByClass(rootElement, className)[0] ?? null
}

test("the profiles card loads real profiles for the connection and switches the saved choice", async () => {
  const surface = createSurface()
  await tick()
  surface.runTimers((delay) => delay === 0)
  const initialResize = surface.posted.find((message) => message.type === "event" && message.id === "resize")
  assert.equal(initialResize?.payload?.height, 106)

  await surface.sendContext("conn-1")
  const listRequests = surface.actionRequests()
  assert.equal(listRequests.length, 1)
  assert.equal(listRequests[0]?.actionId, "com.aorrex.nuviobridge:profiles")
  assert.deepEqual(plain(listRequests[0]?.input), {
    kind: "object",
    object: { connectionId: { kind: "text", text: "conn-1" } },
  })

  assert.match(textOf(surface.app), /Loading Nuvio profiles/)
  await surface.respond(listRequests[0]!.id, {
    loaded: true,
    profiles: [
      { index: 2, name: "Kids" },
      { index: 1, name: "Main" },
    ],
    activeIndex: 1,
  })
  const rows = surface.app.querySelectorAll("[data-profile-index]")
  assert.equal(rows.length, 2)
  assert.equal(rows[0]?.getAttribute("data-profile-index"), "1")
  assert.match(textOf(rows[0]!), /#1\s+Main\s+Current/)
  assert.equal(rows[0]?.getAttribute("aria-pressed"), "true")
  assert.equal(rows[1]?.getAttribute("data-profile-index"), "2")
  assert.match(textOf(rows[1]!), /#2\s+Kids/)
  assert.equal(rows[1]?.getAttribute("aria-pressed"), "false")
  assert.match(textOf(surface.app), /Syncing #1 Main/)

  rows[1]!.focus()
  rows[1]!.click()
  await tick()
  const requests = surface.actionRequests()
  assert.equal(requests.length, 2)
  const select = requests[1]!
  assert.equal(select.actionId, "com.aorrex.nuviobridge:select-profile")
  assert.deepEqual(plain(select.input), {
    kind: "object",
    object: {
      connectionId: { kind: "text", text: "conn-1" },
      profileIndex: { kind: "number", number: 2 },
    },
  })

  await surface.respond(select.id, {
    loaded: true,
    profiles: [
      { index: 1, name: "Main" },
      { index: 2, name: "Kids" },
    ],
    activeIndex: 2,
  })
  const updatedRows = surface.app.querySelectorAll("[data-profile-index]")
  assert.equal(updatedRows[1]?.getAttribute("aria-pressed"), "true")
  assert.match(textOf(updatedRows[1]!), /Current/)
  assert.match(textOf(surface.app), /Syncing #2 Kids/)
  assert.equal(updatedRows[1], surface.document.activeElement, "focus stays on the chosen profile row")
  const toast = surface.posted.find((message) => message.type === "toast")
  assert.match(String(toast?.message), /#2 Kids/)
  assert.equal(toast?.tone, "success")
})

test("the profiles card explains when a connection has not been tested or synced yet", async () => {
  const surface = createSurface()
  await surface.sendContext("conn-2")
  const request = surface.actionRequests()[0]!
  await surface.respond(request.id, { loaded: false, profiles: [], activeIndex: null })
  assert.match(textOf(surface.app), /Test or sync this connection once/)

  const refresh = allByClass(surface.app, "ghost")[0]!
  refresh.click()
  await tick()
  const requests = surface.actionRequests()
  assert.equal(requests.length, 2)
  assert.deepEqual(plain(requests[1]?.input), {
    kind: "object",
    object: { connectionId: { kind: "text", text: "conn-2" } },
  })
})

test("a server-side error from the profiles action leaves a retry path", async () => {
  const surface = createSurface()
  await surface.sendContext("conn-3")
  await surface.fail(surface.actionRequests()[0]!.id, "records are unavailable")
  assert.match(textOf(surface.app), /records are unavailable/)

  const retry = allByClass(surface.app, "ghost")[0]!
  retry.click()
  await tick()
  assert.equal(surface.actionRequests().length, 2)
})

test("a selection error is shown in the card and can be toasted as an error", async () => {
  const surface = createSurface()
  await surface.sendContext("conn-4")
  await surface.respond(surface.actionRequests()[0]!.id, {
    loaded: true,
    profiles: [
      { index: 1, name: "Main" },
      { index: 2, name: "Kids" },
    ],
    activeIndex: 1,
  })

  surface.app.querySelectorAll("[data-profile-index]")[1]!.click()
  await tick()
  const select = surface.actionRequests()[1]!
  await surface.respond(select.id, {
    loaded: true,
    profiles: [
      { index: 1, name: "Main" },
      { index: 2, name: "Kids" },
    ],
    activeIndex: 1,
    error: "Caye could not save the profile choice. Try again.",
  })
  assert.match(textOf(surface.app), /could not save the profile choice/)
  assert.equal(surface.app.querySelectorAll("[data-profile-index]")[0]?.getAttribute("aria-pressed"), "true")
  const toast = surface.posted.find((message) => message.type === "toast")
  assert.equal(toast?.tone, "error")
})

test("the card follows Caye's theme tokens", async () => {
  const surface = createSurface()
  surface.fromHost({
    type: "event",
    id: "theme",
    name: "theme",
    payload: { scheme: "light", tokens: { card: "#ffffff", "radius-lg": "8px", spacing: 4 } },
  })
  assert.equal(surface.root.getAttribute("data-theme"), "light")
  assert.equal(surface.root.style.colorScheme, "light")
  assert.equal(surface.root.styleProps.get("--card"), "#ffffff")
  assert.equal(surface.root.styleProps.get("--radius-lg"), "8px")
  assert.equal(surface.root.styleProps.get("--spacing"), "4")
})

test("without a context event the card asks the backend without a connection ID", async () => {
  const surface = createSurface()
  await tick()
  assert.equal(surface.actionRequests().length, 0)

  surface.runTimers((delay) => delay >= 1500)
  await tick()
  const requests = surface.actionRequests()
  assert.equal(requests.length, 1)
  assert.deepEqual(plain(requests[0]?.input), { kind: "object", object: {} })
})
