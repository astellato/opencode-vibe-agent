// Credentials and billing (ARCHITECTURE §5; A3).
//
// Two layers: `decideAllowance`/`requireIdentity` as data, and the session layer,
// which must fail closed *before* any prompt. Nothing here reads or stores a
// credential — the fake reports what Vibe's own `account/read` would.

import { describe, expect, test } from "bun:test"
import { decideAllowance, requireIdentity, Refused } from "../src/acp/sessions.ts"
import { conversation, finish, harness, settleTurn, userPrompt, waitFor, type Harness, type Settled } from "./lib/harness.ts"

/** The budget every admitted fixture carries: literally `paygEnabled: false`. */
const NO_PAYG = { usagePercentage: 12.5, resetAt: "2026-12-01T00:00:00Z", paygEnabled: false }
const CHAT = { status: "ready", plan: { kind: "chat", name: "PRO", title: "Pro" }, apiKey: null, budget: NO_PAYG }

describe("the identity answer", () => {
  test("a local account with an id passes", () => {
    expect(() => requireIdentity({ id: "user-1", workspace: null, organization: null })).not.toThrow()
    expect(() => requireIdentity({ id: "user-1" })).not.toThrow()
  })

  test("a personal account's own workspace and organisation pass (live probe L0 shape)", () => {
    const personal = { id: "u", workspace: { id: "w", name: "n" }, organization: { id: "o", name: "n" } }
    expect(() => requireIdentity(personal)).not.toThrow()
  })

  test("an answer without an identity is refused", () => {
    expect(() => requireIdentity({})).toThrow(/carries no identity/)
    expect(() => requireIdentity({ id: "" })).toThrow(/carries no identity/)
  })
})

describe("the allowance", () => {
  test("a ready chat account with a Vibe key and PAYG off passes", () => {
    expect(() => decideAllowance(CHAT)).not.toThrow()
    expect(() =>
      decideAllowance({ ...CHAT, apiKey: { scope: "vibe" } }),
    ).not.toThrow()
    // An absent `apiKey` is Vibe's own user token, which reads the same plan.
    expect(() => decideAllowance({ ...CHAT, apiKey: undefined })).not.toThrow()
  })

  test("a status other than ready is refused", () => {
    expect(() => decideAllowance({ ...CHAT, status: "unavailable" })).toThrow(/account status/)
    expect(() => decideAllowance({ ...CHAT, status: undefined })).toThrow(/account status/)
  })

  test("a plan other than chat is refused", () => {
    expect(() => decideAllowance({ ...CHAT, plan: { kind: "api" } })).toThrow(/plan kind/)
    expect(() => decideAllowance({ ...CHAT, plan: { kind: "mistral_code" } })).toThrow(/plan kind/)
    expect(() => decideAllowance({ ...CHAT, plan: undefined })).toThrow(/plan kind/)
  })

  test("the organisation-managed Team plan is refused", () => {
    expect(() => decideAllowance({ ...CHAT, plan: { kind: "chat", name: "TEAM", title: "Team" } })).toThrow(
      /managed deployment/,
    )
  })

  test("a credential that is not a Vibe key is refused", () => {
    expect(() => decideAllowance({ ...CHAT, apiKey: { scope: "workspace" } })).toThrow(/scope/)
    expect(() => decideAllowance({ ...CHAT, apiKey: {} })).toThrow(/scope/)
  })

  test("an enabled top-up is followed, not refused: the account's own setting decides", () => {
    expect(() => decideAllowance({ ...CHAT, budget: { ...NO_PAYG, paygEnabled: true } })).not.toThrow()
    // The usage figure is what the session layer reads afterwards, never a refusal here.
    expect(() =>
      decideAllowance({ ...CHAT, budget: { usagePercentage: 140, paygEnabled: true } }),
    ).not.toThrow()
    expect(() => decideAllowance({ ...CHAT, budget: { usagePercentage: 100, paygEnabled: true } })).not.toThrow()
  })

  test("the account must stay readable: no budget view is refused", () => {
    // What the plugin follows is the account's own answer, so an answer it cannot read is
    // still a refusal before any prompt (PR #18's rule, kept).
    expect(() => decideAllowance({ ...CHAT, budget: undefined })).toThrow(/budget view/)
    expect(() => decideAllowance({ ...CHAT, budget: null })).toThrow(/budget view/)
  })

  test("a pay-as-you-go setting that is not a literal boolean is refused, and named", () => {
    expect(() => decideAllowance({ ...CHAT, budget: { ...NO_PAYG, paygEnabled: undefined } })).toThrow(
      /budget\.paygEnabled is absent/,
    )
    // Only a literal boolean says which allowance a turn draws on, so a string is not one.
    expect(() => decideAllowance({ ...CHAT, budget: { ...NO_PAYG, paygEnabled: "false" } })).toThrow(
      /budget\.paygEnabled is "false"/,
    )
    expect(() => decideAllowance({ ...CHAT, budget: { paygEnabled: "no" } })).toThrow(/budget\.paygEnabled is "no"/)
  })

  test("every credential and plan refusal still applies with the top-up on", () => {
    const paid = { ...CHAT, budget: { ...NO_PAYG, paygEnabled: true } }
    expect(() => decideAllowance({ ...paid, status: "unavailable" })).toThrow(/account status/)
    expect(() => decideAllowance({ ...paid, plan: { kind: "api" } })).toThrow(/plan kind/)
    expect(() => decideAllowance({ ...paid, plan: { kind: "chat", name: "TEAM", title: "Team" } })).toThrow(
      /managed deployment/,
    )
    expect(() => decideAllowance({ ...paid, apiKey: { scope: "workspace" } })).toThrow(/scope/)
  })
})

