// Context windows from Vibe's own catalogue (ARCHITECTURE §3.7).
//
// ACP publishes no window, so this file is the only place a real one comes from.
// Every rule here is about refusing to guess: an absent model, an unknown shape, a
// non-integer size and an alias claimed by two different windows all stay unknown,
// and OpenCode's default stands.

import { describe, expect, test } from "bun:test"
import { outputLimits, parseLimits, readLimits } from "../src/model/limits.ts"

function cache(models: unknown[]): string {
  return JSON.stringify({ abc123: { stored_at_timestamp: 1_795_953_523, payload: { models } } })
}

const MODELS = [
  { id: "mistral-large-4-0", aliases: ["mistral-large-4"], max_context_length: 1_048_576 },
  { id: "mistral-medium-latest", aliases: ["mistral-medium"], max_context_length: 262_144 },
  { id: "zai-glm-5-3-flash", aliases: [], max_context_length: 1_048_576 },
  { id: "zai-glm-5-3-flash-vibe-free", aliases: ["zai-glm-5-3"], max_context_length: 262_144 },
]

describe("the model's own image capability", () => {
  const CAPS = [
    { id: "sees-images", capabilities: { vision: true } },
    { id: "text-only", capabilities: { vision: false } },
    { id: "silent" },
    { id: "odd", capabilities: { vision: "yes" } },
    { id: "aliased", aliases: ["friendly-name"], capabilities: { vision: false } },
    { id: "window-only", max_context_length: 1_024 },
    { id: "vision-only", capabilities: { vision: true } },
  ]

  test("a model's own entry answers for it, both ways round", () => {
    const limits = parseLimits(cache(CAPS))
    expect(limits.vision("sees-images")).toBe(true)
    // The runtime advertises one answer for all its models, so a model that says no
    // is the case this exists for: `zai-glm-5-3` is exactly that.
    expect(limits.vision("text-only")).toBe(false)
  })

  test("silence is unknown, not a restriction", () => {
    const limits = parseLimits(cache(CAPS))
    expect(limits.vision("silent")).toBeUndefined()
    expect(limits.vision("not-in-the-catalogue")).toBeUndefined()
    // A value that is not a boolean is not a claim either.
    expect(limits.vision("odd")).toBeUndefined()
  })

  test("an alias answers only when exactly one entry claims it", () => {
    const limits = parseLimits(cache(CAPS))
    expect(limits.vision("friendly-name")).toBe(false)
    const contested = parseLimits(
      cache([
        { id: "a", aliases: ["shared"], capabilities: { vision: true } },
        { id: "b", aliases: ["shared"], capabilities: { vision: false } },
      ]),
    )
    expect(contested.vision("shared")).toBeUndefined()
  })

  test("two entries disagreeing about one id make it unknown", () => {
    const limits = parseLimits(
      cache([
        { id: "twice", capabilities: { vision: true } },
        { id: "twice", capabilities: { vision: false } },
      ]),
    )
    expect(limits.vision("twice")).toBeUndefined()
  })

  test("the window and the capability are independent facts", () => {
    const limits = parseLimits(cache(CAPS))
    // A window without a capability still gives the window.
    expect(limits.context("window-only")).toBe(1_024)
    expect(limits.vision("window-only")).toBeUndefined()
    // A capability without a window still gives the capability.
    expect(limits.vision("vision-only")).toBe(true)
    expect(limits.context("vision-only")).toBeUndefined()
  })
})

