// What a session spent, in USD (ARCHITECTURE §3.6).
//
// The rules under test are the ones a wrong answer would be expensive for: which field is
// believed, what a restarting meter does to the total, and what "nothing to report" means.

import { describe, expect, test } from "bun:test"
import {
  NOTHING,
  advance,
  apiEquiv,
  costFromUpdate,
  format,
  isFree,
  round,
} from "../src/model/cost.ts"
import { readPrices } from "../src/model/pricing.ts"

describe("costFromUpdate", () => {
  test("reads the ACP Cost the runtime reports", () => {
    expect(costFromUpdate({ cost: { amount: 1.25, currency: "USD" } })).toBe(1.25)
  })

  test("an update without a cost says nothing rather than zero", () => {
    expect(costFromUpdate({})).toBeUndefined()
    expect(costFromUpdate({ cost: undefined })).toBeUndefined()
  })

  test("a currency this total cannot hold is no reading", () => {
    expect(costFromUpdate({ cost: { amount: 1.25, currency: "EUR" } })).toBeUndefined()
    expect(costFromUpdate({ cost: { amount: 1.25 } })).toBeUndefined()
  })

  test("a malformed amount is no reading, never a negative or a NaN", () => {
    expect(costFromUpdate({ cost: { amount: -1, currency: "USD" } })).toBeUndefined()
    expect(costFromUpdate({ cost: { amount: Number.NaN, currency: "USD" } })).toBeUndefined()
    expect(costFromUpdate({ cost: { amount: Number.POSITIVE_INFINITY, currency: "USD" } })).toBeUndefined()
    expect(costFromUpdate({ cost: { amount: "1.25", currency: "USD" } })).toBeUndefined()
    expect(costFromUpdate({ cost: 1.25 })).toBeUndefined()
    expect(costFromUpdate({ cost: [] })).toBeUndefined()
    expect(costFromUpdate({ cost: null })).toBeUndefined()
  })

  test("a reported zero is a reading: the session spent nothing so far", () => {
    expect(costFromUpdate({ cost: { amount: 0, currency: "USD" } })).toBe(0)
  })
})

describe("apiEquiv", () => {
  const price = { input: 3, output: 15, cacheRead: 0.3 }

  test("prices fresh input, cached input and output at their own rates", () => {
    // 1000 fresh at $3/M + 9000 cached at $0.3/M + 2000 out at $15/M
    expect(apiEquiv({ input: 10_000, cached: 9_000, output: 2_000 }, price)).toBeCloseTo(
      (1_000 * 3 + 9_000 * 0.3 + 2_000 * 15) / 1_000_000,
      12,
    )
  })

  test("an absent counter prices as zero, not as a guess", () => {
    expect(apiEquiv({}, price)).toBe(0)
    expect(apiEquiv({ input: 1_000 }, price)).toBeCloseTo(3_000 / 1_000_000, 12)
  })

  test("a cached count above the prompt cannot price input negatively", () => {
    expect(apiEquiv({ input: 100, cached: 5_000, output: 0 }, price)).toBeCloseTo((100 * 0.3) / 1_000_000, 12)
  })
})

describe("isFree", () => {
  test("only the free variant is free", () => {
    expect(isFree("zai-glm-5-3-flash-vibe-free")).toBe(true)
    expect(isFree("zai-glm-5-3-flash")).toBe(false)
    expect(isFree("deepseek-v4-1-flash-1017")).toBe(false)
  })
})

