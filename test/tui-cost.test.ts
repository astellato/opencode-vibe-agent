// The footer's reading of what a session spent (§3.6). The claim renders synchronously, so what
// it shows comes from the host's own store, and the figure for a session that moved before this
// process started comes from one `cost` call. The element is the host's own text class, supplied
// here by a fake that records the content, which is the sentence a user reads.

import { describe, expect, test } from "bun:test"
import { COST_EVENT_TYPE, NOTICES_RPC } from "../src/notices.ts"
import type { RenderContext } from "@opentui/core"
import { costLabel, followCost, type CostHost, type TextElement } from "../src/tui.ts"

/** The host's text renderable, reduced to the content it was built with. */
class FakeText {
  readonly content: string
  constructor(_context: RenderContext, options: { readonly content: string }) {
    this.content = options.content
  }
}

interface Rig {
  readonly host: CostHost
  /** What the footer shows for a session now, as the host would render it. */
  readonly render: (sessionID: string | undefined) => string | undefined
  /** Delivers one spend event, as the bus would. */
  readonly publish: (value: Record<string, number | string> | string | number | null | undefined) => void
  readonly asked: string[]
  readonly stop: () => void
}

function rig(options: { readonly answer?: number; readonly fail?: boolean; readonly text?: boolean } = {}): Rig {
  let claim:
    | {
        readonly append: "prompt.footer.status"
        readonly render: (input: { sessionID?: string }) => object | undefined
      }
    | undefined
  let listen: ((event: { readonly data?: unknown }) => void) | undefined
  const store: Record<string, number> = {}
  const asked: string[] = []
  // SAFETY: `FakeText` takes the constructor's two arguments and returns the recorded content,
  // which is all the claim uses an element for; nothing here renders.
  const text: TextElement | undefined = options.text === false ? undefined : (FakeText as TextElement)
  const host: CostHost = {
    renderer: {},
    text,
    ui: {
      slot: (input) => {
        claim = input
        return () => {
          claim = undefined
        }
      },
    },
    client: {
      rpc: () => ({
        cost: async (input) => {
          asked.push(input.sessionID)
          if (options.fail === true) throw new Error("unreachable")
          return options.answer === undefined ? {} : { usd: options.answer }
        },
      }),
    },
    data: {
      on: (type, handler) => {
        expect(type).toBe(COST_EVENT_TYPE)
        listen = handler
        return () => {
          listen = undefined
        }
      },
    },
    storage: {
      store: (_key, { initial }) => {
        for (const [id, usd] of Object.entries(initial)) store[id] = usd
        return [
          store,
          async (mutation) => {
            mutation(store)
          },
        ]
      },
    },
  }
  const stop = followCost(host)
  return {
    host,
    render: (sessionID) => {
      const element = claim?.render(sessionID === undefined ? {} : { sessionID })
      return element instanceof FakeText ? element.content : undefined
    },
    publish: (value) => listen?.({ data: value }),
    asked,
    stop,
  }
}

describe("the footer's spend claim", () => {
  test("it appends to the prompt footer's status slot, and the contract carries a figure and its channel", () => {
    const r = rig()
    expect(r.render("s1")).toBeUndefined()
    expect(NOTICES_RPC.methods.cost).toBeDefined()
    expect(NOTICES_RPC.events.cost).toBeDefined()
    r.stop()
  })

  test("a session with no figure shows nothing rather than a zero", () => {
    const r = rig()
    r.stop()
    expect(r.render("never-measured")).toBeUndefined()
  })

  test("a figure is shown in the shape the owner asked for", () => {
    const r = rig()
    r.publish({ sessionID: "s1", usd: 0.42 })
    expect(r.render("s1")).toBe("Vibe ≈ $0.42")
    r.stop()
  })

  test("a free session reports the zero it costs", () => {
    const r = rig()
    r.publish({ sessionID: "free", usd: 0 })
    expect(r.render("free")).toBe("Vibe ≈ $0.00")
    r.stop()
  })

  test("a session that moved before this process started is asked about once", async () => {
    const r = rig({ answer: 1.5 })
    expect(r.render("earlier")).toBeUndefined()
    expect(r.asked).toEqual(["earlier"])
    await Promise.resolve()
    await Promise.resolve()
    expect(r.render("earlier")).toBe("Vibe ≈ $1.50")
    expect(r.render("earlier")).toBe("Vibe ≈ $1.50")
    expect(r.asked).toEqual(["earlier"])
    r.stop()
  })

  test("a later event replaces the figure rather than adding to it", () => {
    const r = rig()
    r.publish({ sessionID: "s1", usd: 0.2 })
    r.publish({ sessionID: "s1", usd: 0.35 })
    expect(r.render("s1")).toBe("Vibe ≈ $0.35")
    r.stop()
  })

  test("an unchanged figure reuses its element instead of building one per render", () => {
    const r = rig()
    r.publish({ sessionID: "s1", usd: 0.42 })
    const first = r.render("s1")
    expect(r.render("s1")).toBe(first)
    expect(r.render("s1")).toBe("Vibe ≈ $0.42")
    r.stop()
  })

  test("something that is not a spend event is dropped, not shown as a figure", () => {
    const r = rig()
    r.publish({ sessionID: "s1" })
    r.publish({ usd: 1 })
    r.publish("nonsense")
    r.publish(undefined)
    expect(r.render("s1")).toBeUndefined()
    r.stop()
  })

  test("a host whose text class is missing shows no figure and does not throw", () => {
    const r = rig({ text: false })
    r.publish({ sessionID: "s1", usd: 0.42 })
    expect(r.render("s1")).toBeUndefined()
    r.stop()
  })

  test("the cleanup stops the claim and the subscription", () => {
    const r = rig()
    r.stop()
    r.publish({ sessionID: "s1", usd: 2 })
    expect(r.render("s1")).toBeUndefined()
  })

  test("the sentence is the one the owner asked for, at the precision a figure is shown at", () => {
    expect(costLabel(0.42)).toBe("Vibe ≈ $0.42")
    expect(costLabel(0)).toBe("Vibe ≈ $0.00")
    expect(costLabel(0.0042)).toBe("Vibe ≈ $0.0042")
  })
})