describe("the model catalogue", () => {
  test("a model's own id gives its window", () => {
    const limits = parseLimits(cache(MODELS))
    expect(limits.context("mistral-large-4-0")).toBe(1_048_576)
    expect(limits.context("mistral-medium-latest")).toBe(262_144)
  })

  test("an id that is also another entry's alias keeps its own window", () => {
    // `zai-glm-5-3-flash` is the metered model's id and the free variant's alias:
    // the exact id wins, so the larger window is not silently replaced.
    const limits = parseLimits(
      cache([...MODELS, { id: "metered", aliases: ["zai-glm-5-3-flash"], max_context_length: 524_288 }]),
    )
    expect(limits.context("zai-glm-5-3-flash")).toBe(1_048_576)
  })

  test("an alias is used only when one window claims it", () => {
    const limits = parseLimits(
      cache([
        { id: "a", aliases: ["shared"], max_context_length: 1_048_576 },
        { id: "b", aliases: ["shared"], max_context_length: 262_144 },
      ]),
    )
    expect(limits.context("shared")).toBeUndefined()
  })

  test("an exact id two entries disagree about is unknown, not the last one", () => {
    // The rule is the documented one: an exact id claimed twice with conflicting
    // windows is not established, and it must not borrow the alias's answer either.
    const limits = parseLimits(
      cache([
        { id: "twin", aliases: [], max_context_length: 1_048_576 },
        { id: "twin", aliases: ["twin-alias"], max_context_length: 262_144 },
        { id: "other", aliases: ["twin"], max_context_length: 524_288 },
      ]),
    )
    expect(limits.context("twin")).toBeUndefined()
    // The alias of a model whose own entry was rejected is still its own claim.
    expect(limits.context("twin-alias")).toBe(262_144)
  })

  test("an exact id claimed twice with the same window is not a conflict", () => {
    const limits = parseLimits(
      cache([
        { id: "twin", max_context_length: 1_048_576 },
        { id: "twin", max_context_length: 1_048_576 },
      ]),
    )
    expect(limits.context("twin")).toBe(1_048_576)
  })

  test("a model the catalogue does not list stays unknown", () => {
    const limits = parseLimits(cache(MODELS))
    expect(limits.context("some-new-model")).toBeUndefined()
  })

  test("an unusable size is not a window", () => {
    const limits = parseLimits(
      cache([
        { id: "float", max_context_length: 1_048_576.5 },
        { id: "zero", max_context_length: 0 },
        { id: "negative", max_context_length: -1 },
        { id: "string", max_context_length: "1048576" },
        { id: "missing" },
      ]),
    )
    for (const id of ["float", "zero", "negative", "string", "missing"]) expect(limits.context(id)).toBeUndefined()
  })

  test("a document with no catalogue in it yields no limits", () => {
    for (const text of ["", "not json", "[]", "null", "{}", JSON.stringify({ k: { payload: {} } })]) {
      expect(parseLimits(text).context("mistral-large-4-0")).toBeUndefined()
    }
  })

  test("a missing or unreadable file yields no limits, never a failure", () => {
    const missing = readLimits({ home: "/nonexistent-vibe-home" })
    expect(missing.context("mistral-large-4-0")).toBeUndefined()
    const unreadable = readLimits({
      home: "/anywhere",
      read: () => {
        throw new Error("EACCES")
      },
    })
    expect(unreadable.context("mistral-large-4-0")).toBeUndefined()
  })

  test("it reads the catalogue in the Vibe home it is given", () => {
    const seen: string[] = []
    const limits = readLimits({
      env: { VIBE_HOME: "/custom/vibe" } as NodeJS.ProcessEnv,
      read: (path) => {
        seen.push(path)
        return cache(MODELS)
      },
    })
    expect(limits.context("mistral-medium-latest")).toBe(262_144)
    // `VIBE_HOME` is Vibe's own override, so it is honoured over `~/.vibe`.
    expect(seen[0]!.replace(/\\/g, "/")).toBe("/custom/vibe/model_catalog_cache.json")
  })
})

describe("the aliases Vibe's catalogue lists", () => {
  test("a model answers with the names it is published under, and nothing else", () => {
    const limits = parseLimits(cache(MODELS))
    expect(limits.aliases("mistral-large-4-0")).toEqual(["mistral-large-4"])
    // A model with no aliases is not a model with an unknown list.
    expect(limits.aliases("zai-glm-5-3-flash")).toEqual([])
    expect(limits.aliases("not-in-the-catalogue")).toEqual([])
  })

  test("two entries for one id contribute both their lists rather than a conflict", () => {
    // Which names a model is published under is not something two entries can disagree
    // about the way they disagree about a window, so nothing is lost by keeping both.
    const limits = parseLimits(
      cache([
        { id: "twin", aliases: ["first"] },
        { id: "twin", aliases: ["second"] },
      ]),
    )
    expect([...limits.aliases("twin")].sort()).toEqual(["first", "second"])
  })

  test("an unusable document names no alias", () => {
    expect(parseLimits("not json").aliases("mistral-large-4-0")).toEqual([])
    expect(readLimits({ home: "/nonexistent-vibe-home" }).aliases("mistral-large-4-0")).toEqual([])
  })
})