describe("A3 the gate runs before any prompt", () => {
  const refused = [
    ["an absent budget", { ...CHAT, budget: undefined }, /budget view.*after 3 account reads/, 3],
    ["an invalid budget shape", { ...CHAT, budget: "invalid" }, /budget view is a shape/, 1],
    ["a malformed budget", { ...CHAT, budget: { paygEnabled: "no" } }, /budget\.paygEnabled/, 1],
    ["an API plan", { ...CHAT, plan: { kind: "api" }, budget: undefined }, /plan kind/, 1],
    ["an unavailable account", { ...CHAT, status: "unavailable", budget: undefined }, /account status/, 1],
    ["a namespace key", { ...CHAT, apiKey: { scope: "workspace" }, budget: undefined }, /scope/, 1],
  ] as const

  for (const [name, account, message, reads] of refused) {
    test(`${name} never reaches a prompt`, async () => {
      const h = harness({ account, turns: [[{ text: "must not run" }]] })
      const result = await h.settle({ prompt: userPrompt("go") })
      expect(result.error).toBeInstanceOf(Refused)
      expect(String((result.error as Error).message)).toMatch(message)
      // The gate is what stopped it: the session opened, nothing was prompted.
      expect(h.prompts()).toHaveLength(0)
      expect(h.entries("recv").filter((entry) => entry.method === "_account/read")).toHaveLength(reads)
      await h.dispose()
    })
  }

  test("a retry can recover a missing budget without repeating the identity check", async () => {
    const h = harness({
      accountByRead: [{ ...CHAT, budget: undefined }, CHAT],
      turns: [[{ text: "ok" }]],
    })
    try {
      const result = await h.settle({ prompt: userPrompt("go") })
      expect(result.error).toBeUndefined()
      const readsAndPrompt = h.entries("recv").map((entry) => entry.method).filter(
        (method) => method === "_identity/read" || method === "_account/read" || method === "session/prompt",
      )
      expect(readsAndPrompt).toEqual(["_identity/read", "_account/read", "_account/read", "session/prompt", "_account/read"])
    } finally {
      await h.dispose()
    }
  })

  test("a managed deployment never reaches a prompt", async () => {
    const h = harness({ account: { ...CHAT, plan: { kind: "chat", name: "TEAM", title: "Team" } }, turns: [[{ text: "no" }]] })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(String((result.error as Error).message)).toMatch(/managed deployment/)
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  // The two shapes a §5 refusal travels in: a read that threw, and a gate that decided. Both are
  // the stream error the turn dies on, and both are one line in the log — with the marker
  // `Notifier` composes, not the one the sentence already carries.
  for (const [name, script, expected] of [
    ["a read that threw", { failIdentity: true }, "vibe-agent: the credential check failed, so the request is refused ("],
    ["a gate that decided", { account: { ...CHAT, status: "unavailable" } }, "vibe-agent: Vibe reports the account status "],
  ] as const) {
    test(`${name} reports one line without repeating the sentence's marker`, async () => {
      const h = harness({ ...script, turns: [[{ text: "no" }]] })
      const result = await h.settle({ prompt: userPrompt("go") })

      expect(h.notified).toHaveLength(1)
      const [reported] = h.notified
      expect(reported?.level).toBe("error")
      // The sentence is §5's refusal, unchanged: the stream error the turn dies on.
      expect(reported?.message.startsWith(expected)).toBe(true)
      // And the line is that sentence minus the marker `Notifier` composes, so it appears once.
      expect(reported?.options).toEqual({ line: reported?.message.slice("vibe-agent: ".length) })
      expect(result.error).toBeInstanceOf(Refused)
      await h.dispose()
    })
  }

  test("an identity read that fails is a refusal, not a default", async () => {
    const h = harness({ failIdentity: true, turns: [[{ text: "no" }]] })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(String((result.error as Error).message)).toMatch(/credential check failed/)
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("an account read that fails is a refusal, not a default", async () => {
    const h = harness({ failAccount: true, turns: [[{ text: "no" }]] })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(String((result.error as Error).message)).toMatch(/credential check failed/)
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("a model switch pushed during the account read refuses the turn and drops the attestation", async () => {
    const h = harness({
      models: [
        { id: "test-model", name: "Test", thinking: ["low"] },
        { id: "other", name: "Other", thinking: ["low"] },
      ],
      switchOnAccount: "other",
      turns: [[{ text: "must not run" }]],
    })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeDefined()
    expect(String((result.error as Error).message)).toMatch(/model/)
    // The account answer described a model other than the one that would run.
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("the gate is read once per session and again after a model change", async () => {
    const h = harness({
      models: [
        { id: "test-model", name: "Test", thinking: ["low"] },
        { id: "other", name: "Other", thinking: ["low"] },
      ],
      turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]],
    })
    // The gate's own decisions, which the wire count cannot separate from the follow read
    // every turn makes afterwards (§5).
    const checks = (): number => h.events.filter((event) => event.event === "allowance.checked").length
    await settleTurn(h.sessions, { prompt: userPrompt("one") })
    expect(checks()).toBe(1)
    // A later turn on the same model reuses the answer it already checked.
    await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(checks()).toBe(1)
    // An effective model change re-reads it.
    await settleTurn(h.sessions, { prompt: conversation("one", "two", "three"), model: "other" })
    expect(checks()).toBe(2)
    // Two gate reads and one follow read per turn: the allowance is read again after the turn
    // that spent it, and that reading never stands in for the gate.
    expect(h.entries("recv").filter((entry) => entry.method === "_account/read")).toHaveLength(5)
    await h.dispose()
  })
})

/**
 * Vibe answers `{}` for an identity read both when its platform reads fail and when it never
 * accepted the credential (`vibe/acp/agent.py:1860`), and only the account read beside it tells
 * those apart (§5). Each classification's sentence is written out here, because the text is
 * what a user acts on: one sends them to a retry, the other to `vibe --setup`.
 */
describe("an identity answer that carries no id", () => {
  /** The `_identity/read` answer Vibe gives for both conditions: no id, and no reason. */
  const NO_ID = {}

  /** The id-less refusal `requireIdentity` states: what an answer nothing can classify keeps. */
  const NO_IDENTITY = "vibe-agent: Vibe's identity/read answer carries no identity, so the request is refused"

  /** The sentence a re-read bound ends on (§5): endpoint, sign-in, attempts, and the free retry. */
  const UNREACHABLE = (attempts: number): string =>
    "vibe-agent: Mistral's identity endpoint could not be reached, so Vibe's identity/read answer carried no " +
    `identity; the sign-in was not rejected, ${attempts} attempts were made, and retrying the turn is free.`

  /** The sentence a rejected or absent credential is refused with, which names the sign-in. */
  const CREDENTIAL = (status: string): string =>
    "vibe-agent: Vibe's identity/read answer carries no identity and the account read reports the credential " +
    `${status === "missing_key" ? "missing" : "rejected"} (status \`${status}\`), so the request is refused. ` +
    "Sign in with `vibe --setup` and retry."

  /** The wire order of the gate's two reads and the prompt, which is what a re-attempt shows. */
  const wire = (h: Harness): string[] =>
    h
      .entries("recv")
      .map((entry) => String(entry.method))
      .filter((method) => method === "_identity/read" || method === "_account/read" || method === "session/prompt")

  /** How many re-attempts the gate logged, and which read each one opened. */
  const rereads = (h: Harness): unknown[] =>
    h.events.filter((event) => event.event === "identity.reread").map((event) => event.data?.read)

  // What an empty identity can sit beside differs only in the account answer, and what each
  // answer is refused with. The platform being unreachable is the one worth reading again.
  const verdicts = [
    ["unavailable", { ...CHAT, status: "unavailable" }, UNREACHABLE(3), 3],
    ["ready", CHAT, NO_IDENTITY, 1],
    ["unauthorized", { ...CHAT, status: "unauthorized" }, CREDENTIAL("unauthorized"), 1],
    ["missing_key", { ...CHAT, status: "missing_key" }, CREDENTIAL("missing_key"), 1],
  ] as const

  for (const [status, account, sentence, reads] of verdicts) {
    test(`an account that answers \`${status}\` beside an empty identity is refused with its own sentence`, async () => {
      const h = harness({ identity: NO_ID, account, turns: [[{ text: "must not run" }]] })
      const result = await h.settle({ prompt: userPrompt("go") })

      expect(result.error).toBeInstanceOf(Refused)
      expect(refusalText(result)).toBe(sentence)
      // Nothing reached Vibe's model, and the refusal is the one line a surface shows (§3.11).
      expect(h.prompts()).toHaveLength(0)
      expect(h.notified).toEqual([refusal(sentence)])
      // Only the unreachable answer is read again, and each re-attempt reads the pair.
      expect(h.entries("recv").filter((entry) => entry.method === "_identity/read")).toHaveLength(reads)
      expect(h.entries("recv").filter((entry) => entry.method === "_account/read")).toHaveLength(reads)
      expect(rereads(h)).toEqual(reads === 1 ? [] : [2, 3])
      await h.dispose()
    })
  }

  test("an account read that throws beside an empty identity keeps the credential check failure", async () => {
    const h = harness({ identity: NO_ID, failAccount: true })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(refusalText(result)).toContain("vibe-agent: the credential check failed, so the request is refused (")
    expect(refusalText(result)).toContain("account unavailable")
    expect(h.prompts()).toHaveLength(0)
    expect(h.notified).toHaveLength(1)
    await h.dispose()
  })

  test("a re-read that reads the account admits the turn, on the pair the gate issues again", async () => {
    const h = harness({
      identityByRead: [NO_ID, { id: "user-1" }],
      accountByRead: [{ ...CHAT, status: "unavailable" }, CHAT],
      turns: [[{ text: "ok" }]],
    })
    expect((await h.settle({ prompt: userPrompt("go") })).error).toBeUndefined()
    // Two attempts, each with both reads issued together, then the prompt and the reading that
    // follows it (§5): a re-attempt repeats the pair, never the identity on its own.
    expect(wire(h)).toEqual([
      "_identity/read",
      "_account/read",
      "_identity/read",
      "_account/read",
      "session/prompt",
      "_account/read",
    ])
    expect(rereads(h)).toEqual([2])
    expect(h.prompts()).toHaveLength(1)
    expect(h.notified).toEqual([])
    await h.dispose()
  })

  test("a cancel that lands in a re-read refuses as cancelled, and prompts nothing", async () => {
    const h = harness(
      {
        identity: NO_ID,
        account: { ...CHAT, status: "unavailable" },
        // The re-attempt's answer is the one held: the cancel lands while it is still on its way.
        identityGate: [null, "identity-reread"],
        turns: [[{ text: "must not run" }]],
      },
      { cancelSettleMs: 100 },
    )
    const abort = new AbortController()
    const turn = settleTurn(h.sessions, { prompt: userPrompt("go"), signal: abort.signal })
    await waitFor(() =>
      h.entries("recv").filter((entry) => entry.method === "_identity/read").length === 2 ? true : undefined,
    )
    abort.abort()
    h.open("identity-reread")
    const result = await turn

    // A fenced turn is a normal stop for the host, and a cancellation is not a refusal to report.
    expect(result.error).toBeUndefined()
    expect(finish(result.parts)?.finishReason.raw).toBe("cancelled")
    expect(h.notified).toEqual([])
    expect(h.prompts()).toHaveLength(0)
    // The cancel ended the re-reads where it landed: the bound was not spent to the end.
    expect(h.entries("recv").filter((entry) => entry.method === "_identity/read")).toHaveLength(2)
    await h.dispose()
  })
})

describe("the two reads are independent", () => {
  // §5's gate asks two questions that do not depend on each other: who the account is, and
  // what allowance the session's active model runs on. The fixture holds the first answer
  // until the second request arrives, so a client that asks them one after the other learns
  // that from the wire instead of from a clock: the hold expires and is logged, and the turn
  // fails on the fact rather than on a timeout.
  test("identity and account are read together, in that order", async () => {
    const h = harness({ holdIdentityUntilAccount: true, turns: [[{ text: "ok" }]] })
    const result = await h.settle({ prompt: userPrompt("go") })

    expect(result.error).toBeUndefined()
    // The order the runtime reads them in is unchanged: identity first, then account. The
    // turn's own follow read comes after the prompt it belongs to, never between them.
    const reads = h
      .entries("recv")
      .map((entry) => String(entry.method))
      .filter((method) => method === "_identity/read" || method === "_account/read")
    expect(reads).toEqual(["_identity/read", "_account/read", "_account/read"])
    // The first answer waited for the second request, never for its own hold to expire.
    expect(h.entries("identity-released")).toHaveLength(1)
    expect(h.entries("identity-hold-timeout")).toHaveLength(0)
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })
})

// The account's own setting, followed rather than refused (§5). The budget view is what the
// plugin reads: `usagePercentage` is the share of the subscription allowance spent, `resetAt`
// the day that period resets, and `paygEnabled` the switch its owner set. The paths and the
// fractional percentage are a live `_account/read` answer, not an invention.
const SPENT_NOTICE = "Your Vibe allowance is used up; turns are now paid from your top-up credit."
const RESET = "2026-12-01T00:00:00Z"
const RESET_DAY = "2026-12-01"

/** A reset day unambiguously ahead of any run of this suite. */
const FUTURE_RESET = "2999-01-01T00:00:00Z"

const FUTURE_DAY = "2999-01-01"

/** A reset day unambiguously in the past, so the period it named has rolled over. */
const PAST_RESET = "2020-01-01T00:00:00Z"

const PAST_DAY = "2020-01-01"

/** The refusal `allowPayg: false` raises, with the reset day the answer names. */
const GUARD = (day?: string): string =>
  "vibe-agent: your Vibe allowance is used up and pay-as-you-go is off in vibe-agent.json. " +
  (day === undefined ? "Remove that setting." : `Remove that setting, or wait for the reset on ${day}.`)

/** The explanation Mistral's usage-limit error is translated into. */
const EXPLAINED = (day?: string): string =>
  "vibe-agent: the Vibe allowance on this account is used up, so Vibe refused the turn. Turn pay-as-you-go " +
  "on for Vibe in the Mistral dashboard at admin.mistral.ai to bill the next one to your top-up credit" +
  (day === undefined ? "." : `, or wait for the reset on ${day}.`)

/** Vibe's own `UsageLimitError` (`vibe/acp/exceptions.py:124-137`): `-31001`, and this text. */
const USAGE_LIMIT = "You're out of Vibe allowance."

/**
 * A refusal as `notify` receives it: the sentence the turn fails with, and the log line, which
 * is that sentence without the `vibe-agent:` marker `Notifier` composes for itself (§3.11).
 */
const refusal = (message: string) => ({
  level: "error" as const,
  message,
  options: { line: message.replace(/^vibe-agent: /, "") },
})

/** One `budget` view, with the reset day only when the case wants the account to name one. */
function budget(usagePercentage: number, paygEnabled: boolean, resetAt?: string) {
  return resetAt === undefined
    ? { usagePercentage, paygEnabled }
    : { usagePercentage, paygEnabled, resetAt }
}

const account = (usagePercentage: number, paygEnabled: boolean, resetAt?: string) => ({
  ...CHAT,
  budget: budget(usagePercentage, paygEnabled, resetAt),
})

/**
 * The sentence a failed turn carries. Every case that reads one asserts `Refused` (an `Error`)
 * first, which is what makes this a reading of that error and not of whatever a turn failed with.
 */
function refusalText(result: Settled): string {
  // SAFETY: the assertion each caller makes is the one that establishes this `Refused`.
  return (result.error as Refused).message
}

describe("the allowance the account reports", () => {
  test("an enabled top-up reaches the prompt, and says nothing before it", async () => {
    const h = harness({ account: account(42.5, true, RESET), turns: [[{ text: "billed" }]] })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeUndefined()
    expect(h.prompts()).toHaveLength(1)
    expect(h.notified).toEqual([])
    await h.dispose()
  })

  test("the turn that crosses the allowance is noticed once, and the period is not repeated", async () => {
    const h = harness({
      accountByRead: [account(97.5, true, RESET), account(100.4, true, RESET), account(131, true, RESET)],
      turns: [[{ text: "a" }], [{ text: "b" }]],
    })
    await settleTurn(h.sessions, { prompt: userPrompt("one") })
    // The gate read headroom, and the read after that turn is the first to see it spent.
    expect(h.notified).toEqual([{ level: "warning", message: SPENT_NOTICE }])

    // A later turn of the same period spends more of it, and is not news again.
    await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(h.notified).toEqual([{ level: "warning", message: SPENT_NOTICE }])
    await h.dispose()
  })

  test("a new allowance period is noticed again", async () => {
    const LATER = "2027-01-01T00:00:00Z"
    const h = harness({
      accountByRead: [account(100.4, true, RESET), account(100.4, true, RESET), account(100.4, true, LATER)],
      turns: [[{ text: "a" }], [{ text: "b" }]],
    })
    await settleTurn(h.sessions, { prompt: userPrompt("one") })
    expect(h.notified.map((entry) => entry.message)).toEqual([SPENT_NOTICE])
    // The second turn spends a period of its own, so the same fact is news once more.
    await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(h.notified.map((entry) => entry.message)).toEqual([SPENT_NOTICE, SPENT_NOTICE])
    await h.dispose()
  })

  test("nothing is noticed while the top-up is off: Mistral refuses instead", async () => {
    const h = harness({ account: account(100.4, false, RESET), turns: [[{ text: "a" }]] })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeUndefined()
    expect(h.notified).toEqual([])
    await h.dispose()
  })
})

describe("an exhausted allowance with the top-up off", () => {
  test("the turn fails with the dashboard switch and the reset day, not Vibe's own sentence", async () => {
    const h = harness({
      account: account(100.4, false, RESET),
      turns: [[{ failPrompt: `${USAGE_LIMIT} It resets on December 1, 2026.`, failCode: -31001 }]],
    })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeInstanceOf(Refused)
    expect(refusalText(result)).toBe(EXPLAINED(RESET_DAY))
    // The same sentence reaches a surface: the stream error is the only other reading, and it
    // is the one a user watching another session never sees (§3.11).
    expect(h.notified).toEqual([refusal(EXPLAINED(RESET_DAY))])
    await h.dispose()
  })

  test("the reset clause is dropped when the account names no reset day", async () => {
    const h = harness({
      account: account(100.4, false),
      turns: [[{ failPrompt: USAGE_LIMIT, failCode: -31001 }]],
    })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(refusalText(result)).toBe(EXPLAINED())
    expect(h.notified).toEqual([refusal(EXPLAINED())])
    await h.dispose()
  })

  test("a failure that is not the usage limit keeps its own message", async () => {
    const h = harness({
      account: account(100.4, false, RESET),
      turns: [[{ failPrompt: "the model answered an error", failCode: -32603 }]],
    })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(refusalText(result)).toMatch(/the model answered an error/)
    expect(h.notified).toEqual([])
    await h.dispose()
  })
})

describe("allowPayg: false", () => {
  const spent = { account: account(100.4, false, RESET) }

  test("a spent allowance is refused before the prompt, naming the setting and the reset day", async () => {
    const h = harness({ ...spent, turns: [[{ text: "must not run" }]] }, { allowPayg: false })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeInstanceOf(Refused)
    expect(refusalText(result)).toBe(GUARD(RESET_DAY))
    expect(h.prompts()).toHaveLength(0)
    expect(h.notified).toEqual([refusal(GUARD(RESET_DAY))])
    await h.dispose()
  })

  test("the date clause is dropped when the account names no reset day", async () => {
    const h = harness({ account: account(100.4, false), turns: [[{ text: "must not run" }]] }, { allowPayg: false })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(refusalText(result)).toBe(GUARD())
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("a reading under 100% is admitted", async () => {
    const h = harness(
      { account: account(99.9, false, RESET), turns: [[{ text: "the last of it" }]] },
      { allowPayg: false },
    )
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeUndefined()
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  test("the turn that crosses 100% runs, and the next one is refused", async () => {
    // The reading that shows it arrived after the turn that crossed it, so one turn can still
    // run on a spent allowance. That is the setting's documented cost, not a race to close.
    // A reset day still ahead, so the period is the one still running: the scenario is
    // date-independent, and no re-read of a passed reset day steps in between the two reads.
    const h = harness(
      { accountByRead: [account(99.9, false, FUTURE_RESET), account(100.4, false, FUTURE_RESET)], turns: [[{ text: "a" }]] },
      { allowPayg: false },
    )
    const first = await h.settle({ prompt: userPrompt("one") })
    expect(first.error).toBeUndefined()
    expect(h.prompts()).toHaveLength(1)

    const second = await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(refusalText(second)).toBe(GUARD(FUTURE_DAY))
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  test("absent follows the account: a spent allowance is not refused here", async () => {
    const h = harness({ account: account(140, true, RESET), turns: [[{ text: "paid" }]] })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeUndefined()
    expect(h.prompts()).toHaveLength(1)
    // The account is followed, so the crossing is reported rather than refused.
    expect(h.notified).toEqual([{ level: "warning", message: SPENT_NOTICE }])
    await h.dispose()
  })

  // Both refuse on the gate's own reading, with no second read: usage at exactly 100 is
  // "at or past", and a reset day still ahead names the period still running.
  for (const [name, usage] of [
    ["usage exactly 100", 100],
    ["a reset day still ahead", 100.4],
  ] as const) {
    test(`${name} refuses on the gate's reading, with no second read`, async () => {
      const h = harness(
        { account: account(usage, false, FUTURE_RESET), turns: [[{ text: "must not run" }]] },
        { allowPayg: false },
      )
      const result = await h.settle({ prompt: userPrompt("go") })
      expect(result.error).toBeInstanceOf(Refused)
      expect(refusalText(result)).toBe(GUARD(FUTURE_DAY))
      expect(h.prompts()).toHaveLength(0)
      expect(h.entries("recv").filter((entry) => entry.method === "_account/read")).toHaveLength(1)
      await h.dispose()
    })
  }

  test("a reading whose reset day has passed is re-read before the guard, so a rolled-over period admits again", async () => {
    const h = harness(
      {
        accountByRead: [account(100.4, false, PAST_RESET), account(3.2, false, "2027-01-01T00:00:00Z")],
        turns: [[{ text: "after the reset" }]],
      },
      { allowPayg: false },
    )
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeUndefined()
    expect(h.prompts()).toHaveLength(1)
    expect(h.notified).toEqual([])
    // The gate's read, the re-read before the guard, and the turn's own follow read.
    expect(h.entries("recv").filter((entry) => entry.method === "_account/read")).toHaveLength(3)
    await h.dispose()
  })

  test("a re-read that cannot be read keeps the old reading and the refusal", async () => {
    const h = harness(
      {
        accountByRead: [account(100.4, false, PAST_RESET), { ...CHAT, budget: undefined }],
        turns: [[{ text: "must not run" }]],
      },
      { allowPayg: false },
    )
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeInstanceOf(Refused)
    expect(refusalText(result)).toBe(GUARD(PAST_DAY))
    expect(h.prompts()).toHaveLength(0)
    expect(h.entries("recv").filter((entry) => entry.method === "_account/read")).toHaveLength(2)
    await h.dispose()
  })

})