describe("advance", () => {
  test("the first reading is the whole meter", () => {
    expect(advance(NOTHING, 0.4)).toEqual({ usd: 0.4, reading: 0.4 })
  })

  test("a later reading adds only its rise", () => {
    const first = advance(NOTHING, 0.4)
    expect(advance(first, 0.55)).toEqual({ usd: 0.55, reading: 0.55 })
    expect(advance(advance(first, 0.55), 1)).toEqual({ usd: 1, reading: 1 })
  })

  test("a repeated reading adds nothing", () => {
    const spend = advance(NOTHING, 0.4)
    expect(advance(spend, 0.4)).toBe(spend)
  })

  test("a reading below the last one is a restarted meter, not a refund", () => {
    const spend = advance(NOTHING, 0.9)
    expect(advance(spend, 0.1)).toEqual({ usd: 1, reading: 0.1 })
    expect(advance(advance(spend, 0.1), 0.15)).toEqual({ usd: 1.05, reading: 0.15 })
  })

  test("a measurement that arrived with nothing is not a measurement", () => {
    const spend = advance(NOTHING, 0.4)
    expect(advance(spend, undefined)).toBe(spend)
    expect(advance(spend, Number.NaN)).toBe(spend)
    expect(advance(spend, -1)).toBe(spend)
  })

  test("a late update that arrives after the turn moved on still advances the meter", () => {
    // Vibe sends `usage_update` fire-and-forget, so the last snapshot of a turn can land after
    // the answer. It is still the session's newest reading.
    let spend = advance(NOTHING, 0.2)
    spend = advance(spend, 0.3)
    spend = advance(spend, 0.35)
    expect(spend).toEqual({ usd: 0.35, reading: 0.35 })
  })
})

describe("round and format", () => {
  test("a sum of decimals is shown at the precision it is shown in", () => {
    expect(round(0.1 + 0.2)).toBe(0.3)
    expect(format(0.1 + 0.2)).toBe("$0.30")
  })

  test("a spend too small for two places is shown at four rather than as free", () => {
    expect(format(0.0042)).toBe("$0.0042")
    expect(format(0.42)).toBe("$0.42")
    expect(format(4.2)).toBe("$4.20")
  })

  test("a session that has spent nothing reads as a figure, not as an absence", () => {
    expect(format(0)).toBe("$0.00")
  })

  test("a total past a million says so instead of printing an exponent", () => {
    // A runtime prices its own turn, so a reported charge is not bounded by anything this
    // plugin checked: `$1e+308` is what `toFixed` does with it, and it reads as a bug.
    expect(format(1e308)).toBe(">$1M")
    expect(format(1_000_000)).toBe(">$1M")
    expect(format(999_999.999)).toBe(">$1M")
    expect(format(999_999.99)).toBe("$999999.99")
  })
})

describe("readPrices", () => {
  const model = (input: number, output: number, read: number, extra: { tier?: { type: string; size: number } } = {}) => ({
    cost: [{ input, output, cache: { read, write: 0 }, ...extra }],
  })

  test("an exact id is priced from the provider's own table", () => {
    const prices = readPrices({ models: new Map([["mistral-large-4-0", model(2, 6, 0.2)]]) })
    expect(prices.price("mistral-large-4-0")).toEqual({ input: 2, output: 6, cacheRead: 0.2 })
  })

  test("an id the provider does not list is not priced", () => {
    const prices = readPrices({ models: new Map([["mistral-large-4-0", model(2, 6, 0.2)]]) })
    expect(prices.price("something-else")).toBeUndefined()
  })

  test("no provider at all prices nothing", () => {
    expect(readPrices().price("mistral-large-4-0")).toBeUndefined()
    expect(readPrices({ models: new Map() }).price("mistral-large-4-0")).toBeUndefined()
  })

  test("a zero base price leaves the model unpriced rather than free", () => {
    const prices = readPrices({ models: new Map([["free-ish", model(0, 0, 0)]]) })
    expect(prices.price("free-ish")).toBeUndefined()
  })

  test("a tiered entry is not a base price", () => {
    const tiered = new Map([["tiered", model(2, 6, 0.2, { tier: { type: "context", size: 128_000 } })]])
    expect(readPrices({ models: tiered }).price("tiered")).toBeUndefined()
  })

  test("a missing field leaves the model unpriced instead of half priced", () => {
    const noCache = readPrices({ models: new Map([["x", { cost: [{ input: 2, output: 6 }] }]]) })
    expect(noCache.price("x")).toBeUndefined()
    const noOutput = readPrices({ models: new Map([["x", { cost: [{ input: 2, cache: { read: 0.2 } }] }]]) })
    expect(noOutput.price("x")).toBeUndefined()
  })

  test("no alias is invented between two vendors' naming schemes", () => {
    const prices = readPrices({ models: new Map([["zai-glm-5-3-flash", model(1, 3, 0.1)]]) })
    expect(prices.price("zai-glm-5-3-flash-vibe-free")).toBeUndefined()
  })
})
