// What one Vibe session spent, in USD (ARCHITECTURE §3.6).
//
// OpenCode prices a turn from its model's `cost` list, which this plugin deliberately leaves
// empty: the only input an AI SDK provider can price is the final internal call's prompt, while
// one Vibe turn makes many calls, so a published rate would state a number several times too
// low, and faking the tokens to make it add up would corrupt the context meter. So the figure is
// kept here instead, in the session row, and read back by whatever shows it.
//
// Two readings are added up, in this order of authority:
//
// 1. `usage_update.cost` — the session's cumulative charge in USD, priced by Vibe itself at the
//    active model's own rates (`vibe/acp/agent.py:1916-1924`). The allowance is billed like the
//    API, so this is the figure the host would show if it could take one.
// 2. Vibe's cumulative token counters times the Mistral API price for that model, read from
//    models.dev. Used only when the runtime reports no charge.
//
// Both are cumulative for the Vibe session, so both are turned into a total the same way: a
// reading lower than the last one is a meter that restarted, and that reading — never a negative
// delta — is what the session spent since.
//
// A `-vibe-free` model costs nothing and says so; a model with no published price reports nothing
// at all rather than a guess.

import { Option, Schema } from "effect"
import type { Counts, Update } from "./convert.ts"

/**
 * A model's API price, in USD per million tokens, as models.dev publishes it on the provider's
 * model. The three figures are priced separately because cached input is billed differently from
 * fresh input, and reading a cached prompt as fresh would overstate a long session by a lot.
 */
export interface Price {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
}

/**
 * Where a session's spend stands: the dollars accumulated so far and the cumulative reading that
 * produced them, kept so the next reading can be turned into a delta without storing the raw one.
 *
 * `reading` is a reading, not a total: after a meter restart it is lower than `usd`.
 */
export interface Spend {
  readonly usd: number
  readonly reading: number
}

/** A session's spend before anything measured one. */
export const NOTHING: Spend = { usd: 0, reading: 0 }

/** The suffix a model id carries when the runtime reports it as free of charge. */
const FREE_SUFFIX = "-vibe-free"

/**
 * The ACP `Cost` a `usage_update` may carry: a cumulative amount and its ISO 4217 currency
 * (`acp/schema.py:1587-1591`, `amount` = "Total cumulative cost for session").
 *
 * Vibe sends nothing in place of it while the session has spent nothing
 * (`vibe/acp/agent.py:1920-1924`), so an update without one is not a reading of zero — it is no
 * reading, which is what makes a first charge the whole meter rather than a delta from an
 * invented baseline.
 */
const CHARGE = Schema.Struct({
  amount: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  currency: Schema.Literals(["USD"]),
})

/** The field of a `usage_update` that carries it, decoded so a malformed bag costs nothing. */
const UPDATE = Schema.Struct({ cost: Schema.optional(CHARGE) })

/**
 * What a `usage_update` says this session has spent, or `undefined` when it says nothing this
 * plugin can add up: no `cost` field, a field that is not a `Cost`, a negative or non-finite
 * amount, or a currency other than USD. One total cannot be two currencies, so a reading in
 * another one is left out rather than converted at a rate nothing here knows.
 */
export function costFromUpdate(update: Update): number | undefined {
  return Option.getOrUndefined(Schema.decodeUnknownOption(UPDATE)(update))?.cost?.amount
}

/** What one request's charge would be at a model's API price, from cumulative counters. */
export function apiEquiv(counts: Counts, price: Price): number {
  // Vibe's `promptTokens` counts every prompt in full, cached reads included, so the part billed
  // at the input rate is the prompt minus what came out of the cache. A cached count above the
  // prompt is a counter this build cannot read, and it is clamped rather than priced negatively.
  const prompt = Math.max(0, counts.input ?? 0)
  const cached = Math.min(prompt, Math.max(0, counts.cached ?? 0))
  const output = Math.max(0, counts.output ?? 0)
  return ((prompt - cached) * price.input + cached * price.cacheRead + output * price.output) / 1_000_000
}

/** Whether a model is the free one, whose allowance costs nothing. */
export function isFree(modelID: string): boolean {
  return modelID.endsWith(FREE_SUFFIX)
}


/**
 * A session's spend after one more cumulative reading.
 *
 * A reading at or above the last one adds the difference. A reading *below* it is a meter that
 * restarted — a Vibe session reopened or replaced under one OpenCode session — and then the
 * whole reading is what ran since, because a turn is never a negative charge. Only a reading that
 * measured something moves the total; a later update that repeats an earlier one adds nothing.
 */
export function advance(spend: Spend, reading: number | undefined): Spend {
  if (reading === undefined || !Number.isFinite(reading) || reading < 0) return spend
  if (reading === spend.reading) return spend
  return { usd: spend.usd + (reading < spend.reading ? reading : reading - spend.reading), reading }
}

/**
 * A spend to the precision a figure is shown at. Binary floating point puts a sum of decimals a
 * hair off (`0.1 + 0.2` is not `0.3`), so a total is rounded before it is shown or compared.
 */
export function round(usd: number, places = 2): number {
  return Number(usd.toFixed(places))
}

/** The largest total a footer prints. Past it the figure is stated as past the mark. */
const CEILING = 1_000_000

/**
 * The sentence a surface shows. Two places are enough for pocket change and four for a session
 * that has barely started, so a spend too small to read at two places is shown at four instead of
 * as `$0.00`, which would say the session was free.
 *
 * A runtime prices its own charge, so the figure is not bounded by anything this plugin measured:
 * `toFixed` prints whatever a float holds, and a session reading `$1e+308` misreports a charge as
 * a defect in the view. A million is more than a session spends, so past it the figure says only
 * that the meter is beyond the mark.
 */
export function format(usd: number): string {
  const rounded = round(usd, 2)
  if (rounded >= CEILING) return ">$1M"
  return `$${rounded === 0 && usd > 0 ? round(usd, 4).toFixed(4) : rounded.toFixed(2)}`
}