describe("the output caps OpenCode's own mistral catalogue states", () => {
  /** One models.dev row, as the provider record hands it over. */
  function published(rows: Record<string, number>) {
    return new Map(Object.entries(rows).map(([id, output]) => [id, { limit: { output } }]))
  }

  /** Rows as host data really arrives, so the reader's own judgement is what is measured. */
  function rawRows(rows: Array<[string, unknown]>) {
    const map = new Map(rows)
    // SAFETY: every row here is a shape a catalogue can actually hold and none of it is
    // validated, because validating it is exactly what `outputLimits` is being tested for.
    return map as Map<string, { limit: { output: number } }>
  }

  /** Vibe's own aliases, as `parseLimits` would answer them. */
  function aliasesOf(map: Record<string, readonly string[]>) {
    return { aliases: (modelID: string) => map[modelID] ?? [] }
  }

  const MISTRAL = published({
    "mistral-large-4": 262_144,
    "mistral-medium-latest": 262_144,
    "zai-glm-5-3": 131_072,
    "zai-glm-5-3-flash": 131_072,
    "deepseek-v4-1-flash-1017": 128_000,
    // A speech model states zero, which is "no output tokens", not a cap to publish.
    "voxtral-mini-latest": 0,
  })
  const ALIASES = aliasesOf({
    "mistral-large-4-0": ["mistral-large-4"],
    "zai-glm-5-3-flash-vibe-free": ["zai-glm-5-3-flash"],
  })

  test("an exact id answers with its own cap", () => {
    const output = outputLimits(MISTRAL, ALIASES)
    expect(output("deepseek-v4-1-flash-1017")).toBe(128_000)
    expect(output("mistral-medium-latest")).toBe(262_144)
  })

  test("an alias answers when the exact id is not published", () => {
    // Vibe's own id for the flagship is `mistral-large-4-0`; models.dev sells the same
    // model as `mistral-large-4`.
    const output = outputLimits(MISTRAL, ALIASES)
    expect(output("mistral-large-4-0")).toBe(262_144)
  })

  test("a free model row reuses the cap of the alias it is published under", () => {
    // `zai-glm-5-3-flash-vibe-free` states no cap of its own and the metered model it
    // aliases states 131072, which is the figure the owner accepted for it.
    const output = outputLimits(MISTRAL, ALIASES)
    expect(output("zai-glm-5-3-flash-vibe-free")).toBe(131_072)
  })

  test("an exact id is never replaced by an alias that points elsewhere", () => {
    // The row's own figure wins, and a row that states no usable figure falls through to
    // the alias rather than borrowing a number from a different model.
    const exact = outputLimits(published({ twin: 4_096, other: 8_192 }), aliasesOf({ twin: ["other"] }))
    expect(exact("twin")).toBe(4_096)
    const unusable = outputLimits(published({ twin: 0, other: 8_192 }), aliasesOf({ twin: ["other"] }))
    expect(unusable("twin")).toBe(8_192)
    const nothing = outputLimits(published({ twin: 0 }), aliasesOf({ twin: ["unpublished"] }))
    expect(nothing("twin")).toBeUndefined()
  })

  test("aliases that disagree leave the model unknown", () => {
    const disagreeing = outputLimits(
      published({ one: 4_096, two: 8_192 }),
      aliasesOf({ model: ["one", "two"] }),
    )
    expect(disagreeing("model")).toBeUndefined()
    const agreeing = outputLimits(
      published({ one: 4_096, two: 4_096 }),
      aliasesOf({ model: ["one", "two"] }),
    )
    expect(agreeing("model")).toBe(4_096)
  })

  test("a cap that is zero, negative, fractional or absent is not a cap", () => {
    const output = outputLimits(
      rawRows([
        ["zero", { limit: { output: 0 } }],
        ["negative", { limit: { output: -1 } }],
        ["fraction", { limit: { output: 1_024.5 } }],
        ["nan", { limit: { output: Number.NaN } }],
        ["missing", { limit: {} }],
        ["no-limit", {}],
      ]),
      aliasesOf({}),
    )
    for (const id of ["zero", "negative", "fraction", "nan", "missing", "no-limit"]) {
      expect(output(id)).toBeUndefined()
    }
  })

  test("a model neither catalogue knows answers nothing", () => {
    expect(outputLimits(MISTRAL, ALIASES)("some-new-model")).toBeUndefined()
  })

  test("no mistral provider at all is no cap, never an error", () => {
    // The models.dev plugin is installed and activated before this one, but a host that
    // disabled it answers nothing here and this plugin publishes OpenCode's default.
    for (const absent of [undefined, new Map<string, { limit: { output: number } }>()]) {
      expect(outputLimits(absent, ALIASES)("deepseek-v4-1-flash-1017")).toBeUndefined()
    }
  })

  test("the aliases of a real catalogue reach the caps through their published names", () => {
    // End to end over the shapes both files really hold: Vibe's own aliases come from
    // `parseLimits`, not from a hand-written map.
    const output = outputLimits(MISTRAL, parseLimits(cache(MODELS)))
    expect(output("mistral-large-4-0")).toBe(262_144)
    expect(output("zai-glm-5-3-flash-vibe-free")).toBe(131_072)
    expect(output("deepseek-v4-1-flash-1017")).toBe(128_000)
  })
})
