// The Mistral API price list, as models.dev publishes it on OpenCode's `mistral` provider
// (ARCHITECTURE §3.6).
//
// Used for one purpose: turning Vibe's cumulative token counters into an API-equivalent dollar
// figure for a runtime that reports no charge of its own. It is a second-best reading by
// construction — the reconstruction prices every call at today's rate, while the account was
// billed at whatever rate applied — so it is consulted only when the runtime says nothing, and
// nothing at all is reported when it has no price for the model.
//
// Nothing is inferred. An id the provider does not list, an id several listings claim at
// different prices, and a model whose only price is tiered all mean "not priced" rather than a
// guess (the same rule `limits.ts` states for context windows). No alias is invented: the host's
// table and the runtime's catalogue are two vendors' naming schemes, and a resemblance between
// them is not evidence that a rate applies.

import { Option, Schema } from "effect"
import type { Price } from "./cost.ts"

/** A price lookup: the API-equivalent rate for a model, or `undefined` when it is not published. */
export interface Prices {
  price(modelID: string): Price | undefined
}

const NOTHING: Prices = { price: () => undefined }

/**
 * One entry of a model's models.dev `cost` list: a rate per million tokens for fresh input,
 * cached input and output. `tier` is decoded only so a tiered entry can be told apart from a base
 * price — its rate applies above the tier's size, and a cumulative counter cannot say which calls
 * crossed it.
 */
const ENTRY = Schema.Struct({
  input: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  output: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  cache: Schema.Struct({
    read: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  tier: Schema.optional(Schema.Unknown),
})

const COSTS = Schema.Array(ENTRY)

export interface PricingInput {
  /**
   * The `mistral` provider's models, as `editor.get(Provider.ID.make("mistral"))` reports them in
   * the provider transform. Absent — no such provider, or one with no models — means nothing is
   * priced, which is the ordinary case for a host that has never configured Mistral.
   */
  readonly models?: ReadonlyMap<string, { readonly cost?: ReadonlyArray<unknown> }> | undefined
}

/**
 * The price table, from the provider record.
 *
 * The first entry of a model's `cost` list is its base price: models.dev's other entries are
 * context-length tiers, so a model whose only price is tiered stays unpriced. A base price that is
 * malformed or zero leaves the model unpriced too, because a zero here would report a session as
 * free rather than as unmeasured.
 */
export function readPrices(input: PricingInput = {}): Prices {
  const models = input.models
  if (models === undefined) return NOTHING
  const byID = new Map<string, Price>()
  for (const [id, model] of models) {
    if (id.length === 0) continue
    const price = base(model?.cost)
    if (price !== undefined) byID.set(id, price)
  }
  if (byID.size === 0) return NOTHING
  return {
    price: (modelID) => byID.get(modelID),
  }
}

/** The base price of one model, or `undefined` when the list does not establish one. */
function base(costs: ReadonlyArray<unknown> | undefined): Price | undefined {
  const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(COSTS)(costs))
  const first = decoded?.[0]
  if (first === undefined || first.tier !== undefined) return undefined
  const price: Price = { input: first.input, output: first.output, cacheRead: first.cache.read }
  if (price.input === 0 && price.output === 0 && price.cacheRead === 0) return undefined
  return price
}
